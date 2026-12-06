import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  createFakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { repoMainDir, settingsProjectId } from "../src/release.js";
import { resolveGitWorktreeRoot } from "../src/repo-root.js";
import {
  listLiveCheckoutRequests,
  saveLiveCheckoutRequest,
} from "../src/live-checkout.js";
import {
  DelegationStore,
  MIGRATIONS,
  normalizeRepoRoot,
} from "../src/store.js";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  limits: { maxActive: 5 },
  levels: { simple: { chain: ["simple"] } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const fakeBbCli: BbCli = { run: async () => ok() };

type ThreadFact = {
  id: string;
  parentThreadId?: string | null;
  projectId?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  hostId?: string | null;
  environmentId?: string | null;
  environmentPath?: string | null;
  environmentHostId?: string | null;
};

type ProjectFact = {
  id: string;
  sources: Array<{
    type: "local_path";
    path: string;
    isDefault: boolean;
    hostId?: string | null;
  }>;
};

const project = (id: string, path: string, hostId = "h1"): ProjectFact => ({
  id,
  sources: [{ type: "local_path", path, isDefault: true, hostId }],
});

const live = (id: string, extra: Partial<ThreadFact> = {}): ThreadFact => ({
  id,
  parentThreadId: null,
  projectId: null,
  archivedAt: null,
  deletedAt: null,
  hostId: "h1",
  ...extra,
});

async function hostWith(opts: {
  threads?: Record<string, ThreadFact>;
  projects?: ProjectFact[];
  projectsError?: boolean;
  environments?: Record<string, { id: string; path: string; hostId?: string | null }>;
  sent?: string[];
  sentInputs?: Array<{ threadId: string; input?: Array<{ type: string; text?: string }> }>;
  cmd?: CmdRunner;
  bbCli?: BbCli;
  settings?: Record<string, string | boolean>;
  primaryHostId?: string | null;
  sendDelayMs?: number;
} = {}) {
  const sent = opts.sent ?? [];
  const sentInputs = opts.sentInputs ?? [];
  const threads = opts.threads ?? {};
  const environments = opts.environments ?? {};
  const counts = {
    projectsList: 0,
    threadsGet: new Map<string, number>(),
    environmentsGet: new Map<string, number>(),
  };
  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-cn-"),
    settings: { policy: POLICY_TEXT, language: "ru", ...(opts.settings ?? {}) },
    sdk: {
      threads: {
        get: async (args: { threadId: string }) => {
          bump(counts.threadsGet, args.threadId);
          const row = threads[args.threadId];
          if (!row) throw new Error("thread not found");
          return { ...row };
        },
        send: async (input: { threadId: string; input?: Array<{ type: string; text?: string }> }) => {
          sentInputs.push(input);
          if (opts.sendDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, opts.sendDelayMs));
          }
          sent.push(input.threadId);
          return {};
        },
      },
      projects: {
        list: async () => {
          counts.projectsList += 1;
          if (opts.projectsError) throw new Error("projects offline");
          return opts.projects ?? [];
        },
      },
      environments: {
        get: async (args: { environmentId: string }) => {
          bump(counts.environmentsGet, args.environmentId);
          const row = environments[args.environmentId];
          if (!row) throw new Error("environment not found");
          return { ...row };
        },
      },
      system: {
        config: async () => ({
          primaryHostId: opts.primaryHostId === undefined ? "h1" : opts.primaryHostId,
        }),
      },
    } as never,
  });
  await createPlugin(host.bb, {
    bbCli: opts.bbCli ?? fakeBbCli,
    ...(opts.cmd ? { cmd: opts.cmd } : {}),
  });
  return { host, sent, sentInputs, counts };
}

function initRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "agent@bb.local"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "BB Agent"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"]);
}

function addWorktree(repo: string, path: string, branch: string): void {
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", branch, path]);
}

function storeOf(host: Awaited<ReturnType<typeof hostWith>>["host"]): DelegationStore {
  return new DelegationStore(host.bb.storage.database());
}

function setRole(
  host: Awaited<ReturnType<typeof hostWith>>["host"],
  threadId: string,
  decidedAt = 100,
  role = "orchestrator",
): void {
  host.bb.storage.database()
    .prepare(
      `INSERT OR REPLACE INTO thread_roles (thread_id, role, decided_at, source)
       VALUES (?, ?, ?, 'owner')`,
    )
    .run(threadId, role, decidedAt);
}

function insertDelegation(
  host: Awaited<ReturnType<typeof hostWith>>["host"],
  opts: {
    taskKey?: string;
    projectId: string;
    coordinator: string;
    status?: string;
    threadId?: string | null;
    envId?: string | null;
    updatedAt?: number;
  },
): number {
  const store = storeOf(host);
  const row = store.insert({
    taskKey: opts.taskKey ?? "PLUG-1",
    projectId: opts.projectId,
    coordinatorThreadId: opts.coordinator,
    level: "simple",
    route: "simple",
    preset: "p",
    provider: "p",
  });
  host.bb.storage.database()
    .prepare(
      `UPDATE delegations SET status = ?, thread_id = ?, result_env_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      opts.status ?? "running",
      opts.threadId ?? null,
      opts.envId ?? null,
      opts.updatedAt ?? 100,
      row.id,
    );
  return row.id;
}

function insertWorktree(
  host: Awaited<ReturnType<typeof hostWith>>["host"],
  opts: {
    projectId: string;
    coordinator: string;
    envId: string;
    repoRoot: string;
    worktreePath: string;
    state?: string;
    hostId?: string | null;
  },
): void {
  host.bb.storage.database()
    .prepare(
      `INSERT INTO coordinator_worktrees (
         project_id, coordinator_thread_id, env_id, host_id, repo_root,
         worktree_path, branch, state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'bw', ?, 100, 100)`,
    )
    .run(
      opts.projectId,
      opts.coordinator,
      opts.envId,
      opts.hostId === undefined ? "h1" : opts.hostId,
      opts.repoRoot,
      opts.worktreePath,
      opts.state ?? "active",
    );
}

function insertRelease(
  host: Awaited<ReturnType<typeof hostWith>>["host"],
  opts: {
    taskKey?: string;
    projectId: string;
    settingsProjectId?: string | null;
    coordinator: string;
    repoPath: string;
    repoRoot?: string | null;
    hostId?: string | null;
    status?: string;
  },
): number {
  const store = storeOf(host);
  const row = store.insertRelease({
    taskKey: opts.taskKey ?? "PLUG-9",
    projectId: opts.projectId,
    coordinatorThreadId: opts.coordinator,
    repoPath: opts.repoPath,
    branch: "bb/release",
    targetAction: "push",
    targetBranch: "main",
    settingsProjectId: opts.settingsProjectId ?? null,
    repoRoot: opts.repoRoot,
    hostId: opts.hostId,
  });
  if (opts.status && opts.status !== "auditing") {
    host.bb.storage.database()
      .prepare(`UPDATE releases SET status = ? WHERE id = ?`)
      .run(opts.status, row.id);
  }
  return row.id;
}

async function runNotice(
  host: Awaited<ReturnType<typeof hostWith>>["host"],
  threadId: string,
  copy: string,
  branch = "feature",
  hostId?: string,
) {
  const res = await host.harness.runCli(
    [
      "checkout-notice",
      "--copy",
      copy,
      "--branch",
      branch,
      ...(hostId ? ["--host", hostId] : []),
      "--json",
    ],
    { threadId },
  );
  const body = JSON.parse(res.stdout) as {
    data?: {
      delivered: boolean;
      targets: string[];
      duplicate?: boolean;
      suppressed?: boolean;
      reason?: string;
      ownCopyHint?: string;
    };
    delivered?: boolean;
    targets?: string[];
    duplicate?: boolean;
    suppressed?: boolean;
    reason?: string;
    ownCopyHint?: string;
  };
  return { res, out: body.data ?? body };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("store: alert-active отделён от compaction-сторожа и нормализует /.git", () => {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  const store = new DelegationStore(db);
  store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_a",
    coordinatorThreadId: "thr_ca",
    repoPath: "/tmp/none",
    branch: "bb/x",
    targetAction: "push",
    targetBranch: "main",
    settingsProjectId: "proj_b",
    repoRoot: "/tmp/repo/.git",
    hostId: "h1",
  });
  assert.deepEqual(store.activeCoordinatorThreadIds(), []);
  // §35.7: режим checkout-notice (путь копии/локальный хост) ключуется на
  // проект настройки выкладки — она идёт под proj_b.
  assert.deepEqual(
    store.alertActiveCoordinatorThreadIds({
      projectId: "proj_b",
      repoRoot: "/tmp/repo",
      hostId: "h1",
      localHostId: "h1",
    }),
    ["thr_ca"],
  );
  // §35.7: без пути копии (live-checkout) — точный `releases.project_id`.
  assert.deepEqual(store.alertActiveCoordinatorThreadIds({ projectId: "proj_b" }), []);
  assert.deepEqual(
    store.alertActiveCoordinatorThreadIds({ projectId: "proj_a" }),
    ["thr_ca"],
  );
  assert.equal(normalizeRepoRoot("/tmp/repo/.git"), "/tmp/repo");
  db.close();
});

test("checkout-notice: не будит чужого активного и завершённого своего координатора", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_a", repo), project("proj_b", join(tmp, "missing"))],
  });
  insertDelegation(host, {
    projectId: "proj_b",
    coordinator: "thr_cb",
    taskKey: "PLUG-2",
    updatedAt: 200,
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "done",
    updatedAt: 300,
  });
  setRole(host, "thr_ca", 100);
  setRole(host, "thr_cb", 400);

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: активный координатор того же проекта получает строку", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

test("checkout-notice: источник исключается до выбора активного координатора", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_c1: live("thr_c1", { projectId: "proj_a" }),
      thr_c2: live("thr_c2"),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_a",
    coordinator: "thr_c1",
    updatedAt: 300,
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_a",
    coordinator: "thr_c2",
    updatedAt: 200,
  });

  const { out } = await runNotice(host, "thr_c1", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_c2"]);
  assert.deepEqual(sent, ["thr_c2"]);
});

test("checkout-notice: параллельные вызовы с одним ключом отправляют одну строку", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    sendDelayMs: 20,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const results = await Promise.all([
    runNotice(host, "thr_src", repo),
    runNotice(host, "thr_src", repo),
  ]);
  assert.deepEqual(sent, ["thr_ca"]);
  assert.equal(results.filter(({ out }) => out.duplicate === true).length, 1);
  const original = results.find(({ out }) => out.duplicate !== true)!.out;
  const duplicate = results.find(({ out }) => out.duplicate === true)!.out;
  assert.equal(original.delivered, true);
  assert.deepEqual(original.targets, ["thr_ca"]);
  assert.equal(duplicate.delivered, true);
  assert.deepEqual(duplicate.targets, []);
});

test("parent-project → nested-repo: выкладка settings_project_id находит активного координатора", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "nested");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_repo" }),
      thr_ca: live("thr_ca"),
    },
    projects: [],
  });
  insertRelease(host, {
    projectId: "proj_main",
    settingsProjectId: "proj_repo",
    coordinator: "thr_ca",
    repoPath: join(tmp, "svc"),
    // #660: новая локальная выкладка с подтверждённым `host_id` хранит ТОЧНЫЙ
    // рабочий корень (`repo`), а не каталог метаданных `${repo}/.git`.
    // Старую запись `/.git` проверяет соседний тест на `coordinator_worktrees`.
    repoRoot: repo,
    hostId: "h1",
  });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

test("parent-project → nested-repo: repo_root coordinator_worktrees с /.git связывает активность родителя", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "nested");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_repo" }),
      thr_ca: live("thr_ca"),
    },
    projects: [],
  });
  insertWorktree(host, {
    // §35.7 (аудит выкладки #646): привязка адресует координатора только
    // вместе с активностью в своём проекте — здесь родительский `proj_main`
    // ведёт копию во вложенном репозитории (repo_root с `/.git`).
    projectId: "proj_main",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: `${repo}/.git`,
    worktreePath: join(tmp, "cw"),
  });
  insertDelegation(host, {
    projectId: "proj_main",
    coordinator: "thr_ca",
  });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

test("checkout-notice #660: вложенный <parent>/.git без внутренних метаданных не склеивается с родителем", async (t) => {
  for (const withParentCoordinator of [false, true]) {
    await t.test(
      withParentCoordinator
        ? "у родителя есть свой активный координатор"
        : "у родителя нет координатора",
      async () => {
        const tmp = makeTempDir("orch-cn-");
        const parent = join(tmp, "parent");
        initRepo(parent);
        // Вложенный самостоятельный репозиторий в каталоге `<parent>/.git`.
        const nested = join(parent, ".git");
        initRepo(nested);
        // Он теряет свои внутренние метаданные; `<parent>/.git` остаётся
        // каталогом с HEAD/objects родителя, но уже не рабочим деревом nested.
        rmSync(join(nested, ".git"), { recursive: true, force: true });

        const sent: string[] = [];
        const projects = [project("proj_n2", nested, "h1")];
        if (withParentCoordinator) projects.push(project("proj_n1", parent, "h1"));
        const { host } = await hostWith({
          sent,
          threads: {
            thr_n1: live("thr_n1"),
            thr_n2: live("thr_n2"),
            thr_n3: live("thr_n3"),
          },
          projects,
        });
        if (withParentCoordinator) {
          insertDelegation(host, {
            taskKey: "PLUG-1",
            projectId: "proj_n1",
            coordinator: "thr_n1",
          });
        }
        // Новая активная выкладка вложенного проекта с подтверждённым `host_id`
        // хранит ТОЧНЫЙ корень `<parent>/.git` — он не должен схлопнуться в
        // `<parent>` только из-за удалённых внутренних метаданных.
        insertRelease(host, {
          taskKey: "PLUG-2",
          projectId: "proj_n2",
          coordinator: "thr_n2",
          repoPath: join(tmp, "svc"),
          repoRoot: realpathSync(nested),
          hostId: "h1",
        });

        const { out } = await runNotice(host, "thr_n3", parent);
        assert.equal(out.delivered, withParentCoordinator);
        assert.deepEqual(out.targets, withParentCoordinator ? ["thr_n1"] : []);
        assert.deepEqual(sent, withParentCoordinator ? ["thr_n1"] : []);
      },
    );
  }
});

test("checkout-notice fail-closed: два bb-проекта на один репозиторий", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo), project("proj_b", repo)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice fail-closed: ошибка projects.list", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    projectsError: true,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice fail-closed: одинаковый путь на другом хосте не будит координатора", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_b", repo, "h2")],
  });
  insertDelegation(host, { projectId: "proj_b", coordinator: "thr_cb" });
  insertWorktree(host, {
    projectId: "proj_b",
    coordinator: "thr_cb",
    envId: "env_rw",
    repoRoot: repo,
    worktreePath: join(tmp, "rw"),
    hostId: "h2",
  });
  insertRelease(host, {
    projectId: "proj_b",
    coordinator: "thr_cb",
    repoPath: join(tmp, "rsvc"),
    repoRoot: repo,
  });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: выкладка того же проекта на другом хосте не даёт адресата", async (t) => {
  for (const hostId of ["h2", null]) {
    await t.test(hostId ?? "legacy", async () => {
      const tmp = makeTempDir("orch-cn-");
      const repo = join(tmp, "local");
      const remoteRepo = join(tmp, "remote");
      initRepo(repo);
      const { host, sent } = await hostWith({
        threads: { thr_src: live("thr_src"), thr_rem: live("thr_rem") },
        projects: [project("proj_a", repo)],
      });
      const releaseId = insertRelease(host, {
        projectId: "proj_a",
        coordinator: "thr_rem",
        repoPath: join(tmp, "rsvc"),
        repoRoot: remoteRepo,
        hostId,
      });
      if (hostId === null) {
        insertWorktree(host, {
          projectId: "proj_a",
          coordinator: "thr_rem",
          envId: "env_rw",
          repoRoot: remoteRepo,
          worktreePath: join(tmp, "rw"),
          hostId: "h2",
        });
      }

      const store = storeOf(host);
      assert.equal(store.getRelease(releaseId)?.host_id, hostId);
      assert.deepEqual(store.projectIdForNormalizedRepoRoot(remoteRepo, {
        hostId: "h1",
        localHostId: "h1",
      }), { ambiguous: false });
      const { out } = await runNotice(host, "thr_src", repo);
      assert.equal(out.delivered, false);
      assert.deepEqual(out.targets, []);
      assert.deepEqual(sent, []);
    });
  }
});

test("checkout-notice: выкладка без хоста не связывает локальную копию с удалённым проектом", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "owner-copy");
  initRepo(repo);
  const { host, sent } = await hostWith({
    threads: { thr_src: live("thr_src"), thr_rem: live("thr_rem") },
    projects: [project("proj_b", repo, "h2")],
  });
  setRole(host, "thr_rem");
  insertRelease(host, {
    projectId: "proj_b",
    coordinator: "thr_rem",
    repoPath: join(tmp, "svc"),
    repoRoot: repo,
    hostId: null,
  });

  const hostScope = { hostId: "h1", localHostId: "h1" };
  const store = storeOf(host);
  const fallback = store.projectIdForNormalizedRepoRoot(repo, hostScope);
  const activeCoordinators = store.alertActiveCoordinatorThreadIds({
    projectId: "proj_b", repoRoot: repo, ...hostScope,
  });
  const { out } = await runNotice(host, "thr_src", repo);
  assert.deepEqual({ fallback, activeCoordinators, delivered: out.delivered, targets: out.targets, sent }, {
    fallback: { ambiguous: false },
    activeCoordinators: [],
    delivered: false,
    targets: [],
    sent: [],
  });
});

test("checkout-notice #662: одинаковый путь двух репозиториев на разных хостах не будит координаторов и не зондирует локальный git", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sent: string[] = [];
  const gitCalls: string[] = [];
  const cmd: CmdRunner = {
    run: async (file, args) => {
      gitCalls.push([file, ...args].join(" "));
      return { exitCode: 1, stdout: "", stderr: "must not run" };
    },
  };
  const { host } = await hostWith({
    sent,
    cmd,
    primaryHostId: "h1",
    threads: {
      // Источник работает на удалённом хосте h2 (через свою среду) и является
      // дочерним воркером живого обычного треда thr_u.
      thr_s: live("thr_s", {
        hostId: null,
        environmentId: "env_r",
        parentThreadId: "thr_u",
      }),
      thr_u: live("thr_u"),
      thr_l: live("thr_l"),
      thr_r: live("thr_r"),
    },
    environments: {
      env_r: { id: "env_r", path: join(tmp, "remote"), hostId: "h2" },
    },
    projects: [project("proj_l", repo, "h1"), project("proj_r", repo, "h2")],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_l",
    coordinator: "thr_l",
    threadId: "thr_s",
    envId: "env_r",
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_r",
    coordinator: "thr_r",
  });

  const { out } = await runNotice(host, "thr_s", repo);
  assert.deepEqual(
    { delivered: out.delivered, targets: out.targets, sent, gitCalls },
    { delivered: true, targets: ["thr_u"], sent: ["thr_u"], gitCalls: [] },
  );
});


test("checkout-notice #668: устаревший environmentHostId дочернего треда не подавляет уведомление", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    primaryHostId: "h1",
    threads: {
      thr_cf1: live("thr_cf1", { parentThreadId: "thr_cf2" }),
      thr_cf2: live("thr_cf2"),
      thr_cf3: live("thr_cf3", {
        environmentId: "env_cf",
        environmentPath: repo,
        environmentHostId: "h1",
        hostId: null,
      }),
    },
    environments: {
      env_cf: { id: "env_cf", path: repo, hostId: "h2" },
    },
    projects: [project("proj_cd", repo, "h1")],
  });
  setRole(host, "thr_cf1");
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_cd",
    coordinator: "thr_cf1",
    threadId: "thr_cf3",
    envId: "env_cf",
  });

  const { out } = await runNotice(host, "thr_cf1", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_cf2"]);
  assert.deepEqual(sent, ["thr_cf2"]);
});

test("checkout-notice (аудит #670): сбой чтения среды делегации не подавляет уведомление", async () => {
  const tmp = makeTempDir("orch-cn-");
  const ownerCopy = join(tmp, "owner-copy");
  initRepo(ownerCopy);
  const wtCopy = join(tmp, "wt-copy");
  mkdirSync(wtCopy, { recursive: true });

  // Новая запись: среда `env_er` задана, но `environments.get` бросает
  // ошибку (среда недоступна). Устаревший локальный `environmentHostId: h1`
  // не должен подавлять уведомление: привязка исключается целиком, живой
  // обычный вызывающий получает его.
  const sentNew: string[] = [];
  const first = await hostWith({
    sent: sentNew,
    primaryHostId: "h1",
    threads: {
      thr_e1: live("thr_e1", { parentThreadId: "thr_e2" }),
      thr_e2: live("thr_e2"),
      thr_e3: live("thr_e3", {
        environmentId: "env_er",
        environmentPath: wtCopy,
        environmentHostId: "h1",
        hostId: null,
      }),
    },
    environments: {},
    projects: [project("proj_e", ownerCopy)],
  });
  setRole(first.host, "thr_e1");
  insertDelegation(first.host, {
    taskKey: "PLUG-1",
    projectId: "proj_e",
    coordinator: "thr_e1",
    threadId: "thr_e3",
    envId: "env_er",
  });

  const fresh = await runNotice(first.host, "thr_e1", wtCopy);
  assert.equal(fresh.out.suppressed, undefined);
  assert.equal(fresh.out.delivered, true);
  assert.ok((fresh.out.targets ?? []).includes("thr_e2"));
  assert.deepEqual(sentNew, ["thr_e2"]);

  // Старая запись БЕЗ идентификатора среды (ни `environmentId`, ни
  // `ref.envId`), но с локальным `environmentHostId: h1` и
  // `environmentPath: wtCopy` — по-прежнему подавляется.
  const sentOld: string[] = [];
  const second = await hostWith({
    sent: sentOld,
    primaryHostId: "h1",
    threads: {
      thr_e1: live("thr_e1", { parentThreadId: "thr_e2" }),
      thr_e2: live("thr_e2"),
      thr_e3: live("thr_e3", {
        environmentPath: wtCopy,
        environmentHostId: "h1",
        hostId: null,
      }),
    },
    projects: [project("proj_e", ownerCopy)],
  });
  setRole(second.host, "thr_e1");
  insertDelegation(second.host, {
    taskKey: "PLUG-1",
    projectId: "proj_e",
    coordinator: "thr_e1",
    threadId: "thr_e3",
    envId: null,
  });

  const legacy = await runNotice(second.host, "thr_e1", wtCopy);
  assert.equal(legacy.out.suppressed, true);
  assert.deepEqual(sentOld, []);
});

test("§35.7 / §6 п.5 (аудит #670): EACCES на lstat(copy/.git) — сбой проверки, а не корень", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const cmd: CmdRunner = {
    run: async (file, args) => {
      if (file === "git" && args[2] === "worktree" && args[3] === "list") {
        return { exitCode: 0, stdout: `worktree ${repo}\0\0`, stderr: "" };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: `unexpected: ${file} ${args.join(" ")}`,
      };
    },
  } as CmdRunner;
  // `stat(repo)` проходит (права в родителе есть), а `lstat(repo/.git)` даёт
  // настоящий EACCES.
  chmodSync(repo, 0o000);
  try {
    const root = await resolveGitWorktreeRoot(cmd, repo);
    assert.deepEqual(root, {
      notRepo: false,
      failed: true,
      failureReason: "git-error",
    });
    assert.equal(root.repoRoot, undefined);
    assert.equal(root.commonDir, undefined);

    const bbCli: BbCli = { run: async () => ok("[]") };
    await assert.rejects(
      () => settingsProjectId({ cmd, bbCli }, repo, "proj_p", null),
      (e: { code?: string }) => e?.code === "release-settings-unknown",
    );

    const sent: string[] = [];
    const { host } = await hostWith({
      sent,
      cmd,
      primaryHostId: "h1",
      threads: {
        thr_s: live("thr_s", { parentThreadId: "thr_u" }),
        thr_u: live("thr_u"),
        thr_c: live("thr_c"),
      },
      projects: [project("proj_p", repo)],
    });
    setRole(host, "thr_c");
    insertDelegation(host, {
      taskKey: "PLUG-1",
      projectId: "proj_p",
      coordinator: "thr_c",
    });

    const { out } = await runNotice(host, "thr_s", repo);
    assert.equal(out.delivered, true);
    assert.deepEqual(out.targets, ["thr_u"]);
    assert.deepEqual(sent, ["thr_u"]);
  } finally {
    chmodSync(repo, 0o700);
  }
});

test("checkout-notice #662: неизвестный хост источника исключает координаторов, обычный caller получает", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sent: string[] = [];
  const gitCalls: string[] = [];
  const cmd: CmdRunner = {
    run: async (file, args) => {
      gitCalls.push([file, ...args].join(" "));
      return { exitCode: 1, stdout: "", stderr: "must not run" };
    },
  };
  const { host } = await hostWith({
    sent,
    cmd,
    primaryHostId: "h1",
    threads: {
      thr_s: live("thr_s", { hostId: null, parentThreadId: "thr_u" }),
      thr_u: live("thr_u"),
      thr_l: live("thr_l"),
    },
    projects: [project("proj_l", repo, "h1")],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_l",
    coordinator: "thr_l",
    threadId: "thr_s",
  });

  const { out } = await runNotice(host, "thr_s", repo);
  assert.deepEqual(
    { delivered: out.delivered, targets: out.targets, sent, gitCalls },
    { delivered: true, targets: ["thr_u"], sent: ["thr_u"], gitCalls: [] },
  );
});

test("checkout-notice #662: конфликт --host с хостом треда исключает координаторов", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    primaryHostId: "h1",
    threads: {
      thr_s: live("thr_s", { parentThreadId: "thr_u" }),
      thr_u: live("thr_u"),
      thr_l: live("thr_l"),
    },
    projects: [project("proj_l", repo, "h1")],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_l",
    coordinator: "thr_l",
    threadId: "thr_s",
  });

  const { out } = await runNotice(host, "thr_s", repo, "feature", "h2");
  assert.deepEqual(
    { delivered: out.delivered, targets: out.targets, sent },
    { delivered: true, targets: ["thr_u"], sent: ["thr_u"] },
  );
});

test("checkout-notice #662: явный --host подтверждает хост треда без hostId", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    primaryHostId: "h1",
    threads: {
      thr_s: live("thr_s", { hostId: null }),
      thr_l: live("thr_l"),
    },
    projects: [project("proj_l", repo, "h1")],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_l",
    coordinator: "thr_l",
    threadId: "thr_s",
  });

  const { out } = await runNotice(host, "thr_s", repo, "feature", "h1");
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_l"]);
  assert.deepEqual(sent, ["thr_l"]);
});

test("checkout-notice fail-closed: неизвестный локальный хост оставляет только живых callers", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    primaryHostId: null,
    threads: {
      thr_s: live("thr_s", {
        environmentId: "env_r",
        parentThreadId: "thr_p",
      }),
      thr_p: live("thr_p"),
      thr_l: live("thr_l"),
      thr_r: live("thr_r"),
    },
    environments: {
      env_r: { id: "env_r", path: join(tmp, "remote"), hostId: "h2" },
    },
    projects: [project("proj_l", repo, "h1"), project("proj_r", repo, "h2")],
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_l",
    coordinator: "thr_l",
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_r",
    coordinator: "thr_r",
  });

  const { out } = await runNotice(host, "thr_s", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("checkout-notice fail-closed: неизвестный хост не матчит чужую запись по пути", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    primaryHostId: null,
    threads: {
      thr_c1: live("thr_c1", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_c2: live("thr_c2"),
    },
    projects: [project("proj_a", repo, "h2")],
  });
  setRole(host, "thr_c1");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_c1",
    envId: "env_rw",
    repoRoot: repo,
    worktreePath: repo,
    hostId: "h2",
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_c2",
  });

  const { out } = await runNotice(host, "thr_c1", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("checkout-notice fail-closed: реальный сбой git не падает обратно на проект треда", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const cmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("worktree")) {
        return { exitCode: 1, stdout: "", stderr: "fatal: permission denied" };
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("§35.7 п.3: синтетический не-git путь не будит координатора по thr.projectId, живой не-координаторский caller получает", async () => {
  const tmp = makeTempDir("orch-cn-");
  const missing = join(tmp, "missing");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a", parentThreadId: "thr_us" }),
      thr_ca: live("thr_ca", { projectId: "proj_a" }),
      thr_us: live("thr_us", { projectId: "proj_a" }),
    },
    projects: [],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", missing);
  // Неподтверждённый репозиторий: фоллбэк на `thr.projectId` запрещён,
  // координатор A не получает уведомление ни как ownerThread, ни как caller.
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_us"]);
  assert.deepEqual(sent, ["thr_us"]);
  assert.equal(out.targets.includes("thr_ca"), false);
});

test("checkout-notice: собственная копия координатора подавляется и не кэшируется", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const wt = join(tmp, "cw");
  initRepo(repo);
  addWorktree(repo, wt, "bw1");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: { thr_ca: live("thr_ca", { projectId: "proj_a" }) },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: `${repo}/.git`,
    worktreePath: wt,
  });

  const first = await runNotice(host, "thr_ca", wt);
  assert.equal(first.out.suppressed, true);
  assert.equal(first.out.delivered, false);
  assert.deepEqual(first.out.targets, []);
  assert.deepEqual(sent, []);
  const second = await runNotice(host, "thr_ca", wt);
  assert.equal(second.out.suppressed, true);
  assert.equal(second.out.duplicate, undefined);
  const text = await host.harness.runCli(
    ["checkout-notice", "--copy", wt, "--branch", "feature"],
    { threadId: "thr_ca" },
  );
  assert.equal(text.exitCode, 0);
  assert.deepEqual(sent, []);
});

test("checkout-notice: служебная копия активной выкладки координатора подавляется", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const svc = join(tmp, "ra", "svc");
  initRepo(repo);
  // §35.7: служебная копия выкладки — worktree основного корня (repo_root = repo).
  addWorktree(repo, svc, "bb/release");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: { thr_ca: live("thr_ca", { projectId: "proj_a" }) },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertRelease(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    repoPath: svc,
    repoRoot: repo,
    hostId: "h1",
  });

  const { out } = await runNotice(host, "thr_ca", svc);
  assert.equal(out.suppressed, true);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: дочерний worktree делегации координатора подавляется", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const child = join(tmp, "child");
  initRepo(repo);
  addWorktree(repo, child, "bw2");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a" }),
      thr_ex: live("thr_ex", { environmentId: "env_ex" }),
    },
    environments: { env_ex: { id: "env_ex", path: child } },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    threadId: "thr_ex",
  });

  const { out } = await runNotice(host, "thr_ca", child);
  assert.equal(out.suppressed, true);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: основная копия владельца не подавляется ни активной, ни прошедшей выкладкой", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  const releaseId = insertRelease(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    repoPath: repo,
    repoRoot: repo,
    hostId: "h1",
  });

  const active = await runNotice(host, "thr_ca", repo, "f1");
  assert.equal(active.out.suppressed, undefined);
  assert.equal(active.out.delivered, true);
  assert.deepEqual(sent, ["thr_p"]);

  host.bb.storage.database()
    .prepare(`UPDATE releases SET status = 'published' WHERE id = ?`)
    .run(releaseId);
  const published = await runNotice(host, "thr_ca", repo, "f2");
  assert.equal(published.out.suppressed, undefined);
  assert.equal(published.out.delivered, true);
  assert.deepEqual(sent, ["thr_p", "thr_p"]);
});

test("checkout-notice: legacy release без repo_root не подавляет основную копию владельца", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertRelease(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    repoPath: repo,
    repoRoot: null,
    hostId: "h1",
  });

  const { out } = await runNotice(host, "thr_ca", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("checkout-notice #661: legacy repo_root /.git защищает owner-copy через legacyMetaCanonicalPaths", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_pa" }),
      thr_pa: live("thr_pa"),
    },
    environments: { env_d: { id: "env_d", path: repo } },
    // `projects.list()` пуст: единственная привязка к корню — старая запись
    // `coordinator_worktrees.repo_root` и `legacyMetaCanonicalPaths`.
    projects: [],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    // Подтверждённый каталог метаданных (HEAD + objects), не рабочий корень.
    repoRoot: `${repo}/.git`,
    worktreePath: join(tmp, "cw"),
  });
  // Среда делегации указывает на сам `repo`: без legacy-карты checkout
  // выглядел бы дочерней копией делегации и подавлялся.
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_d",
  });

  const { out } = await runNotice(host, "thr_ca", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_pa"]);
  assert.deepEqual(sent, ["thr_pa"]);
});

test("checkout-notice: удалённая служебная копия выкладки не подавляет локальную копию владельца", async (t) => {
  for (const hostId of ["h2", null]) {
    await t.test(hostId ?? "legacy", async () => {
      const tmp = makeTempDir("orch-cn-");
      const ownerCopy = join(tmp, "owner");
      const remoteRepo = join(tmp, "remote");
      initRepo(ownerCopy);
      const { host, sent } = await hostWith({
        threads: {
          thr_ca: live("thr_ca", { parentThreadId: "thr_p" }),
          thr_p: live("thr_p"),
        },
        projects: [project("proj_a", ownerCopy)],
      });
      setRole(host, "thr_ca");
      insertRelease(host, {
        projectId: "proj_b",
        coordinator: "thr_ca",
        repoPath: ownerCopy,
        repoRoot: remoteRepo,
        hostId,
      });
      if (hostId === null) {
        insertWorktree(host, {
          projectId: "proj_b",
          coordinator: "thr_ca",
          envId: "env_rw",
          repoRoot: remoteRepo,
          worktreePath: ownerCopy,
          hostId: "h2",
        });
      }

      const { out } = await runNotice(host, "thr_ca", ownerCopy);
      assert.equal(out.suppressed, undefined);
      assert.equal(out.delivered, true);
      assert.deepEqual(out.targets, ["thr_p"]);
      assert.deepEqual(sent, ["thr_p"]);
    });
  }
});

test("checkout-notice: выкладка без хоста не подавляет локальную копию владельца", async () => {
  const tmp = makeTempDir("orch-cn-");
  const ownerCopy = join(tmp, "owner-copy");
  const remoteRepo = join(tmp, "remote");
  initRepo(ownerCopy);
  const { host, sent } = await hostWith({
    threads: {
      thr_ca: live("thr_ca", { parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
    },
    projects: [project("proj_a", ownerCopy), project("proj_b", remoteRepo, "h2")],
  });
  setRole(host, "thr_ca");
  insertRelease(host, {
    projectId: "proj_b",
    coordinator: "thr_ca",
    repoPath: ownerCopy,
    repoRoot: remoteRepo,
    hostId: null,
  });

  const { out } = await runNotice(host, "thr_ca", ownerCopy);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("checkout-notice: remote env/worktree с тем же путём не подавляют локальную копию владельца", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_ex: live("thr_ex", { environmentId: "env_re" }),
    },
    environments: { env_re: { id: "env_re", path: repo, hostId: "h2" } },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: repo,
    worktreePath: repo,
    hostId: "h2",
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    threadId: "thr_ex",
    envId: "env_re",
  });

  const { out } = await runNotice(host, "thr_ca", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("§35.7: bare-первая запись worktree list → fail-closed, проект не выбирается по чужому repo", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "r");
  mkdirSync(repo, { recursive: true });
  const barePath = join(repo, ".git"); // bare-корень: не рабочая копия
  const linked = join(tmp, "l"); // linked worktree bare-репозитория
  mkdirSync(barePath, { recursive: true });
  mkdirSync(linked, { recursive: true });
  const porcelainBare = [
    `worktree ${barePath}`,
    "bare",
    "",
    `worktree ${linked}`,
    "HEAD 0000000000000000000000000000000000000000",
    "branch refs/heads/bw1",
    "",
  ].join("\n");
  const cmd: CmdRunner = {
    run: async (file, args) => {
      if (file === "git" && args[2] === "worktree" && args[3] === "list") {
        return { exitCode: 0, stdout: porcelainBare, stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected: ${file} ${args.join(" ")}` };
    },
  } as CmdRunner;
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_o: live("thr_o", { projectId: "proj_a", archivedAt: 10 }),
      thr_l: live("thr_l", { projectId: "proj_a" }),
      thr_s: live("thr_s", { projectId: "proj_a" }),
    },
    projects: [project("proj_a", barePath)],
  });
  setRole(host, "thr_o", 300);
  setRole(host, "thr_l", 290);
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_l" });

  const { out } = await runNotice(host, "thr_s", linked);
  // fail-closed: bare-путь не выдаётся за корень репозитория, проект по первому
  // совпадению `projects.list()` не выбирается и уведомление не подавляется.
  assert.equal(out.suppressed, undefined);
  assert.notDeepEqual(out.targets, ["thr_l"]);
});

test("§35.7: delegation environment в project-default не подавляет owner-copy", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "r");
  mkdirSync(repo, { recursive: true });
  const porcelain = [`worktree ${repo}`, "HEAD 0000000000000000000000000000000000000000", "branch refs/heads/main", ""].join(
    "\n",
  );
  const cmd: CmdRunner = {
    run: async (file, args) => {
      if (file === "git" && args[2] === "worktree" && args[3] === "list") {
        return { exitCode: 0, stdout: porcelain, stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected: ${file} ${args.join(" ")}` };
    },
  } as CmdRunner;
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_ex: live("thr_ex", { environmentId: "env_d" }),
    },
    environments: {
      // project-default environment делегации совпадает с owner-copy
      env_d: { id: "env_d", path: repo, hostId: "h1" },
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    threadId: "thr_ex",
    envId: "env_d",
  });

  const { out } = await runNotice(host, "thr_ca", repo);
  assert.equal(out.suppressed, undefined);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("resolveAlertThreadId: пропускает missing/deleted/archived и доходит до живого роли", async () => {
  const { host } = await hostWith({
    threads: {
      thr_old: live("thr_old"),
      thr_arc: live("thr_arc", { archivedAt: 10 }),
      thr_del: live("thr_del", { deletedAt: 10 }),
    },
    projects: [],
  });
  setRole(host, "thr_old", 100);
  setRole(host, "thr_arc", 200);
  setRole(host, "thr_del", 300);
  setRole(host, "thr_mis", 400);
  host.bb.storage.database()
    .prepare(`UPDATE thread_roles SET decided_at = ? WHERE thread_id = ?`)
    .run(200, "thr_arc");
  const db = host.bb.storage.database();
  db.prepare(`UPDATE thread_roles SET decided_at = 300 WHERE thread_id = 'thr_del'`).run();
  db.prepare(`UPDATE thread_roles SET decided_at = 400 WHERE thread_id = 'thr_mis'`).run();

  await host.harness.setSettings({ workGraph: "strict" });
  await flush();
  assert.equal(host.harness.pendingInteractions.length, 1);
  assert.equal(host.harness.pendingInteractions[0]!.threadId, "thr_old");
});

test("resolveAlertThreadId: активный координатор важнее живой роли orchestrator", async () => {
  const { host } = await hostWith({
    threads: {
      thr_act: live("thr_act"),
      thr_old: live("thr_old"),
    },
    projects: [],
  });
  setRole(host, "thr_old", 100);
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_act",
  });

  await host.harness.setSettings({ workGraph: "strict" });
  await flush();
  assert.equal(host.harness.pendingInteractions.length, 1);
  assert.equal(host.harness.pendingInteractions[0]!.threadId, "thr_act");
});

test("live-checkout reject: уведомляет координатора проекта и пропускает чужих и неживых заявителей", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
      thr_ar: live("thr_ar", { archivedAt: 100 }),
      thr_del: live("thr_del", { deletedAt: 100 }),
      // §35.7 п.2: обычный живой заявитель — тред своего проекта заявки
      // (`live("thr_req")` с `projectId: null` BB не отдаёт);
      // не-координатор чужого/без проекта исправно отбрасывается.
      thr_req: live("thr_req", { projectId: "proj_a" }),
    },
    projects: [],
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "done",
    updatedAt: 100,
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_cb",
    updatedAt: 200,
  });
  setRole(host, "thr_cb");

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    for (const requestedBy of ["thr_cb", "thr_ar", "thr_del", "thr_mis", "thr_req"]) {
      const id = `r-${requestedBy}`;
      saveLiveCheckoutRequest(storeOf(host), {
        id,
        projectId: "proj_a",
        repoRoot: repo,
        canonicalRoot: repo,
        liveDir: join(tmp, "live"),
        targetBranch: "main",
        requestedBy,
        requestedAt: 100,
        status: "pending",
      });
      const res = await host.harness.runCli(["live-checkout", "reject", id, "--json"], {});
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
      const expected = requestedBy === "thr_req" ? ["thr_ca", "thr_req"] : ["thr_ca"];
      assert.deepEqual(sent.splice(0), expected, requestedBy);
    }
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
});

test("live-checkout reject: заявитель с задачей в очереди проекта получает уведомление", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const { host, sent } = await hostWith({
    threads: { thr_ca: live("thr_ca"), thr_req: live("thr_req") },
  });
  setRole(host, "thr_req");
  const store = storeOf(host);
  store.insertTask({
    taskKey: "TEST-1",
    projectId: "proj_a",
    coordinatorThreadId: "thr_req",
    route: "simple",
    level: "simple",
  }, 100);
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    updatedAt: 200,
  });
  saveLiveCheckoutRequest(store, {
    id: "request",
    projectId: "proj_a",
    repoRoot: repo,
    canonicalRoot: repo,
    liveDir: join(tmp, "live"),
    targetBranch: "main",
    requestedBy: "thr_req",
    requestedAt: 100,
    status: "pending",
  });

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const res = await host.harness.runCli(["live-checkout", "reject", "request", "--json"], {});
    assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.deepEqual(sent, ["thr_ca", "thr_req"]);
});

test("live-checkout setup: текст и карточка адресуются строго проекту заявки", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify([project("proj_a", repo)]));
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    settings: {
      release: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_a: {} },
      }),
    },
    threads: {
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    projects: [],
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "done",
    updatedAt: 100,
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_cb",
    updatedAt: 200,
  });

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  let res;
  try {
    res = await host.harness.runCli(["live-checkout", "setup", "--json"], {
      cwd: repo,
      projectId: "proj_a",
    });
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.equal(res!.exitCode, 1, `${res!.stdout}\n${res!.stderr}`);
  await flush();
  await flush();
  assert.deepEqual(sent, ["thr_ca"]);
  assert.equal(host.harness.pendingInteractions.length, 1);
  assert.equal(host.harness.pendingInteractions[0]!.threadId, "thr_ca");
});

test("live-checkout setup: строка и карточка идут по active worktree, минуя env-removed", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify([project("proj_l", repo)]));
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    settings: {
      release: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_l: {} },
      }),
    },
    threads: {
      thr_l: live("thr_l"),
      thr_old: live("thr_old"),
    },
    projects: [],
  });
  insertWorktree(host, {
    projectId: "proj_l",
    coordinator: "thr_l",
    envId: "env_l",
    repoRoot: repo,
    worktreePath: join(tmp, "cw"),
    hostId: "h1",
  });
  insertWorktree(host, {
    projectId: "proj_l",
    coordinator: "thr_old",
    envId: "env_old",
    repoRoot: repo,
    worktreePath: join(tmp, "old"),
    state: "env-removed",
  });
  insertDelegation(host, {
    projectId: "proj_b",
    coordinator: "thr_old",
  });
  assert.deepEqual(storeOf(host).projectCoordinatorThreadIds({ projectId: "proj_l" }), ["thr_l"]);

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  let res;
  try {
    res = await host.harness.runCli(["live-checkout", "setup", "--json"], {
      cwd: repo,
      projectId: "proj_l",
    });
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.equal(res!.exitCode, 1, `${res!.stdout}\n${res!.stderr}`);
  const requests = listLiveCheckoutRequests(storeOf(host));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.projectId, "proj_l");
  assert.equal(requests[0]!.status, "pending");
  await flush();
  await flush();
  assert.deepEqual(sent, ["thr_l"]);
  assert.deepEqual(
    host.harness.pendingInteractions.map((card) => card.threadId),
    ["thr_l"],
  );
});

test("live-checkout setup: вложенный проект не будит координатора родителя по settings_project_id", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "nested");
  initRepo(repo);
  const sent: string[] = [];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify([project("proj_n", repo)]));
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    settings: {
      release: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_n: {} },
      }),
    },
    threads: { thr_p: live("thr_p", { projectId: "proj_p" }) },
    projects: [],
  });
  // У вложенного проекта `proj_n` нет своих координаторов и активных
  // раздач. У родителя `proj_p` — живой координатор и завершённая
  // выкладка во вложенный репозиторий (`settings_project_id = proj_n`).
  insertRelease(host, {
    projectId: "proj_p",
    settingsProjectId: "proj_n",
    coordinator: "thr_p",
    repoPath: join(tmp, "svc"),
    status: "published",
  });

  const store = storeOf(host);
  assert.deepEqual(store.projectCoordinatorThreadIds({ projectId: "proj_n" }), []);
  assert.deepEqual(store.projectCoordinatorThreadIds({ projectId: "proj_p" }), ["thr_p"]);

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  let res;
  try {
    res = await host.harness.runCli(["live-checkout", "setup", "--json"], {
      cwd: repo,
      projectId: "proj_n",
    });
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.equal(res!.exitCode, 1, `${res!.stdout}\n${res!.stderr}`);
  const requests = listLiveCheckoutRequests(storeOf(host));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.projectId, "proj_n");
  assert.equal(requests[0]!.requestedBy, null);
  await flush();
  await flush();
  assert.deepEqual(sent, []);
  assert.deepEqual(host.harness.pendingInteractions, []);
});

test("checkout-notice: завершённый координатор из callers не пробуждается", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ex: live("thr_ex", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "done",
    threadId: "thr_ex",
    updatedAt: 300,
  });

  const { out } = await runNotice(host, "thr_ex", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: ошибки git/projects.list не допускают чужого координатора из callers", async () => {
  const runCase = async (failure: "git" | "projects") => {
    const tmp = makeTempDir("orch-cn-");
    const repo = join(tmp, "ra");
    initRepo(repo);
    const sent: string[] = [];
    const gitFailCmd: CmdRunner = {
      run: async (_file, args) => {
        if (args.includes("worktree")) {
          return { exitCode: 1, stdout: "", stderr: "fatal: permission denied" };
        }
        return ok();
      },
    };
    const { host } = await hostWith({
      sent,
      ...(failure === "git" ? { cmd: gitFailCmd } : {}),
      projectsError: failure === "projects",
      threads: {
        thr_ex: live("thr_ex", { projectId: "proj_b" }),
        thr_cb: live("thr_cb"),
      },
      projects: [project("proj_a", repo)],
    });
    setRole(host, "thr_cb");
    insertDelegation(host, {
      projectId: "proj_b",
      coordinator: "thr_cb",
      threadId: "thr_ex",
    });

    const { out } = await runNotice(host, "thr_ex", repo);
    assert.equal(out.delivered, false, failure);
    assert.deepEqual(out.targets, [], failure);
    assert.deepEqual(sent, [], failure);
  };

  await runCase("git");
  await runCase("projects");
});

test("checkout-notice: привязка worktree требует совпадения корня и хоста копии", async () => {
  const runCase = async (mismatch: "host" | "root" | "not-a-repo") => {
    const tmp = makeTempDir("orch-cn-");
    const repo = join(tmp, "ra");
    const other = join(tmp, "rb");
    initRepo(repo);
    initRepo(other);
    const sent: string[] = [];
    const { host } = await hostWith({
      sent,
      threads: {
        thr_src: live("thr_src", { projectId: "proj_a" }),
        thr_cb: live("thr_cb"),
      },
      projects: [project("proj_a", repo)],
    });
    setRole(host, "thr_cb");
    insertDelegation(host, {
      projectId: "proj_b",
      coordinator: "thr_cb",
    });
    insertWorktree(host, {
      projectId: "proj_a",
      coordinator: "thr_cb",
      envId: "env_w",
      repoRoot: mismatch === "root" ? other : repo,
      worktreePath: join(tmp, "cw"),
      hostId: mismatch === "root" ? "h1" : "h2",
    });

    const copy = mismatch === "not-a-repo" ? join(tmp, "missing") : repo;
    const { out } = await runNotice(host, "thr_src", copy);
    assert.equal(out.delivered, false, mismatch);
    assert.deepEqual(out.targets, [], mismatch);
    assert.deepEqual(sent, [], mismatch);
  };

  await runCase("host");
  await runCase("root");
  await runCase("not-a-repo");
});

test("critical setting: без живых координаторов событие сохраняется без карточки", async () => {
  const { host } = await hostWith({
    threads: {
      thr_ar: live("thr_ar", { archivedAt: 10 }),
      thr_dl: live("thr_dl", { deletedAt: 10 }),
    },
    projects: [],
  });
  setRole(host, "thr_ar", 100);
  setRole(host, "thr_dl", 200);
  const warnings: string[] = [];
  const originalWarn = host.bb.log.warn.bind(host.bb.log);
  host.bb.log.warn = (msg: string, ...rest: unknown[]) => {
    warnings.push(String(msg));
    (originalWarn as (message: string, ...args: unknown[]) => void)(msg, ...rest);
  };

  await host.harness.setSettings({ workGraph: "strict" });
  await flush();
  await flush();

  assert.equal(host.harness.pendingInteractions.length, 0);
  const db = host.bb.storage.database();
  const events = db
    .prepare("SELECT payload FROM events WHERE kind = 'setting.changed' ORDER BY id DESC")
    .all() as { payload: string }[];
  const payload = events.length ? JSON.parse(events[0]!.payload) : null;
  assert.equal(payload?.setting, "workGraph");
  assert.equal(payload?.newValue, "strict");
  assert.equal(payload?.source, "outside_menu");
  const runs = db
    .prepare(
      "SELECT status, exit_code FROM command_runs WHERE source = 'setting.change' AND name = 'setting:workGraph'",
    )
    .all() as { status: string; exit_code: number }[];
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "ok");
  assert.equal(runs[0]!.exit_code, 0);
  assert.ok(
    warnings.some((warning) =>
      warning.includes("cannot deliver critical setting alert card for workGraph"),
    ),
  );
});

test("checkout-notice: завершённая делегация с живым координатором без строки роли не будит его через callers", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      // завершённый воркер: жив, но не orcheстrator-роль
      thr_ex: live("thr_ex", { projectId: "proj_b" }),
      // его координатор тоже жив, но строки в thread_roles нет
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_b", repo)],
  });
  // только завершённая делегация: активных раздач/релизов нет
  insertDelegation(host, {
    projectId: "proj_b",
    coordinator: "thr_cb",
    status: "done",
    threadId: "thr_ex",
    updatedAt: 300,
  });

  const { out } = await runNotice(host, "thr_ex", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("checkout-notice: каталоги, различающиеся завершающим пробелом, не путаются в normalizeRepoRoot", () => {
  const tmp = makeTempDir("orch-cn-");
  const plain = join(tmp, "ra");
  const spaced = `${plain} `;
  assert.notEqual(plain, spaced);
  assert.equal(normalizeRepoRoot(plain), plain);
  assert.equal(normalizeRepoRoot(spaced), spaced);
  assert.notEqual(normalizeRepoRoot(plain), normalizeRepoRoot(spaced));
  assert.equal(normalizeRepoRoot(`${plain}/.git`), plain);
  assert.equal(normalizeRepoRoot(`${spaced}/.git`), spaced);
});

test("§35.7: хук сохраняет завершающий пробел пути и адресует копию координатору своего проекта", async () => {
  const tmp = makeTempDir("orch-cn-");
  const plain = join(tmp, "repo");
  const spaced = `${plain} `;
  initRepo(plain);
  initRepo(spaced);

  // Хук: BB_CLI-заглушка пишет каждый аргумент отдельной строкой, чтобы
  // завершающий пробел в пути не растворялся в склейке `$*`.
  const calls = join(tmp, "bb-args");
  const bbCli = join(tmp, "fake-bb");
  writeFileSync(
    bbCli,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${calls}'\nexit 0\n`,
    { mode: 0o755 },
  );
  const hookDbPath = join(tmp, "hook.db");
  const hookDb = new Database(hookDbPath);
  for (const migration of MIGRATIONS) hookDb.exec(migration);
  hookDb
    .prepare(
      `INSERT INTO thread_roles (thread_id, role, decided_at, source)
       VALUES ('thr_src', 'orchestrator', 100, 'owner')`,
    )
    .run();
  hookDb.close();

  const hook = spawnSync(
    "node",
    [new URL("../hooks/post-checkout", import.meta.url).pathname, "0".repeat(40), "1".repeat(40), "1"],
    {
      cwd: spaced,
      encoding: "utf8",
      env: {
        ...process.env,
        BB_THREAD_ID: "thr_src",
        BB_CLI: bbCli,
        ORCHESTRATOR_DB_PATH: hookDbPath,
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
  assert.equal(hook.status, 0, hook.stderr);
  const argv = readFileSync(calls, "utf8").trimEnd().split("\n");
  const copyArg = argv[argv.indexOf("--copy") + 1];
  // Ровно путь с завершающим пробелом: `trim()` в хуке превратил бы его
  // в чужой каталог `repo` и разбудил координатора другого проекта.
  assert.equal(copyArg, realpathSync(spaced));
  assert.notEqual(copyArg, realpathSync(plain));

  // Серверная маршрутизация того же пути: проекты `repo` и `repo ` различны,
  // строку получает только активный координатор проекта переключённой копии.
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_spcd" }),
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_plain", plain), project("proj_spcd", spaced)],
  });
  insertDelegation(host, {
    projectId: "proj_plain",
    coordinator: "thr_ca",
    taskKey: "PLUG-2",
    updatedAt: 200,
  });
  insertDelegation(host, {
    projectId: "proj_spcd",
    coordinator: "thr_cb",
    taskKey: "PLUG-3",
    updatedAt: 300,
  });
  const { out } = await runNotice(host, "thr_src", copyArg!);
  assert.deepEqual(out.targets, ["thr_cb"]);
  assert.deepEqual(sent, ["thr_cb"]);
});

test("§35.7: координатор без строки роли, найденный только через parentThreadId, не будится", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      // источник проекта A, его родитель — координатор проекта B
      thr_ex: live("thr_ex", { projectId: "proj_a", parentThreadId: "thr_cb" }),
      // жив, но координаторство видно только по истории другой делегации:
      // строки в `thread_roles` нет, в `del`/`helper` источника его нет
      thr_cb: live("thr_cb", { projectId: "proj_b" }),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, {
    projectId: "proj_b",
    coordinator: "thr_cb",
    status: "done",
    threadId: "thr_bx",
    updatedAt: 300,
  });

  const { out } = await runNotice(host, "thr_ex", repo);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("§35.7: активный координатор своего проекта, найденный через parentThreadId, получает строку", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ex: live("thr_ex", { projectId: "proj_a", parentThreadId: "thr_ca" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", repo)],
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "running",
    threadId: "thr_ax",
    updatedAt: 300,
  });

  const { out } = await runNotice(host, "thr_ex", repo);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

test("live-checkout: живой завершённый координатор из extraThreads/requestedBy не будится", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca"),
      // завершённый живой координатор другого проекта, роль прописана
      thr_cb: live("thr_cb"),
    },
    projects: [],
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "running",
    updatedAt: 200,
  });
  // только историческая завершённая делегация для thr_cb, 0 активных
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_cb",
    status: "done",
    updatedAt: 100,
  });
  setRole(host, "thr_cb");

  // live-checkout заявка проекта proj_a, её оформил thr_cb (живой завершённый координатор)
  saveLiveCheckoutRequest(storeOf(host), {
    id: "req9",
    projectId: "proj_a",
    repoRoot: repo,
    canonicalRoot: repo,
    liveDir: join(tmp, "live"),
    targetBranch: "main",
    requestedBy: "thr_cb",
    requestedAt: 100,
    status: "pending",
  });

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const res = await host.harness.runCli(["live-checkout", "reject", "req9", "--json"], {});
    assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  // thr_cb не считается активным координатором proj_a — его не будим
  assert.ok(!sent.includes("thr_cb"), `thr_cb не должен быть разбужен: ${sent.join(",")}`);
  assert.ok(sent.includes("thr_ca"), `thr_ca (активный координатор) должен получить: ${sent.join(",")}`);
});

// ── PLUG-457 (§35.7 п.2): requestedBy/extraThreads не будит завершённых
// координаторов без строки в thread_roles (audit #640) ───────────────

test("live-checkout reject: завершённый координатор чужого проекта без записи роли не будится", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca"),
      // живой неархивный завершённый координатор proj_b — только в истории
      thr_xb: live("thr_xb"),
      // обычный живой тред чужого проекта
      thr_yb: live("thr_yb", { projectId: "proj_b" }),
    },
    projects: [],
  });
  // thr_ca — активный координатор proj_a (раздача running, роль не нужна)
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "running",
    updatedAt: 300,
  });
  // thr_xb — завершённый координатор proj_b, есть ТОЛЬКО история делегации,
  // строки роли `orchestrator` в thread_roles нет
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_xb",
    status: "done",
    updatedAt: 100,
  });
  const roles = host.bb.storage
    .database()
    .prepare("SELECT thread_id FROM thread_roles WHERE role = 'orchestrator'")
    .all() as { thread_id: string }[];
  assert.ok(!roles.some((r) => r.thread_id === "thr_xb"), "у thr_xb не должно быть строки роли");

  for (const requestedBy of ["thr_xb", "thr_yb"]) {
    saveLiveCheckoutRequest(storeOf(host), {
      id: `rq-${requestedBy}`,
      projectId: "proj_a",
      repoRoot: repo,
      canonicalRoot: repo,
      liveDir: join(tmp, "live"),
      targetBranch: "main",
      requestedBy,
      requestedAt: 100,
      status: "pending",
    });
  }

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    for (const id of ["rq-thr_xb", "rq-thr_yb"]) {
      const res = await host.harness.runCli(["live-checkout", "reject", id, "--json"], {});
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
    }
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  // заявители чужого проекта proj_b не разбужены, активный координатор proj_a — да
  assert.ok(!sent.includes("thr_xb"), `thr_xb (чужой проект без роли) не должен быть: ${sent.join(",")}`);
  assert.ok(!sent.includes("thr_yb"), `thr_yb (обычный чужого проекта) не должен быть: ${sent.join(",")}`);
  assert.ok(sent.includes("thr_ca"), `thr_ca (активный координатор proj_a) должен получить: ${sent.join(",")}`);
});

// ── PLUG-457 (аудит выкладки #651): одной действующей привязки
// `coordinator_worktrees` для `requestedBy` мало — нужна активная работа ──

test("live-checkout reject: координатор с одной привязкой coordinator_worktrees не будится", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const bindWt = join(tmp, "cw");
  addWorktree(repo, bindWt, "bw1");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    projects: [],
  });
  // thr_ca — активный координатор proj_a (раздача running)
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "running",
    updatedAt: 300,
  });
  // thr_cb — живой завершённый координатор с действующей привязкой ворктри,
  // но БЕЗ активных задач, раздач и выкладок
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_cb",
    envId: "env_cb",
    repoRoot: `${repo}/.git`,
    worktreePath: bindWt,
    state: "active",
  });
  saveLiveCheckoutRequest(storeOf(host), {
    id: "rq-cb",
    projectId: "proj_a",
    repoRoot: repo,
    canonicalRoot: repo,
    liveDir: join(tmp, "live"),
    targetBranch: "main",
    requestedBy: "thr_cb",
    requestedAt: 100,
    status: "pending",
  });

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const res = await host.harness.runCli(["live-checkout", "reject", "rq-cb", "--json"], {});
    assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.ok(
    !sent.includes("thr_cb"),
    `thr_cb (только действующая привязка, нет активной работы) не должен быть: ${sent.join(",")}`,
  );
  assert.ok(
    sent.includes("thr_ca"),
    `thr_ca (активный координатор) должен получить: ${sent.join(",")}`,
  );
});

test("live-checkout reject: завершённый координатор своего проекта без роли с 0 активных не будится, живой обычный — да", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca"),
      // завершённый координатор ТОГО ЖЕ проекта proj_a, роль не прописана
      thr_xa: live("thr_xa"),
      // обычный живой тред проекта заявки proj_a
      thr_ok: live("thr_ok", { projectId: "proj_a" }),
      // обычный живой тред чужого проекта
      thr_no: live("thr_no", { projectId: "proj_b" }),
      // живой тред без проекта
      thr_np: live("thr_np"),
    },
    projects: [],
  });
  // thr_ca — активный координатор proj_a (раздаёт/выпускает)
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    status: "running",
    updatedAt: 300,
  });
  // thr_xa — ровно 0 активных: только историческая завершённая делегация
  insertDelegation(host, {
    taskKey: "PLUG-3",
    projectId: "proj_a",
    coordinator: "thr_xa",
    status: "done",
    updatedAt: 100,
  });
  assert.ok(
    new DelegationStore(host.bb.storage.database()).isKnownCoordinatorThread("thr_xa"),
    "thr_xa — координатор истории даже без строки роли",
  );
  assert.ok(
    !new DelegationStore(host.bb.storage.database()).isKnownCoordinatorThread("thr_ok"),
    "thr_ok — обычный тред, а не координатор",
  );
  // все три не-координаторских/завершённых — заявители одного и того же проекта заявки
  for (const requestedBy of ["thr_xa", "thr_ok", "thr_no", "thr_np"]) {
    saveLiveCheckoutRequest(storeOf(host), {
      id: `r-${requestedBy}`,
      projectId: "proj_a",
      repoRoot: repo,
      canonicalRoot: repo,
      liveDir: join(tmp, "live"),
      targetBranch: "main",
      requestedBy,
      requestedAt: 100,
      status: "pending",
    });
  }

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    for (const id of ["r-thr_xa", "r-thr_ok", "r-thr_no", "r-thr_np"]) {
      const res = await host.harness.runCli(["live-checkout", "reject", id, "--json"], {});
      assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
    }
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.ok(!sent.includes("thr_xa"), `thr_xa (завершённый свой) не должен быть: ${sent.join(",")}`);
  assert.ok(!sent.includes("thr_no"), `thr_no (обычный чужого проекта) не должен быть: ${sent.join(",")}`);
  assert.ok(!sent.includes("thr_np"), `thr_np (тред без проекта) не должен быть: ${sent.join(",")}`);
  // живой обычный тред того же проекта получает строку
  assert.ok(sent.includes("thr_ok"), `thr_ok (обычный своего проекта) должен получить: ${sent.join(",")}`);
  assert.ok(sent.includes("thr_ca"), `thr_ca (активный координатор proj_a) должен получить: ${sent.join(",")}`);
});

// ── PLUG-457 (правка релизного аудита #642): путь копии с завершающим
// пробелом не съезжает на соседний каталог, а `live-checkout` без пути
// копии отдаёт приоритет активной выкладке проекта ────────────────────

test("§35.7: копия `repo ` с завершающим пробелом не переезжает на соседний `repo`", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "rw");
  const repoSpace = `${repo} `;
  initRepo(repo);
  initRepo(repoSpace);
  const spaceRoot = realpathSync(repoSpace);
  assert.notEqual(spaceRoot, realpathSync(repo));
  const cmd = createCmd();
  const projects = [project("proj_r", repo), project("proj_rs", repoSpace)];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify(projects));
      }
      return ok();
    },
  };

  // §6 r8: проект настройки выкладки — проект ИМЕННО `repo `, не соседа.
  const settings = await settingsProjectId(
    { cmd, bbCli: listCli, localHostId: async () => "h1" },
    repoSpace,
    "proj_del",
    null,
  );
  assert.equal(settings, "proj_rs");
  // §2 п.0: `repo_root` выкладки — тот же каталог с пробелом.
  assert.equal(await repoMainDir({ cmd }, repoSpace), spaceRoot);

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    threads: {
      thr_s: live("thr_s", { projectId: "proj_r" }),
      thr_a: live("thr_a"),
      thr_b: live("thr_b"),
    },
    projects,
  });
  // активный координатор соседнего `repo`
  insertDelegation(host, { projectId: "proj_r", coordinator: "thr_a", updatedAt: 200 });
  // активная выкладка из `repo ` — записаны ровно вычисленные выше значения
  insertRelease(host, {
    projectId: "proj_del",
    settingsProjectId: settings,
    coordinator: "thr_b",
    repoPath: repoSpace,
    repoRoot: spaceRoot,
    hostId: "h1",
  });
  const saved = host.bb.storage
    .database()
    .prepare(
      `SELECT settings_project_id AS p, repo_root AS r FROM releases
       ORDER BY id DESC LIMIT 1`,
    )
    .get() as { p: string; r: string };
  assert.equal(saved.p, "proj_rs");
  assert.equal(saved.p, settings);
  assert.equal(saved.r, spaceRoot);

  // `checkout-notice` из `repo` будит только своего координатора, не `repo `.
  const fromRepo = await runNotice(host, "thr_s", repo);
  assert.deepEqual(fromRepo.out.targets, ["thr_a"]);
  // и наоборот: из `repo ` — только координатора `repo `.
  const fromSpace = await runNotice(host, "thr_s", repoSpace);
  assert.deepEqual(fromSpace.out.targets, ["thr_b"]);
  assert.deepEqual(sent, ["thr_a", "thr_b"]);
});

test("§35.7: separate-git-dir — repoMainDir, settingsProjectId и checkout-notice дают один рабочий корень", async () => {
  const tmp = makeTempDir("orch-cn-");
  const work = join(tmp, "work");
  const meta = join(tmp, "meta.git");
  mkdirSync(work, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", `--separate-git-dir=${meta}`, work]);
  execFileSync("git", ["-C", work, "config", "user.email", "agent@bb.local"]);
  execFileSync("git", ["-C", work, "config", "user.name", "BB Agent"]);
  execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", "init"]);
  const workRoot = realpathSync(work);
  const metaRoot = realpathSync(meta);
  assert.notEqual(workRoot, metaRoot);
  // первая запись `worktree list` — каталог метаданных, а не рабочее дерево
  const firstRecord = execFileSync(
    "git",
    ["-C", work, "worktree", "list", "--porcelain", "-z"],
    { encoding: "utf8" },
  ).split("\0\0")[0]!;
  assert.ok(firstRecord.includes(metaRoot), firstRecord);

  const cmd = createCmd();
  const projects = [project("proj_m", meta), project("proj_w", work)];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify(projects));
      }
      return ok();
    },
  };

  // §2 п.0 и §6 r8: оба пути дают истинный рабочий корень, а не метаданные.
  assert.equal(await repoMainDir({ cmd }, work), workRoot);
  const settings = await settingsProjectId(
    { cmd, bbCli: listCli, localHostId: async () => "h1" },
    work,
    "proj_del",
    null,
  );
  assert.equal(settings, "proj_w");

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    threads: {
      thr_s: live("thr_s", { projectId: "proj_w" }),
      thr_w: live("thr_w"),
      thr_m: live("thr_m"),
    },
    projects,
  });
  // активные координаторы обоих проектов: уведомление получает только proj_w
  insertDelegation(host, {
    taskKey: "PLUG-W",
    projectId: "proj_w",
    coordinator: "thr_w",
    updatedAt: 200,
  });
  insertDelegation(host, {
    taskKey: "PLUG-M",
    projectId: "proj_m",
    coordinator: "thr_m",
    updatedAt: 300,
  });

  const fromWork = await runNotice(host, "thr_s", work);
  assert.deepEqual(fromWork.out.targets, ["thr_w"]);
  assert.deepEqual(sent, ["thr_w"]);
});

test("live-checkout без пути копии: активная выкладка project_id важнее неактивного резерва", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "rp");
  initRepo(repo);
  const sent: string[] = [];
  const listCli: BbCli = {
    run: async (args) => {
      if (args[0] === "project" && args[1] === "list") {
        return ok(JSON.stringify([project("proj_p", repo)]));
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    bbCli: listCli,
    settings: {
      release: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_p: {} },
      }),
    },
    threads: {
      thr_a: live("thr_a"),
      thr_b: live("thr_b"),
    },
    projects: [],
  });
  // A — активная выкладка РОДИТЕЛЬСКОГО proj_p во вложенный proj_n.
  insertRelease(host, {
    projectId: "proj_p",
    settingsProjectId: "proj_n",
    coordinator: "thr_a",
    repoPath: join(tmp, "nested"),
    hostId: "h1",
  });
  // B — неактивный резерв: только сохранённая рабочая копия proj_p.
  insertWorktree(host, {
    projectId: "proj_p",
    coordinator: "thr_b",
    envId: "env_b",
    repoRoot: repo,
    worktreePath: join(tmp, "cb"),
    hostId: "h1",
  });
  // §35.7: без пути копии активный select идёт по точному project_id.
  assert.deepEqual(
    storeOf(host).alertActiveCoordinatorThreadIds({ projectId: "proj_p" }),
    ["thr_a"],
  );

  const callerThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  let res;
  try {
    res = await host.harness.runCli(["live-checkout", "setup", "--json"], {
      cwd: repo,
      projectId: "proj_p",
    });
  } finally {
    if (callerThread) process.env.BB_THREAD_ID = callerThread;
  }
  assert.equal(res!.exitCode, 1, `${res!.stdout}\n${res!.stderr}`);
  await flush();
  await flush();
  // askOwnerLiveCheckout для proj_p адресует карточку активному A, не резерву B.
  assert.deepEqual(
    host.harness.pendingInteractions.map((card) => card.threadId),
    ["thr_a"],
  );
});

test("§35.7: normalizeRepoRoot чистый, хранилище не обращается к ФС синхронно", () => {
  // §24.1 п.7: синхронные realpathSync/existsSync в серверном рантайме
  // запрещены. На 1000 привязок к одному корню прошлая версия делала 1001
  // вызов realpathSync в потоке сервера (аудит выкладки PLUG-457).
  const source = readFileSync(new URL("../src/store.ts", import.meta.url), "utf8");
  assert.equal(
    /\brealpathSync\b|\bexistsSync\b/.test(source),
    false,
    "src/store.ts не должен вызывать синхронные realpathSync/existsSync",
  );
});

test("§35.7: хранилище сравнивает пути строкой, симлинк разрешает карта сервера", () => {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  const store = new DelegationStore(db);
  const real = "/tmp/plug457-real";
  const linked = "/tmp/plug457-link";
  db.prepare(
    `INSERT INTO coordinator_worktrees (
       project_id, coordinator_thread_id, env_id, host_id, repo_root,
       worktree_path, branch, state, created_at, updated_at
     ) VALUES ('proj_a', 'thr_ca', 'env_a', 'h1', ?, '/tmp/plug457-wt', 'bw', 'active', 100, 100)`,
  ).run(`${linked}/.git`);
  // Без карты хранилище не ходит в ФС: симлинк-путь не равен каноническому.
  assert.deepEqual(store.projectIdForNormalizedRepoRoot(real, { hostId: "h1", localHostId: "h1" }), {
    ambiguous: false,
  });
  // Карту готовит server.ts асинхронно ровно один раз за уведомление.
  const canonicalPaths = new Map([[normalizeRepoRoot(`${linked}/.git`), real]]);
  assert.deepEqual(
    store.projectIdForNormalizedRepoRoot(real, {
      hostId: "h1",
      localHostId: "h1",
      canonicalPaths,
    }),
    { projectId: "proj_a", ambiguous: false },
  );
  db.close();
});

test("§35.7: кандидаты путей уникальны и отфильтрованы по локальному хосту", async () => {
  const { host } = await hostWith({ projects: [] });
  // 1000 привязок к одному корню: server.ts должен канонизировать ровно
  // один уникальный путь, а не звать ФС на каждую запись (аудит PLUG-457).
  for (let i = 0; i < 1000; i += 1) {
    insertWorktree(host, {
      projectId: "proj_a",
      coordinator: `thr_c${i}`,
      envId: `env_${i}`,
      repoRoot: "/tmp/plug457-shared/.git",
      worktreePath: `/tmp/plug457-wt-${i}`,
      hostId: "h1",
    });
  }
  insertRelease(host, {
    projectId: "proj_a",
    coordinator: "thr_c0",
    repoPath: "/tmp/plug457-service",
    repoRoot: "/tmp/plug457-shared/.git",
    hostId: "h1",
  });
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_rmt",
    envId: "env_rmt",
    repoRoot: "/tmp/plug457-remote/.git",
    worktreePath: "/tmp/plug457-remote-wt",
    hostId: "h2",
  });
  const store = storeOf(host);
  assert.deepEqual(
    store.repoRootCandidatesForHostScope({ hostId: "h1", localHostId: "h1" }),
    // §35.7 п.3: `repo_path` активной локальной выкладки тоже канонизируется.
    ["/tmp/plug457-shared/.git", "/tmp/plug457-service"],
  );
});

test("§35.7: привязка coordinator_worktrees чужого проекта не адресует координатора (симлинк)", async () => {
  const tmp = makeTempDir("orch-cn-");
  const real = join(tmp, "real");
  initRepo(real);
  const link = join(tmp, "link");
  symlinkSync(real, link);
  const wt = join(tmp, "wt");
  addWorktree(real, wt, "feature");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src"),
      thr_co: live("thr_co"),
    },
    projects: [project("proj_a", real)],
  });
  // У координатора активная раздача в соседнем проекте, но сохранённая
  // привязка к этому репозиторию записана через симлинк
  // (`--git-common-dir` мог вернуть путь через ссылку).
  insertDelegation(host, {
    projectId: "proj_b",
    coordinator: "thr_co",
    status: "running",
    updatedAt: 100,
  });
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_co",
    envId: "env_a",
    repoRoot: `${link}/.git`,
    worktreePath: wt,
    hostId: "h1",
  });
  // §35.7 (аудит выкладки #646): действующая привязка проекта A без
  // активности в A не адресует координатора — он занят в чужом проекте.
  const foreign = await runNotice(host, "thr_src", wt);
  assert.equal(foreign.out.delivered, false);
  assert.deepEqual(foreign.out.targets, []);
  assert.deepEqual(sent, []);
  // С активностью в своём проекте та же привязка (repo_root через симлинк)
  // адресует координатора.
  insertDelegation(host, {
    taskKey: "PLUG-3",
    projectId: "proj_a",
    coordinator: "thr_co",
    status: "running",
    updatedAt: 200,
  });
  const own = await runNotice(host, "thr_src", wt, "feature2");
  assert.equal(own.out.delivered, true);
  assert.deepEqual(own.out.targets, ["thr_co"]);
  assert.deepEqual(sent, ["thr_co"]);
});

test("§35.7: недоступный gitdir связанного worktree — git-error, не проект треда", async () => {
  // `not a git repository: <путь>` — ошибка чтения метаданных, а не обычный
  // не-git каталог: фоллбэк на `thr.projectId` запрещён (иначе будится
  // координатор чужого проекта).
  const tmp = makeTempDir("orch-cn-");
  const copy = join(tmp, "wt");
  mkdirSync(copy, { recursive: true });
  const sent: string[] = [];
  const cmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("worktree")) {
        return {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: not a git repository: /tmp/missing/.git/worktrees/wt1",
        };
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", copy)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", copy);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("§35.7: файл .git с недоступным gitdir — ошибка метаданных, не проект треда", async () => {
  const tmp = makeTempDir("orch-cn-");
  const copy = join(tmp, "wt");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, ".git"), "gitdir: /tmp/nonexistent-gitdir\n");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [project("proj_a", copy)],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });

  const { out } = await runNotice(host, "thr_src", copy);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("§24 п.3: вложенный worktree внутри копии координатора подавляется, соседний — нет", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const cw = join(tmp, "cw");
  initRepo(repo);
  addWorktree(repo, cw, "bw1");
  const nested = join(cw, "nested-wt");
  mkdirSync(nested, { recursive: true });
  const sibling = join(tmp, "cw2");
  addWorktree(repo, sibling, "bw2");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a" }),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: `${repo}/.git`,
    worktreePath: cw,
  });
  // Ещё один активный координатор проекта — чтобы отличить подавление от
  // «нет адресатов».
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_cb" });

  const inside = await runNotice(host, "thr_ca", nested);
  assert.equal(inside.out.suppressed, true);
  assert.equal(inside.out.delivered, false);
  assert.deepEqual(inside.out.targets, []);
  assert.deepEqual(sent, []);

  const neighbour = await runNotice(host, "thr_ca", sibling);
  assert.notEqual(neighbour.out.suppressed, true);
  assert.equal(neighbour.out.delivered, true);
  assert.deepEqual(neighbour.out.targets, ["thr_cb"]);
  assert.deepEqual(sent, ["thr_cb"]);
});

test("§35.7 п.3: симлинк repo_path на owner-copy при сбое git не подавляется", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "real");
  initRepo(repo);
  const link = join(tmp, "link");
  symlinkSync(repo, link);
  const sent: string[] = [];
  const cmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("worktree")) {
        return { exitCode: 1, stdout: "", stderr: "fatal: permission denied" };
      }
      return ok();
    },
  };
  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_co: live("thr_co", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_co");
  insertRelease(host, {
    projectId: "proj_a",
    coordinator: "thr_co",
    repoPath: link,
    repoRoot: repo,
    hostId: "h1",
  });

  const { out } = await runNotice(host, "thr_co", repo);
  assert.notEqual(out.suppressed, true);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

// ── PLUG-457 (правка релизного аудита #646): привязка
// `coordinator_worktrees` маршрутизирует только вместе с активностью в своём
// проекте, а сбой зонда Git не подавляет основную копию владельца ──────────

test("§35.7: привязка чужого проекта не пробуждает координатора (env-removed и active)", async (t) => {
  // Подтверждено на SQLite в памяти (аудит выкладки #646): checkout проекта A
  // выбирал координатора с единственной активной делегацией в проекте B,
  // если от A осталась локальная запись ворктри.
  for (const state of ["env-removed", "active"]) {
    await t.test(`привязка proj_a в состоянии ${state}`, async () => {
      const tmp = makeTempDir("orch-cn-");
      const repo = join(tmp, "ra");
      initRepo(repo);
      const sent: string[] = [];
      const { host } = await hostWith({
        sent,
        threads: {
          thr_src: live("thr_src", { projectId: "proj_a" }),
          thr_cb: live("thr_cb"),
        },
        projects: [],
      });
      insertDelegation(host, { projectId: "proj_b", coordinator: "thr_cb" });
      insertWorktree(host, {
        projectId: "proj_a",
        coordinator: "thr_cb",
        envId: "env_w",
        repoRoot: `${repo}/.git`,
        worktreePath: join(tmp, "cw"),
        state,
      });

      const { out } = await runNotice(host, "thr_src", repo);
      assert.equal(out.delivered, false);
      assert.deepEqual(out.targets, []);
      assert.deepEqual(sent, []);
    });
  }
});

test("§35.7: действующая привязка своего проекта с активностью в нём адресует координатора", async () => {
  // Обратный полюс правки: подтверждённая связь `координатор → привязка →
  // активность в том же проекте` маршрутизацию сохраняет.
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  initRepo(repo);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
    },
    projects: [],
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_ca" });
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_w",
    repoRoot: `${repo}/.git`,
    worktreePath: join(tmp, "cw"),
  });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

test("§35.7 п.3: сбой зонда git не подавляет основную копию владельца", async (t) => {
  for (const errorKind of ["git-error", "projects-list-error"] as const) {
    await t.test(errorKind, async () => {
      const tmp = makeTempDir("orch-cn-");
      const repo = join(tmp, "r");
      initRepo(repo);
      const cmd: CmdRunner = {
        run: async () => ({ exitCode: 1, stdout: "", stderr: "fatal: permission denied" }),
      };
      const sent: string[] = [];
      const { host } = await hostWith({
        sent,
        cmd,
        projectsError: errorKind === "projects-list-error",
        threads: {
          thr_co: live("thr_co", { projectId: "proj_a", parentThreadId: "thr_p" }),
          thr_p: live("thr_p"),
          thr_ex: live("thr_ex", { environmentId: "env_d" }),
        },
        environments: {
          // project-default environment делегации совпадает с owner-copy
          env_d: { id: "env_d", path: repo, hostId: "h1" },
        },
        projects: [project("proj_a", repo)],
      });
      setRole(host, "thr_co");
      // Ни своего ворктри, ни активной выкладки — только делегация со средой
      // на пути основной копии владельца.
      insertDelegation(host, {
        projectId: "proj_a",
        coordinator: "thr_co",
        threadId: "thr_ex",
        envId: "env_d",
      });

      const { out } = await runNotice(host, "thr_co", repo);
      assert.notEqual(out.suppressed, true);
      assert.equal(out.delivered, true);
      // При сбое зонда Git координаторы не выбираются: строка идёт только
      // живому не-координаторскому caller.
      assert.deepEqual(out.targets, ["thr_p"]);
      assert.deepEqual(sent, ["thr_p"]);
    });
  }
});

// ── PLUG-457 (правка релизного аудита #647): битая ссылка `.git` — сбой
// метаданных, а не «не репозиторий»; вложенный самостоятельный репозиторий
// внутри ворктри координатора не считается основной копией владельца ────────

test("§35.7: битая ссылка .git — git-error, координаторы не получают уведомление", async () => {
  const tmp = makeTempDir("orch-cn-");
  const copy = join(tmp, "wt");
  mkdirSync(copy, { recursive: true });
  // `stat` следует по ссылке и даёт ENOENT, `lstat` видит саму запись `.git`.
  symlinkSync("/nonexistent/gitdir", join(copy, ".git"));
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_s: live("thr_s", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_c: live("thr_c"),
    },
    projects: [project("proj_a", copy)],
  });
  setRole(host, "thr_p");
  setRole(host, "thr_c", 200);
  // Активные координаторы того же проекта: один пришёл бы как ownerThread,
  // другой — как caller по `parentThreadId`.
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_c" });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_a",
    coordinator: "thr_p",
  });

  const { out } = await runNotice(host, "thr_s", copy);
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.deepEqual(sent, []);
});

test("§24 п.3: вложенный самостоятельный репозиторий внутри ворктри координатора подавляется", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const cw = join(tmp, "cw");
  initRepo(repo);
  addWorktree(repo, cw, "bw1");
  const sub = join(cw, "subrepo");
  mkdirSync(sub, { recursive: true });
  // Самостоятельный репозиторий внутри ворктри; проектом не зарегистрирован.
  initRepo(sub);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_cb" }),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: `${repo}/.git`,
    worktreePath: cw,
  });
  insertDelegation(host, { projectId: "proj_a", coordinator: "thr_cb" });

  const nested = await runNotice(host, "thr_ca", sub);
  assert.equal(nested.out.suppressed, true);
  assert.equal(nested.out.delivered, false);
  assert.deepEqual(nested.out.targets, []);
  assert.deepEqual(sent, []);

  // Основная копия владельца снаружи ворктри координатора не подавляется.
  const owner = await runNotice(host, "thr_ca", repo, "f2");
  assert.notEqual(owner.out.suppressed, true);
  assert.equal(owner.out.delivered, true);
  assert.deepEqual(owner.out.targets, ["thr_cb"]);
  assert.deepEqual(sent, ["thr_cb"]);
});

// ── PLUG-457 (правка релизного аудита #648): отдельный Git-репозиторий среды
// делегации — не основная копия владельца; один projects.list и один realpath
// на уникальный путь за уведомление ─────────────────────────────────────────

test("§35.7 п.3: отдельный Git-репозиторий среды делегации подавляется, основная копия проекта — нет", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const delegated = join(tmp, "delegated");
  initRepo(repo);
  // Среда делегации — самостоятельный клон со своим корнем, не вложенный
  // в зарегистрированные ворктри и не являющийся путём проекта.
  initRepo(delegated);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_ex: live("thr_ex", { environmentId: "env_x" }),
    },
    environments: { env_x: { id: "env_x", path: delegated, hostId: "h1" } },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    threadId: "thr_ex",
    envId: "env_x",
  });

  const child = await runNotice(host, "thr_ca", delegated);
  assert.equal(child.out.suppressed, true);
  assert.equal(child.out.delivered, false);
  assert.deepEqual(child.out.targets, []);
  assert.deepEqual(sent, []);

  // Подтверждённый основной путь проекта из projects.list() не подавляется.
  const owner = await runNotice(host, "thr_ca", repo, "f2");
  assert.notEqual(owner.out.suppressed, true);
  assert.equal(owner.out.delivered, true);
  assert.deepEqual(owner.out.targets, ["thr_p"]);
  assert.deepEqual(sent, ["thr_p"]);
});

test("§35.7 п.3: checkout-notice читает projects.list один раз и канонизирует уникальный путь один раз", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const cw = join(tmp, "cw");
  const child = join(tmp, "child");
  initRepo(repo);
  addWorktree(repo, cw, "bw1");
  addWorktree(repo, child, "bw2");
  const sent: string[] = [];
  const { host, counts } = await hostWith({
    sent,
    threads: {
      thr_ca: live("thr_ca", { projectId: "proj_a", parentThreadId: "thr_p" }),
      thr_p: live("thr_p"),
      thr_ex: live("thr_ex", { environmentId: "env_x" }),
    },
    environments: { env_x: { id: "env_x", path: child, hostId: "h1" } },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_ca");
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: `${repo}/.git`,
    worktreePath: cw,
  });
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    threadId: "thr_ex",
    envId: "env_x",
  });

  const calls: string[] = [];
  const mutable = fsp as unknown as {
    realpath: (path: string, ...rest: unknown[]) => Promise<string>;
  };
  const original = mutable.realpath;
  mutable.realpath = async (path, ...rest) => {
    calls.push(path);
    return original(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    const { out } = await runNotice(host, "thr_ca", child);
    assert.equal(out.suppressed, true);
    assert.equal(out.delivered, false);
    assert.deepEqual(out.targets, []);
    assert.deepEqual(sent, []);
  } finally {
    mutable.realpath = original;
    syncBuiltinESMExports();
  }

  // PLUG-457 (заход 50, блокер #2): ровно ОДИН `realpath` на уникальный путь,
  // включая саму копию. Повторный `realpath` того же пути запрещён — снимок
  // идентичности копии снимается без `realpath` (stat/lstat/readFile).
  // `repo` и `repo/.git` по-прежнему законно проверяются раздельно: при
  // linked worktree `rev-parse` подтверждает общий каталог метаданных.
  const rawCounts = new Map<string, number>();
  for (const path of calls) {
    rawCounts.set(path, (rawCounts.get(path) ?? 0) + 1);
  }
  assert.equal(rawCounts.get(child), 1);
  const repeated = [...rawCounts.entries()].filter(([, count]) => count > 1);
  assert.deepEqual(repeated, []);
  assert.equal(counts.projectsList, 1);
});

// ── PLUG-457 (заход 50, блокер #1): подмена/переключение копии во время
// проверки не должна маршрутизировать уведомление координатору чужого
// репозитория; живые обычные вызывающие уведомление сохраняют ────────────────

test("PLUG-457: зарегистрированный симлинк канонизируется ровно один раз", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "ra");
  const child = join(tmp, "child");
  const link = join(tmp, "link");
  initRepo(repo);
  addWorktree(repo, child, "bw2");
  symlinkSync(child, link);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_s3: live("thr_s3", { projectId: "proj_c1", parentThreadId: "thr_c3" }),
      thr_c3: live("thr_c3"),
      thr_x3: live("thr_x3", { environmentId: "env_x3", environmentHostId: "h1" }),
    },
    environments: { env_x3: { id: "env_x3", path: link, hostId: "h1" } },
    projects: [project("proj_c1", repo)],
  });
  setRole(host, "thr_s3");
  insertWorktree(host, {
    projectId: "proj_c1",
    coordinator: "thr_s3",
    envId: "env_w3",
    repoRoot: repo,
    worktreePath: link,
  });
  insertRelease(host, {
    taskKey: "PLUG-C1",
    projectId: "proj_c1",
    coordinator: "thr_s3",
    repoPath: link,
    repoRoot: repo,
    hostId: "h1",
  });
  insertDelegation(host, {
    taskKey: "PLUG-C2",
    projectId: "proj_c1",
    coordinator: "thr_s3",
    threadId: "thr_x3",
    envId: "env_x3",
    updatedAt: 200,
  });

  const calls: string[] = [];
  const mutable = fsp as unknown as {
    realpath: (path: string, ...rest: unknown[]) => Promise<string>;
  };
  const original = mutable.realpath;
  mutable.realpath = async (path, ...rest) => {
    calls.push(path);
    return original(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await runNotice(host, "thr_s3", link);
  } finally {
    mutable.realpath = original;
    syncBuiltinESMExports();
  }

  const rawCounts = new Map<string, number>();
  for (const path of calls) {
    rawCounts.set(path, (rawCounts.get(path) ?? 0) + 1);
  }
  assert.equal(rawCounts.get(link), 1);
  const repeated = [...rawCounts.entries()].filter(([, count]) => count > 1);
  assert.deepEqual(repeated, []);
});

// ── PLUG-457 (правка релизного аудита #649): внешний симлинк `.git` не должен
// подменять корень рабочей копии путём каталога метаданных ───────────────────

test("§35.7 п.3: внешний симлинк .git не уводит checkout-notice чужому координатору", async () => {
  const tmp = makeTempDir("orch-cn-");
  const realA = join(tmp, "ra");
  const externalMeta = join(tmp, "meta");
  const linkA = join(tmp, "la");
  mkdirSync(realA, { recursive: true });
  mkdirSync(externalMeta, { recursive: true });
  // `.git` проекта A — внешний симлинк на каталог метаданных, не совпадающий
  // с рабочим каталогом. Основной путь проекта A в projects.list() — linkA.
  symlinkSync(externalMeta, join(realA, ".git"));
  symlinkSync(realA, linkA);

  const sent: string[] = [];
  // Зонд Git возвращает корень рабочей копии realA: именно этот путь должен
  // резолвиться в realA, а не в каталог метаданных через кэш `/.git`-привязки.
  const cmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("worktree")) {
        return {
          exitCode: 0,
          stdout: `worktree ${realA}\nHEAD abc\nbranch refs/heads/main\n`,
          stderr: "",
        };
      }
      if (args.includes("rev-parse")) {
        // Реальный Git при `.git`-симлинке на каталог метаданных отвечает:
        // git-dir = common-dir = каталог метаданных, рабочее дерево — realA.
        const arg = args[args.length - 1];
        const stdout =
          arg === "--show-toplevel" ? `${realA}\n` : `${externalMeta}\n`;
        return { exitCode: 0, stdout, stderr: "" };
      }
      return ok();
    },
  };

  const { host } = await hostWith({
    sent,
    cmd,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    projects: [project("proj_a", linkA), project("proj_b", externalMeta)],
  });
  // Привязка ворктри хранит `/.git`-путь: до зонда Git она не должна заполнять
  // кэш так, чтобы `realA` стал `externalMeta`.
  insertWorktree(host, {
    projectId: "proj_a",
    coordinator: "thr_ca",
    envId: "env_cw",
    repoRoot: join(realA, ".git"),
    worktreePath: realA,
  });
  insertDelegation(host, {
    taskKey: "PLUG-1",
    projectId: "proj_a",
    coordinator: "thr_ca",
    updatedAt: 100,
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_cb",
    updatedAt: 200,
  });

  const { out } = await runNotice(host, "thr_src", realA);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_ca"]);
  assert.deepEqual(sent, ["thr_ca"]);
});

// ── PLUG-457 (аудит выкладки #650): `separate-git-dir`/внешний `.git` и
// подмодули: первая запись `worktree list` — каталог метаданных, корень
// рабочей копии подтверждает только `rev-parse --show-toplevel` ─────────────

test("§35.7: separate-git-dir — корень рабочей копии, linked worktree fail-closed", async () => {
  const tmp = makeTempDir("orch-cn-");
  const meta = join(tmp, "meta");
  const work = join(tmp, "work");
  mkdirSync(work, { recursive: true });
  execFileSync("git", [
    "init",
    "-q",
    "-b",
    "main",
    `--separate-git-dir=${meta}`,
    work,
  ]);
  execFileSync("git", ["-C", work, "config", "user.email", "agent@bb.local"]);
  execFileSync("git", ["-C", work, "config", "user.name", "BB Agent"]);
  execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", "init"]);
  // Внешние метаданные: `.git` рабочей копии — файл, его первая запись
  // `worktree list` указывает на `meta`, а не на `work`.
  assert.match(readFileSync(join(work, ".git"), "utf8"), /^gitdir: /);

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_s: live("thr_s", { projectId: "proj_a" }),
      thr_ca: live("thr_ca"),
      thr_cb: live("thr_cb"),
    },
    // Проект B сидит на пути каталога метаданных: если сервер примет первую
    // запись за корень, уведомление уйдёт его координатору.
    projects: [project("proj_a", work), project("proj_b", meta)],
  });
  insertDelegation(host, {
    taskKey: "PLUG-2",
    projectId: "proj_b",
    coordinator: "thr_cb",
    updatedAt: 200,
  });
  insertDelegation(host, {
    taskKey: "PLUG-3",
    projectId: "proj_a",
    coordinator: "thr_ca",
    updatedAt: 300,
  });

  const own = await runNotice(host, "thr_s", work);
  assert.equal(own.out.delivered, true);
  assert.deepEqual(own.out.targets, ["thr_ca"]);
  assert.ok(!sent.includes("thr_cb"), `thr_cb не должен: ${sent.join(",")}`);

  // Linked worktree основной копии с вынесенными метаданными: первая запись
  // по-прежнему `meta`, поэтому истинный корень основной копии не подтверждён —
  // выбор координаторов блокируется, никто не получает уведомление.
  const linked = join(tmp, "linked");
  addWorktree(work, linked, "bw1");
  const viaLinked = await runNotice(host, "thr_s", linked);
  assert.equal(viaLinked.out.delivered, false);
  assert.deepEqual(viaLinked.out.targets, []);
  assert.deepEqual(sent, ["thr_ca"]);
});

// ── PLUG-457 (аудит выкладки #663): каталог метаданных с собственной
// записью `.git` всё равно не становится рабочим корнем ────────────────────

test("§35.7 #663: separate-git-dir — `.git` внутри метаданных не делает их рабочим корнем", async () => {
  const tmp = makeTempDir("orch-cn-");
  const meta = join(tmp, "meta");
  const work = join(tmp, "work");
  mkdirSync(work, { recursive: true });
  execFileSync("git", [
    "init",
    "-q",
    "-b",
    "main",
    `--separate-git-dir=${meta}`,
    work,
  ]);
  execFileSync("git", ["-C", work, "config", "user.email", "agent@bb.local"]);
  execFileSync("git", ["-C", work, "config", "user.name", "BB Agent"]);
  execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", "init"]);
  const wt = join(tmp, "wt");
  addWorktree(work, wt, "feat");
  // Вложенный git-репозиторий внутри каталога метаданных: `isGitMetaDir(meta)`
  // вернёт false, а `lstat(meta/.git)` успешен — именно этот случай раньше
  // принимал `meta` за подтверждённый рабочий корень.
  mkdirSync(join(meta, ".git"), { recursive: true });

  const cmd = createCmd();
  const root = await resolveGitWorktreeRoot(cmd, wt);
  assert.deepEqual(root, {
    notRepo: false,
    failed: true,
    noMainWorktree: true,
    failureReason: "git-error",
  });
  assert.equal(root.repoRoot, undefined);

  // Выкладка из связанной копии не должна получить свой ключ блокировки цели.
  await assert.rejects(
    () => repoMainDir({ cmd }, wt),
    (e: any) => e?.code === "release-refused",
  );

  // Аудит #664: путь к подкаталогу связанной копии не имеет собственного
  // `.git`, поэтому обе старые эвристики пропускали `rev-parse` и отдавали
  // каталог метаданных `<meta>` как рабочий корень.
  const sub = join(wt, "nested", "dir");
  mkdirSync(sub, { recursive: true });
  const subRoot = await resolveGitWorktreeRoot(cmd, sub);
  assert.deepEqual(subRoot, {
    notRepo: false,
    failed: true,
    noMainWorktree: true,
    failureReason: "git-error",
  });
  assert.equal(subRoot.repoRoot, undefined);
  await assert.rejects(
    () => repoMainDir({ cmd }, sub),
    (e: any) => e?.code === "release-refused",
  );

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_m1: live("thr_m1"),
      thr_m2: live("thr_m2", { projectId: "proj_m1" }),
    },
    // Проект зарегистрирован на каталоге метаданных: старая проверка нашла бы
    // его корнем `meta` и разбудила активного координатора.
    projects: [project("proj_m1", meta)],
  });
  insertDelegation(host, {
    projectId: "proj_m1",
    coordinator: "thr_m1",
    status: "running",
    updatedAt: 100,
  });

  const notice = await runNotice(host, "thr_m2", wt);
  assert.equal(notice.out.delivered, false);
  assert.deepEqual(notice.out.targets, []);
  assert.ok(!sent.includes("thr_m1"), `thr_m1 не должен: ${sent.join(",")}`);

  const viaSub = await runNotice(host, "thr_m2", sub);
  assert.equal(viaSub.out.delivered, false);
  assert.deepEqual(viaSub.out.targets, []);
  assert.ok(!sent.includes("thr_m1"), `thr_m1 не должен (sub): ${sent.join(",")}`);
});

test("§35.7: worktree list -z сохраняет завершающие \\r и \\n в пути копии", async () => {
  const tmp = makeTempDir("orch-cn-");
  const base = join(tmp, "d");
  const cr = `${base}\r`;
  const nl = `${base}\nx`;
  initRepo(base);
  initRepo(cr);
  initRepo(nl);
  const cmd = createCmd();
  // §2 п.0: и основной каталог release, и зонд checkout-notice получают путь
  // без обрезки `\r`/`\n` — соседние каталоги не коллидируют.
  assert.equal(await repoMainDir({ cmd }, cr), realpathSync(cr));
  assert.equal(await repoMainDir({ cmd }, nl), realpathSync(nl));
  assert.notEqual(realpathSync(cr), realpathSync(base));

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_s: live("thr_s", { projectId: "proj_d" }),
      thr_d: live("thr_d"),
      thr_c: live("thr_c"),
      thr_n: live("thr_n"),
    },
    projects: [
      project("proj_d", base),
      project("proj_cr", cr),
      project("proj_nl", nl),
    ],
  });
  insertDelegation(host, {
    projectId: "proj_d",
    coordinator: "thr_d",
    taskKey: "PLUG-2",
    updatedAt: 200,
  });
  insertDelegation(host, {
    projectId: "proj_cr",
    coordinator: "thr_c",
    taskKey: "PLUG-3",
    updatedAt: 300,
  });
  insertDelegation(host, {
    projectId: "proj_nl",
    coordinator: "thr_n",
    taskKey: "PLUG-4",
    updatedAt: 400,
  });

  assert.deepEqual((await runNotice(host, "thr_s", cr)).out.targets, ["thr_c"]);
  assert.deepEqual((await runNotice(host, "thr_s", nl)).out.targets, ["thr_n"]);
  assert.deepEqual((await runNotice(host, "thr_s", base)).out.targets, ["thr_d"]);

  // Хук: на Linux `git rev-parse --show-toplevel` печатает `<путь>\n`, где
  // `\r` — часть имени каталога. Снимается только LF, путь копии доезжает до
  // сервера целиком и адресуется проекту `proj_cr`, а не соседнему `proj_d`.
  const calls = join(tmp, "bb-args");
  const bbCli = join(tmp, "fake-bb");
  writeFileSync(
    bbCli,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done >> '${calls}'\nexit 0\n`,
    { mode: 0o755 },
  );
  const hookDbPath = join(tmp, "hook.db");
  const hookDb = new Database(hookDbPath);
  for (const migration of MIGRATIONS) hookDb.exec(migration);
  hookDb
    .prepare(
      `INSERT INTO thread_roles (thread_id, role, decided_at, source)
       VALUES ('thr_s', 'orchestrator', 100, 'owner')`,
    )
    .run();
  hookDb.close();

  const hook = spawnSync(
    "node",
    [new URL("../hooks/post-checkout", import.meta.url).pathname, "0".repeat(40), "1".repeat(40), "1"],
    {
      cwd: cr,
      encoding: "utf8",
      env: {
        ...process.env,
        BB_THREAD_ID: "thr_s",
        BB_CLI: bbCli,
        ORCHESTRATOR_DB_PATH: hookDbPath,
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
  assert.equal(hook.status, 0, hook.stderr);
  const argv = readFileSync(calls, "utf8").split("\0");
  const copyArg = argv[argv.indexOf("--copy") + 1];
  assert.equal(copyArg, realpathSync(cr));
  assert.notEqual(copyArg, realpathSync(base));
  assert.deepEqual((await runNotice(host, "thr_s", copyArg!, "from-hook")).out.targets, [
    "thr_c",
  ]);
});

test("§35.7: EACCES на сохранённом пути проекта блокирует маршрутизацию координаторов", async () => {
  // Аудит выкладки PLUG-457: нечитаемый сохранённый `repo_root`
  // (`EACCES`, не `ENOENT`) мог скрывать симлинк-конфликт двух проектов на
  // одну копию: карта канонизации молча оставляла строковое сравнение, и
  // уведомление будило координатора проекта A. Ошибка доступа обязана
  // блокировать маршрутизацию координаторов из ОБОИХ путей доставки,
  // сохраняя обычных живых вызывающих.
  const tmp = makeTempDir("orch-cn-");
  const repoA = join(tmp, "repoA");
  initRepo(repoA);
  const blockedDir = join(tmp, "blocked");
  mkdirSync(blockedDir, { recursive: true });
  // Сохранённая привязка proj_eb ведёт на копию proj_ea через симлинк внутри
  // каталога, который станет нечитаемым.
  const linkB = join(blockedDir, "repoB-link");
  symlinkSync(repoA, linkB);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_ec: live("thr_ec", { parentThreadId: "thr_eu", projectId: "proj_ea" }),
      thr_eu: live("thr_eu"),
      thr_ea: live("thr_ea"),
      thr_eb: live("thr_eb"),
    },
    // Основной путь proj_eb отсутствует — единственная ошибка доступа приходит
    // из сохранённого `repo_root` этого проекта.
    projects: [project("proj_ea", repoA), project("proj_eb", join(tmp, "missing-eb"))],
  });
  insertDelegation(host, {
    taskKey: "PLUG-EA",
    projectId: "proj_ea",
    coordinator: "thr_ea",
    updatedAt: 200,
  });
  insertDelegation(host, {
    taskKey: "PLUG-EB",
    projectId: "proj_eb",
    coordinator: "thr_eb",
    updatedAt: 300,
  });
  // Источник — дочерний тред обычного вызывающего; координатор `thr_ea`
  // попадает в `callers` через `coordinator_thread_id` своей делегации.
  insertDelegation(host, {
    taskKey: "PLUG-EC",
    projectId: "proj_ea",
    coordinator: "thr_ea",
    threadId: "thr_ec",
    updatedAt: 400,
  });
  insertWorktree(host, {
    projectId: "proj_eb",
    coordinator: "thr_eb",
    envId: "env_eb",
    repoRoot: `${linkB}/.git`,
    worktreePath: join(tmp, "wt-eb"),
    hostId: "h1",
  });
  try {
    await fsp.chmod(blockedDir, 0o000);
    const { out } = await runNotice(host, "thr_ec", repoA);
    assert.ok(!sent.includes("thr_ea"), `координатор proj_ea не должен: ${sent.join(",")}`);
    assert.ok(!sent.includes("thr_eb"), `координатор proj_eb не должен: ${sent.join(",")}`);
    assert.deepEqual(out.targets, ["thr_eu"]);
    assert.deepEqual(sent, ["thr_eu"]);
  } finally {
    await fsp.chmod(blockedDir, 0o700);
  }
});

// ── PLUG-457 (аудит выкладки, заход 32): недоступный сохранённый
// `coordinator_worktrees.worktree_path` блокирует подавление и оба пути
// доставки координаторам, сохраняя живых обычных вызывающих ────────────────

test("§35.7 п.3: EACCES на сохранённом worktree_path блокирует подавление и координаторов", async () => {
  // Аудит выкладки #658: ошибка канонизации сохранённого `worktree_path`
  // (не `repo_root`) проглатывалась. Если checkout сделан в другом ворктри
  // того же координатора, уведомление ошибочно подавлялось; если в чужой
  // копии — будился координатор чужого проекта. Оба исхода расходятся с
  // §35.7 п.3 и ADR-0051.
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const otherRepo = join(tmp, "other");
  initRepo(otherRepo);
  const wtOk = join(tmp, "wt-ok");
  addWorktree(repo, wtOk, "ok-branch");
  const blockedDir = join(tmp, "blocked");
  mkdirSync(blockedDir, { recursive: true });
  // Второй сохранённый ворктри координатора — симлинк внутри каталога,
  // который станет нечитаемым: `realpath` вернёт `EACCES`, а не `ENOENT`.
  const wtBlocked = join(blockedDir, "wt-blocked");
  symlinkSync(repo, wtBlocked);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_w1: live("thr_w1", { parentThreadId: "thr_w2", projectId: "proj_w1" }),
      thr_w2: live("thr_w2"),
      thr_w3: live("thr_w3", { parentThreadId: "thr_w2", projectId: "proj_w5" }),
      thr_w4: live("thr_w4"),
    },
    projects: [project("proj_w1", repo), project("proj_w5", otherRepo)],
  });
  setRole(host, "thr_w1");
  setRole(host, "thr_w4");
  insertWorktree(host, {
    projectId: "proj_w1",
    coordinator: "thr_w1",
    envId: "env_w1",
    repoRoot: repo,
    worktreePath: wtOk,
    hostId: "h1",
  });
  insertWorktree(host, {
    projectId: "proj_w2",
    coordinator: "thr_w1",
    envId: "env_w2",
    repoRoot: repo,
    worktreePath: wtBlocked,
    hostId: "h1",
  });
  // Активный координатор чужого проекта: без блокировки он получил бы
  // уведомление в случае (б) через owner-thread проекта `otherRepo`.
  insertDelegation(host, {
    taskKey: "PLUG-W5",
    projectId: "proj_w5",
    coordinator: "thr_w4",
    updatedAt: 500,
  });
  try {
    await fsp.chmod(blockedDir, 0o000);
    // (а) координатор переключает свой доступный ворктри `wtOk`:
    // недоступный `wtBlocked` не даёт подавить уведомление; координаторов
    // нет, живой обычный родитель `thr_w2` получает строку.
    const a = await runNotice(host, "thr_w1", wtOk, "feat");
    assert.notEqual(a.out.suppressed, true, "EACCES не должен подавлять уведомление");
    assert.equal(a.out.delivered, true);
    assert.deepEqual(a.out.targets, ["thr_w2"]);
    assert.deepEqual(sent, ["thr_w2"]);

    sent.length = 0;
    // (б) обычный дочерний тред переключает чужой репозиторий: активный
    // координатор `thr_w4` не адресуется (оба пути заблокированы), а живой
    // обычный вызывающий `thr_w2` уведомление получает.
    const b = await runNotice(host, "thr_w3", otherRepo, "feat");
    assert.notEqual(b.out.suppressed, true);
    assert.equal(b.out.delivered, true);
    assert.deepEqual(b.out.targets, ["thr_w2"]);
    assert.deepEqual(sent, ["thr_w2"]);
  } finally {
    await fsp.chmod(blockedDir, 0o700);
  }
});

// ── PLUG-457 (правки аудита выкладки #655): недоступный симлинк основного
// пути не должен ошибочно подавлять уведомление, а ключ дедупликации обязан
// быть однозначным при `|` в пути и ветке ────────────────────────────────────

test("§35.7 п.3: EACCES на симлинке основного пути проекта не подавляет уведомление", async () => {
  // Аудит выкладки PLUG-457 #655: `canonicalPath` при `EACCES` на симлинке
  // основного пути проекта возвращал исходную строку, `ownerCopyRoots` не
  // подтверждал owner-copy, а проверка `delegationRefs` подавляла checkout —
  // живой обычный вызывающий не получал уведомление. Ошибка доступа обязана
  // отключать подавление целиком.
  const tmp = makeTempDir("orch-cn-");
  const repoA = join(tmp, "repoA");
  initRepo(repoA);
  const blockedDir = join(tmp, "blocked");
  mkdirSync(blockedDir, { recursive: true });
  const projectLink = join(blockedDir, "repoA-link");
  symlinkSync(repoA, projectLink);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_s1: live("thr_s1", { projectId: "proj_s1", parentThreadId: "thr_u1" }),
      thr_u1: live("thr_u1"),
    },
    // Основной путь проекта — симлинк внутри каталога, который станет
    // нечитаемым: канонизация обязана бросить `EACCES`, а не вернуть строку.
    projects: [project("proj_s1", projectLink)],
    environments: { env_s1: { id: "env_s1", path: repoA, hostId: "h1" } },
  });
  setRole(host, "thr_s1");
  // Среда делегации смотрит на ту же копию напрямую: без защиты owner-copy
  // проверка `delegationRefs` подавила бы уведомление.
  insertDelegation(host, {
    projectId: "proj_s1",
    coordinator: "thr_s1",
    envId: "env_s1",
  });
  try {
    await fsp.chmod(blockedDir, 0o000);
    const { out } = await runNotice(host, "thr_s1", repoA, "feat");
    assert.notEqual(out.suppressed, true);
    assert.equal(out.delivered, true);
    // Координатор не адресуется при неподтверждённой маршрутизации
    // (`resolutionBlocked`), живой обычный родитель — получает строку.
    assert.deepEqual(out.targets, ["thr_u1"]);
    assert.deepEqual(sent, ["thr_u1"]);
  } finally {
    await fsp.chmod(blockedDir, 0o700);
  }
});

test("§35.7 п.3: `|` в пути и ветке не склеивает ключ дедупликации checkout-notice", async () => {
  // Аудит выкладки PLUG-457 #655: ключ `${threadId}|${copy}|${branch}`
  // совпадал для пар «<tmp>/work, topic|ready» и «<tmp>/work|topic, ready»,
  // поэтому второй checkout считался дублем и не доставлялся.
  const tmp = makeTempDir("orch-cn-");
  const work = join(tmp, "work");
  const workTopic = join(tmp, "work|topic");
  initRepo(work);
  initRepo(workTopic);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    sendDelayMs: 20,
    threads: {
      thr_src: live("thr_src", { projectId: "proj_p1" }),
      thr_p1: live("thr_p1"),
      thr_p2: live("thr_p2"),
    },
    projects: [project("proj_p1", work), project("proj_p2", workTopic)],
  });
  insertDelegation(host, {
    projectId: "proj_p1",
    coordinator: "thr_p1",
    taskKey: "PLUG-P1",
  });
  insertDelegation(host, {
    projectId: "proj_p2",
    coordinator: "thr_p2",
    taskKey: "PLUG-P2",
  });

  const [r1, r2] = await Promise.all([
    runNotice(host, "thr_src", work, "topic|ready"),
    runNotice(host, "thr_src", workTopic, "ready"),
  ]);
  assert.equal(r1.out.delivered, true);
  assert.notEqual(r1.out.duplicate, true);
  assert.deepEqual(r1.out.targets, ["thr_p1"]);
  assert.equal(r2.out.delivered, true);
  assert.notEqual(r2.out.duplicate, true);
  assert.deepEqual(r2.out.targets, ["thr_p2"]);
  assert.deepEqual([...sent].sort(), ["thr_p1", "thr_p2"]);

  // Та же защита для `checkoutNoticeSeen`: последовательные вызовы другого
  // источника с теми же парами путь/ветка не должны считаться дублями.
  const { host: host2 } = await hostWith({
    threads: {
      thr_s2: live("thr_s2", { projectId: "proj_p1" }),
      thr_p1: live("thr_p1"),
      thr_p2: live("thr_p2"),
    },
    projects: [project("proj_p1", work), project("proj_p2", workTopic)],
  });
  insertDelegation(host2, {
    projectId: "proj_p1",
    coordinator: "thr_p1",
    taskKey: "PLUG-P1",
  });
  insertDelegation(host2, {
    projectId: "proj_p2",
    coordinator: "thr_p2",
    taskKey: "PLUG-P2",
  });
  const s1 = await runNotice(host2, "thr_s2", work, "topic|ready");
  const s2 = await runNotice(host2, "thr_s2", workTopic, "ready");
  assert.equal(s1.out.delivered, true);
  assert.notEqual(s1.out.duplicate, true);
  assert.deepEqual(s1.out.targets, ["thr_p1"]);
  assert.equal(s2.out.delivered, true);
  assert.notEqual(s2.out.duplicate, true);
  assert.deepEqual(s2.out.targets, ["thr_p2"]);
});

// ── PLUG-457 (аудит выкладки #656): подтверждённое рабочее дерево, названное
// `.git`, не склеивается с родительским репозиторием; ошибка `realpath` самой
// копии блокирует маршрутизацию координаторов из обоих путей доставки ──────

test("PLUG-457: репозиторий внутри <parent>/.git не будит координатора родителя", async () => {
  const tmp = makeTempDir("orch-cn-");
  const parent = join(tmp, "parent");
  initRepo(parent);
  // Второй самостоятельный репозиторий: его рабочий каталог называется
  // `.git` и содержит собственный `.git` с отдельным коммитом.
  const nestedGit = join(parent, ".git");
  initRepo(nestedGit);

  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_g3: live("thr_g3", { projectId: "proj_g1", parentThreadId: "thr_g2" }),
      thr_g2: live("thr_g2"),
      thr_g1: live("thr_g1"),
    },
    projects: [project("proj_g1", parent)],
  });
  insertDelegation(host, {
    taskKey: "PLUG-G1",
    projectId: "proj_g1",
    coordinator: "thr_g1",
    updatedAt: 200,
  });

  const { out } = await runNotice(host, "thr_g3", nestedGit);
  assert.ok(
    !sent.includes("thr_g1"),
    `координатор родительского репозитория не должен: ${sent.join(",")}`,
  );
  assert.deepEqual(out.targets, ["thr_g2"]);
  assert.equal(out.delivered, true);
  assert.deepEqual(sent, ["thr_g2"]);

  // Свой проект вложенного репозитория адресует именно своего координатора.
  const sent2: string[] = [];
  const { host: host2 } = await hostWith({
    sent: sent2,
    threads: {
      thr_g3: live("thr_g3", { projectId: "proj_g2", parentThreadId: "thr_g2" }),
      thr_g2: live("thr_g2"),
      thr_g1: live("thr_g1"),
      thr_gc: live("thr_gc"),
    },
    projects: [project("proj_g1", parent), project("proj_g2", nestedGit)],
  });
  insertDelegation(host2, {
    taskKey: "PLUG-G1",
    projectId: "proj_g1",
    coordinator: "thr_g1",
    updatedAt: 200,
  });
  insertDelegation(host2, {
    taskKey: "PLUG-G2",
    projectId: "proj_g2",
    coordinator: "thr_gc",
    updatedAt: 300,
  });
  const second = await runNotice(host2, "thr_g3", nestedGit);
  assert.ok(
    !sent2.includes("thr_g1"),
    `координатор родителя не должен: ${sent2.join(",")}`,
  );
  assert.ok(sent2.includes("thr_gc"), `координатор вложенного проекта должен: ${sent2.join(",")}`);
  assert.equal(second.out.delivered, true);
  assert.ok(second.out.targets?.includes("thr_gc"));
});

test("PLUG-457: EIO на realpath связанной копии при подтверждённом корне Git блокирует координаторов", async () => {
  const tmp = makeTempDir("orch-cn-");
  const main = join(tmp, "main");
  const wt = join(tmp, "wt");
  initRepo(main);
  addWorktree(main, wt, "feat");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_io3: live("thr_io3", { projectId: "proj_io", parentThreadId: "thr_io2" }),
      thr_io2: live("thr_io2"),
      thr_io1: live("thr_io1"),
    },
    projects: [project("proj_io", main)],
  });
  insertDelegation(host, {
    taskKey: "PLUG-IO1",
    projectId: "proj_io",
    coordinator: "thr_io1",
    updatedAt: 200,
  });
  insertDelegation(host, {
    taskKey: "PLUG-IO3",
    projectId: "proj_io",
    coordinator: "thr_io1",
    threadId: "thr_io3",
    updatedAt: 300,
  });

  const mutable = fsp as unknown as {
    realpath: (path: string, ...rest: unknown[]) => Promise<string>;
  };
  const original = mutable.realpath;
  mutable.realpath = async (path, ...rest) => {
    if (path === wt) {
      const error = new Error("EIO: i/o error") as NodeJS.ErrnoException;
      error.code = "EIO";
      throw error;
    }
    return original(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    const { out } = await runNotice(host, "thr_io3", wt, "feat");
    assert.ok(
      !sent.includes("thr_io1"),
      `координатор не должен получать ни одним путём доставки: ${sent.join(",")}`,
    );
    assert.equal(out.delivered, true);
    assert.deepEqual(out.targets, ["thr_io2"]);
    assert.deepEqual(sent, ["thr_io2"]);
  } finally {
    mutable.realpath = original;
    syncBuiltinESMExports();
  }
});

// ── PLUG-457 (правка аудита выкладки #659): обход `delegationRefs` не должен
// прерываться на первом совпадении — иначе недоступная делегация после неё
// скрывает ошибку канонизации и живой вызывающий теряет уведомление ──────────

test("PLUG-457: доступная совпадающая делегация перед недоступной не подавляет уведомление", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const wtMatch = join(tmp, "wt-match");
  addWorktree(repo, wtMatch, "feat");
  const blockedDir = join(tmp, "blocked");
  mkdirSync(blockedDir, { recursive: true });
  const blockedLink = join(blockedDir, "wt-blocked");
  symlinkSync(repo, blockedLink);
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_d1: live("thr_d1", { projectId: "proj_d1", parentThreadId: "thr_d2" }),
      thr_d2: live("thr_d2"),
    },
    projects: [project("proj_d1", repo)],
    environments: {
      env_d1: { id: "env_d1", path: wtMatch, hostId: "h1" },
      env_d2: { id: "env_d2", path: blockedLink, hostId: "h1" },
    },
  });
  setRole(host, "thr_d1");
  // `delegationRefs` идут `ORDER BY id DESC`: сначала совпадающая делегация
  // (`env_d1` → `wtMatch`), затем делегация с недоступным путём (`env_d2`).
  insertDelegation(host, {
    taskKey: "PLUG-D2",
    projectId: "proj_d1",
    coordinator: "thr_d1",
    threadId: null,
    envId: "env_d2",
    updatedAt: 100,
  });
  insertDelegation(host, {
    taskKey: "PLUG-D1",
    projectId: "proj_d1",
    coordinator: "thr_d1",
    threadId: null,
    envId: "env_d1",
    updatedAt: 200,
  });
  try {
    await fsp.chmod(blockedDir, 0o000);
    // Первая (совпавшая) делегация не должна прервать обход: недоступная
    // вторая блокирует подавление, и живой обычный родитель получает строку.
    const { out } = await runNotice(host, "thr_d1", wtMatch, "feat");
    assert.notEqual(
      out.suppressed,
      true,
      "недоступная делегация после совпавшей должна отключать подавление",
    );
    assert.equal(out.delivered, true);
    assert.deepEqual(out.targets, ["thr_d2"]);
    assert.deepEqual(sent, ["thr_d2"]);
  } finally {
    await fsp.chmod(blockedDir, 0o700);
  }
});

// ── PLUG-457 (правки аудита выкладки #671): подтверждённый путь среды из SDK
// важнее устаревшего пути карточки дочернего треда; исчезнувшая копия блокирует
// маршрутизацию координаторам из обоих путей доставки ──────────────────────────

test("PLUG-457: путь среды из SDK важнее устаревшего пути карточки дочернего треда", async () => {
  const tmp = makeTempDir("orch-cn-");
  const main = join(tmp, "main");
  initRepo(main);
  const oldCopy = join(tmp, "old");
  const newCopy = join(tmp, "new");
  mkdirSync(newCopy, { recursive: true });
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_v1: live("thr_v1", { projectId: "proj_m1", parentThreadId: "thr_v2" }),
      thr_v2: live("thr_v2"),
      thr_v3: live("thr_v3", {
        environmentId: "env_mv",
        environmentHostId: "h1",
        environmentPath: oldCopy,
      }),
    },
    projects: [project("proj_m1", main)],
    environments: {
      env_mv: { id: "env_mv", path: newCopy, hostId: "h1" },
    },
  });
  setRole(host, "thr_v1");
  insertDelegation(host, {
    taskKey: "PLUG-MV",
    projectId: "proj_m1",
    coordinator: "thr_v1",
    threadId: "thr_v3",
    envId: "env_mv",
    updatedAt: 200,
  });

  // Устаревший путь из карточки дочернего треда — НЕ кандидат подавления:
  // подтверждённый путь `env_mv` живёт на том же хосте, поэтому уведомление
  // не подавляется и живой обычный родитель `thr_v2` его получает.
  const stale = await runNotice(host, "thr_v1", oldCopy);
  assert.notEqual(stale.out.suppressed, true);
  assert.equal(stale.out.delivered, true);
  assert.deepEqual(stale.out.targets, ["thr_v2"]);

  // Актуальный путь среды из SDK по-прежнему подавляет переключение
  // собственной копии делегации координатора.
  const fresh = await runNotice(host, "thr_v1", newCopy);
  assert.equal(fresh.out.suppressed, true);
  assert.equal(fresh.out.delivered, false);
});

// ── PLUG-457 (правки аудита выкладки #672): удалённая после Git-зонда
// зарегистрированная копия не должна читаться из кэша сохранённых путей;
// перенос дочернего треда на другую среду не подмешивает прежнюю локальную ─────

test("PLUG-457: перенос дочернего треда на другую среду не подмешивает прежнюю локальную", async () => {
  const tmp = makeTempDir("orch-cn-");
  const main = join(tmp, "main");
  const oldLocalCopy = join(tmp, "old-local");
  const remoteCopy = join(tmp, "remote");
  initRepo(main);
  addWorktree(main, oldLocalCopy, "feat");
  mkdirSync(remoteCopy, { recursive: true });
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_m1: live("thr_m1", { projectId: "proj_m1", parentThreadId: "thr_m2" }),
      thr_m2: live("thr_m2"),
      // Тред переехал на другую среду (`env_n2`) на другом хосте (`h2`).
      thr_m3: live("thr_m3", {
        environmentId: "env_n2",
        environmentHostId: "h2",
      }),
    },
    environments: {
      // Прежняя локальная среда `result_env_id` живёт на хосте проверки.
      env_o1: { id: "env_o1", path: oldLocalCopy, hostId: "h1" },
      // Новая среда дочернего треда — на другом хосте.
      env_n2: { id: "env_n2", path: remoteCopy, hostId: "h2" },
    },
    projects: [project("proj_m1", realpathSync(main))],
  });
  setRole(host, "thr_m1");
  insertDelegation(host, {
    taskKey: "PLUG-M1",
    projectId: "proj_m1",
    coordinator: "thr_m1",
    threadId: "thr_m3",
    envId: "env_o1",
    updatedAt: 200,
  });

  // Актуальный `childEnvId = env_n2` авторитетен: путь прежней локальной среды
  // `env_o1` не кандидат подавления, уведомление уходит живому обычному
  // вызывающему `thr_m2`.
  const { out } = await runNotice(host, "thr_m1", oldLocalCopy, "feat");
  assert.notEqual(out.suppressed, true);
  assert.equal(out.delivered, true);
  assert.ok(out.targets?.includes("thr_m2"), `targets: ${out.targets?.join(",")}`);
  assert.deepEqual(sent, ["thr_m2"]);
});

// ── PLUG-457 (правки аудита выкладки #673): переключение симлинка копии во
// время Git-зонда и `hostId = null` у среды удалённого дочернего треда ────────

test("PLUG-457: hostId = null у среды удалённого дочернего треда не подавляет локальный checkout", async () => {
  const tmp = makeTempDir("orch-cn-");
  const main = join(tmp, "main");
  const wt = join(tmp, "wt");
  initRepo(main);
  addWorktree(main, wt, "feat");
  const sent: string[] = [];
  const { host } = await hostWith({
    sent,
    threads: {
      thr_r1: live("thr_r1", {
        projectId: "proj_r1",
        parentThreadId: "thr_r2",
      }),
      thr_r2: live("thr_r2"),
      // Дочерний тред делегации переехал на удалённый хост h2, но его среда
      // не сообщает `hostId` (совпадает по пути с локальной копией).
      thr_r3: live("thr_r3", {
        environmentId: "env_r1",
        environmentHostId: "h2",
      }),
    },
    environments: {
      env_r1: { id: "env_r1", path: wt, hostId: null },
    },
    projects: [project("proj_r1", realpathSync(main))],
  });
  setRole(host, "thr_r1");
  insertDelegation(host, {
    taskKey: "PLUG-R1",
    projectId: "proj_r1",
    coordinator: "thr_r1",
    threadId: "thr_r3",
    envId: "env_r1",
    updatedAt: 200,
  });

  // `hostId = null` среды не означает локальность: подтверждённый хост
  // дочернего треда h2 не включает путь копии локального хоста h1, поэтому
  // уведомление не подавляется и уходит живому обычному вызывающему.
  const { out } = await runNotice(host, "thr_r1", wt, "feat");
  assert.notEqual(out.suppressed, true);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_r2"]);
  assert.deepEqual(sent, ["thr_r2"]);
});

// ── PLUG-457 (заход 51, блокер #1): симлинк переключился между `realpath` и
// первым снимком идентичности — подтверждённый корень описывает уже другую
// копию, координаторы не маршрутизируются ───────────────────────────────────

// ── PLUG-457 (заход 51, блокер #2): симлинк переключился во время первой
// отправки серии — следующий координатор уведомление не получает, обычный
// живой вызывающий получает ─────────────────────────────────────────────────

// ── PLUG-457 (заход 55): однократная проверка живости координатора, который
// одновременно и `caller`, и `ownerThread`; устаревший `result_env_id` после
// переезда дочернего треда не запрашивается ──────────────────────────────────

test("PLUG-457: координатор-вызывающий и ownerThread получает один threads.get", async () => {
  const tmp = makeTempDir("orch-cn-");
  const repo = join(tmp, "d1");
  initRepo(repo);
  const sent: string[] = [];
  const { host, counts } = await hostWith({
    sent,
    threads: {
      // Источник `thr_d2`: его родитель и координатор делегации — `thr_d1`.
      thr_d2: live("thr_d2", { projectId: "proj_d1", parentThreadId: "thr_d1" }),
      thr_d1: live("thr_d1", { projectId: "proj_d1" }),
    },
    projects: [project("proj_d1", realpathSync(repo))],
  });
  // `thr_d1` — единственный активный координатор проекта, поэтому он же
  // подходит на роль `ownerThread`.
  insertDelegation(host, {
    taskKey: "PLUG-D1",
    projectId: "proj_d1",
    coordinator: "thr_d1",
    status: "running",
    threadId: "thr_d2",
    updatedAt: 300,
  });

  const { out } = await runNotice(host, "thr_d2", repo, "feat");
  assert.deepEqual(out.targets, ["thr_d1"]);
  assert.equal(out.delivered, true);
  assert.deepEqual(sent, ["thr_d1"]);
  // Оба пути (`callers` и `ownerThread`) делят один снимок живости.
  assert.equal(counts.threadsGet.get("thr_d1"), 1);
});

test("PLUG-457: переезд дочернего треда не запрашивает устаревший result_env_id", async () => {
  const tmp = makeTempDir("orch-cn-");
  const main = join(tmp, "main");
  const oldLocalCopy = join(tmp, "old-local");
  const remoteCopy = join(tmp, "remote");
  initRepo(main);
  addWorktree(main, oldLocalCopy, "feat");
  mkdirSync(remoteCopy, { recursive: true });
  const sent: string[] = [];
  const { host, counts } = await hostWith({
    sent,
    threads: {
      thr_e1: live("thr_e1", { projectId: "proj_e1", parentThreadId: "thr_e4" }),
      thr_e4: live("thr_e4"),
      // Дочерний тред делегации переехал на среду `env_e2` хоста `h2`.
      thr_e3: live("thr_e3", {
        environmentId: "env_e2",
        environmentHostId: "h2",
      }),
    },
    environments: {
      // Устаревшая локальная среда из `result_env_id` — хоста проверки.
      env_e1: { id: "env_e1", path: oldLocalCopy, hostId: "h1" },
      // Актуальная среда дочернего треда — на другом хосте.
      env_e2: { id: "env_e2", path: remoteCopy, hostId: "h2" },
    },
    projects: [project("proj_e1", realpathSync(main))],
  });
  setRole(host, "thr_e1");
  insertDelegation(host, {
    taskKey: "PLUG-E1",
    projectId: "proj_e1",
    coordinator: "thr_e1",
    threadId: "thr_e3",
    envId: "env_e1",
    updatedAt: 200,
  });

  // Актуальный `childEnvId = env_e2` авторитетен: путь прежней локальной среды
  // не подавляет переключение, уведомление уходит живому вызывающему.
  const { out } = await runNotice(host, "thr_e1", oldLocalCopy, "feat");
  assert.notEqual(out.suppressed, true);
  assert.equal(out.delivered, true);
  assert.deepEqual(out.targets, ["thr_e4"]);
  assert.deepEqual(sent, ["thr_e4"]);
  assert.equal(counts.environmentsGet.get("env_e2"), 1);
  // Устаревшая среда в делегации не запрашивалась вообще.
  assert.equal(counts.environmentsGet.get("env_e1") ?? 0, 0);
});

test("§35.8/§35.9 ownCopyHint: orchestrator without a separate copy gets delegate/merge/release hint (no worktree create) in both coordinatorWorktrees modes", async () => {
  for (const mode of ["off", "on"] as const) {
    const tmp = makeTempDir(`orch-cn-495-${mode}-`);
    const repo = join(tmp, "repo");
    initRepo(repo);
    const { host } = await hostWith({
      settings: { coordinatorWorktrees: mode },
      threads: {
        thr_src: live("thr_src", {
          projectId: "proj_a",
          environmentId: "env_src",
          environmentPath: repo,
          environmentHostId: "h1",
        }),
        thr_coord: live("thr_coord", { projectId: "proj_a" }),
      },
      environments: {
        env_src: { id: "env_src", path: repo, hostId: "h1" },
      },
      projects: [project("proj_a", repo)],
    });
    setRole(host, "thr_src");
    insertDelegation(host, { projectId: "proj_a", coordinator: "thr_coord" });

    const { out } = await runNotice(host, "thr_src", repo);
    assert.equal(out.delivered, true);
    assert.equal(
      out.ownCopyHint,
      "не переключай ветки в общей копии проекта; проверки, вливание и выкладку веди через delegate / merge / release",
    );
    assert.doesNotMatch(out.ownCopyHint ?? "", /worktree create/);
  }
});

test("§35.8 ownCopyHint: executor without a separate copy is not offered worktree create; caller text is factual", async () => {
  const tmp = makeTempDir("orch-cn-442-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const sentInputs: Array<{ threadId: string; input?: Array<{ type: string; text?: string }> }> = [];
  const { host } = await hostWith({
    sentInputs,
    threads: {
      thr_src: live("thr_src", {
        parentThreadId: "thr_parent",
        projectId: "proj_a",
        environmentId: "env_src",
        environmentPath: repo,
        environmentHostId: "h1",
      }),
      thr_parent: live("thr_parent", { projectId: "proj_a" }),
    },
    environments: {
      env_src: { id: "env_src", path: repo, hostId: "h1" },
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_src", 100, "executor");

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.equal(
    out.ownCopyHint,
    "не переключай общую копию проекта; для работы в отдельной копии запроси новую раздачу с worktree у координатора",
  );
  assert.doesNotMatch(out.ownCopyHint ?? "", /worktree create/);
  const parentText = sentInputs.find((input) => input.threadId === "thr_parent")?.input?.[0]?.text ?? "";
  assert.match(parentText, /\(у thr_src нет отдельной копии\)/);
  assert.doesNotMatch(parentText, /worktree create|работай в своей копии|не переключай/i);
});

test("§35.8 ownCopyHint: delegation result environment is the source's separate copy", async () => {
  const tmp = makeTempDir("orch-cn-442-");
  const repo = join(tmp, "repo");
  const own = join(tmp, "own");
  initRepo(repo);
  mkdirSync(own, { recursive: true });
  const sentInputs: Array<{ threadId: string; input?: Array<{ type: string; text?: string }> }> = [];
  const { host } = await hostWith({
    sentInputs,
    threads: {
      thr_src: live("thr_src", {
        parentThreadId: "thr_parent",
        projectId: "proj_a",
        environmentId: "env_src",
        environmentPath: repo,
        environmentHostId: "h1",
      }),
      thr_parent: live("thr_parent", { projectId: "proj_a" }),
    },
    environments: {
      env_src: { id: "env_src", path: repo, hostId: "h1" },
      env_own: { id: "env_own", path: own, hostId: "h1" },
    },
    projects: [project("proj_a", repo)],
  });
  setRole(host, "thr_src", 100, "executor");
  insertDelegation(host, {
    projectId: "proj_a",
    coordinator: "thr_coord",
    threadId: "thr_src",
    envId: "env_own",
  });

  const { out } = await runNotice(host, "thr_src", repo);
  assert.equal(out.delivered, true);
  assert.equal(out.ownCopyHint, `работай в своей копии: ${own}`);
  const parentText = sentInputs.find((input) => input.threadId === "thr_parent")?.input?.[0]?.text ?? "";
  assert.match(parentText, new RegExp(`\\(собственная копия thr_src: ${own.replaceAll("/", "\\/")}\\)`));
  assert.doesNotMatch(parentText, /worktree create|работай в своей копии|не переключай/i);
});

test("§35.8 ownerThread rejects non-orchestrator roles and conflicting projectId", async () => {
  for (const mode of ["wrong-role", "wrong-project"] as const) {
    const tmp = makeTempDir("orch-cn-442-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const sent: string[] = [];
    const { host } = await hostWith({
      sent,
      threads: {
        thr_src: live("thr_src", { projectId: "proj_a" }),
        thr_coord: live("thr_coord", {
          projectId: mode === "wrong-project" ? "proj_b" : "proj_a",
        }),
      },
      projects: [project("proj_a", repo)],
    });
    insertDelegation(host, { projectId: "proj_a", coordinator: "thr_coord" });
    if (mode === "wrong-role") setRole(host, "thr_coord", 100, "executor");

    const { out } = await runNotice(host, "thr_src", repo);
    assert.equal(out.delivered, false, mode);
    assert.deepEqual(out.targets, [], mode);
    assert.deepEqual(sent, [], mode);
  }
});

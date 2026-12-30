/**
 * PLUG-602 R8, R30 (docs/specs/acceptance/PLUG-602.md): уборка копий после
 * итога переживает настоящую перезагрузку плагина через
 * `harness.lifecycle.reload` — посреди прохода и в паузе перед повтором.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCliResult } from "../src/bb-cli.js";
import { installHooks } from "../src/hooks.js";
import { SELF_RELOAD_RUN_KEY } from "../src/release.js";
import { RELEASE_CLEANUP_PREFIX } from "../src/store.js";
import { makeTempDir } from "./helpers/temp.js";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: () => string): Promise<void> {
  const end = Date.now() + 25_000;
  while (!cond()) {
    assert.ok(Date.now() < end, `не дождались: ${what()}`);
    await sleep(50);
  }
}
const COORD = "thr_demo_coord";
const PLUGIN = "plugins/bb-plugin-orchestrator";

async function world(n: number, postPublish: (seed: string, root: string) => unknown) {
  const root = realpathSync(makeTempDir("cleanup-reload-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const seed = join(root, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["remote", "add", "origin", origin]);
  mkdirSync(join(repo, PLUGIN), { recursive: true });
  writeFileSync(join(repo, PLUGIN, "a.ts"), "export const v = 0;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
  git(repo, ["push", "-q", "-u", "origin", "main"]);
  git(root, ["clone", "-q", origin, seed]);
  writeFileSync(join(repo, PLUGIN, "a.ts"), "export const v = 1;\n");
  git(repo, ["commit", "-q", "-am", "feat: v1"]);
  git(repo, ["push", "-q", "origin", "main"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);

  // Хуки и глобальный git-config — свои: плагин ставит их при старте.
  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    ORCHESTRATOR_HOOKS_DIR: process.env.ORCHESTRATOR_HOOKS_DIR,
  };
  const hooksDir = join(root, "git-hooks");
  writeFileSync(join(root, "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
  process.env.ORCHESTRATOR_HOOKS_DIR = hooksDir;
  await installHooks({ hooksDir });

  const envs = Array.from({ length: n }, (_, i) => {
    const e = {
      id: `env_th${i + 1}`,
      path: join(root, "envs", `c${i + 1}`),
      branchName: `bb/plug-801-c${i + 1}`,
      projectId: "proj_main",
    };
    git(repo, ["worktree", "add", "-q", e.path, "-b", e.branchName]);
    return e;
  });
  const threads = envs.map((e, i) => ({
    id: `thr_demo_${i + 1}`,
    environmentId: e.id,
    archivedAt: null as number | null,
    status: "idle",
    queuedWork: "none",
    visibility: "hidden",
    hasPendingInteraction: false,
    createdAt: 1,
  }));

  const sent: string[] = [];
  const automations: string[][] = [];
  const cleaned: string[] = [];
  const hooks: { cleanup?: (envId: string) => Promise<void> | void } = {};
  const ok = (stdout = "{}"): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const bbCli = {
    run: async (args: string[]): Promise<BbCliResult> => {
      const [a, b, id] = args;
      const env = envs.find((e) => e.id === id);
      const thread = threads.find((x) => x.id === id);
      if (a === "environment" && b === "show" && env) return ok(JSON.stringify(env));
      if (a === "environment" && b === "cleanup") {
        await hooks.cleanup?.(id!);
        rmSync(env!.path, { recursive: true, force: true });
        cleaned.push(id!);
        return ok();
      }
      if (a === "thread" && b === "archive" && thread) thread.archivedAt = Date.now();
      if (a === "thread" && b === "unarchive" && thread) thread.archivedAt = null;
      if (a === "automation" && b === "create") automations.push(args);
      if (a === "plugin" && b === "list") {
        return ok(JSON.stringify([{ id: "orchestrator", rootDir: join(seed, PLUGIN) }]));
      }
      if (b === "list") return ok("[]");
      return ok();
    },
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("cleanup-reload-host-"),
    settings: {
      language: "ru",
      policy: JSON.stringify({
        version: 1,
        levels: { medium: { chain: ["r"] } },
        routes: { r: { preset: "p", provider: "codex" } },
      }),
      release: JSON.stringify({
        commitIdentity: "Test <test@example.com>",
        defaults: {
          target: { action: "push", branch: "main" },
          checks: [],
          leaks: { public: false },
        },
        projects: { proj_main: { postPublish: postPublish(seed, root) } },
      }),
      kb: JSON.stringify({ enabled: false, requireCleanOnRelease: false }),
    },
    sdk: {
      threads: {
        send: async (a: { threadId: string; input: { text?: string }[] }) => {
          if (a.threadId === COORD) sent.push(a.input[0]?.text ?? "");
          return {};
        },
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId, status: "idle", projectId: "proj_main",
        }),
        list: async (a: { offset?: number }) =>
          a.offset ? [] : threads.map((x) => ({ ...x })),
      },
    } as never,
  });

  const uncaught: unknown[] = [];
  const onU = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onU);
  process.on("unhandledRejection", onU);

  let offset = 0;
  const now = () => Date.now() + offset;
  let active = harness;
  let plugin = await createPlugin(bb, { bbCli, now });
  harness.runService("orchestrator-watchdog");
  const store = () => plugin.store;
  const reload = async () => {
    const replacement = await active.lifecycle.reload(async (api) => {
      plugin = await createPlugin(api, { bbCli, now });
    });
    active = replacement.harness;
    active.runService("orchestrator-watchdog");
  };
  /** Заход берёт раздачи от новых к старым: первой пойдёт последняя копия. */
  const publish = () => {
    for (const [i, e] of envs.entries()) {
      const del = store().insert({
        taskKey: "PLUG-801", projectId: "proj_main", coordinatorThreadId: COORD,
        level: "medium", route: "r", preset: "p", provider: "codex",
      });
      store().setThreadInfo(del.id, threads[i]!.id);
      store().setRoundResult(del.id, {
        branch: e.branchName, sha: git(e.path, ["rev-parse", "HEAD"]),
        commits: 1, dirty: false, envId: e.id,
      });
      store().setStatus(del.id, "done");
    }
    const rel = store().insertRelease({
      taskKey: "PLUG-801", projectId: "proj_main", coordinatorThreadId: COORD,
      repoPath: envs.at(-1)!.path, branch: envs.at(-1)!.branchName,
      targetAction: "push", targetBranch: "main",
      settingsProjectId: "proj_main", repoRoot: repo,
      commonDir: join(repo, ".git"), hostId: "h1",
    });
    store().updateRelease(rel.id, { status: "published", headSha: sha, publishedSha: sha });
    return rel.id;
  };
  const mark = (id: number) => {
    const raw = store().metaGet(RELEASE_CLEANUP_PREFIX + id);
    return raw === undefined ? undefined : JSON.parse(raw);
  };
  const close = async () => {
    await active.lifecycle.dispose().catch(() => {});
    process.off("uncaughtException", onU);
    process.off("unhandledRejection", onU);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return {
    root, repo, envs, sent, automations, cleaned, hooks, uncaught,
    store, reload, publish, mark, close,
    cli: (argv: string[]) => active.runCli(argv, {}),
    advance: (ms: number) => { offset += ms; },
  };
}

const outcomes = (sent: string[]) => sent.filter((m) => /выложено PLUG-801/.test(m));

test("PLUG-602 R8: перезагрузка посреди уборки — новый экземпляр убирает остаток, итог не повторяется", async () => {
  const w = await world(4, (_seed, root) => ({
    commands: [{ name: "count", run: ["sh", "-c", `echo run >> ${join(root, "pp.log")}`] }],
  }));
  let release!: () => void;
  const stuck = new Promise<void>((r) => { release = r; });
  let calls = 0;
  try {
    // Третья копия зависает в старом экземпляре.
    w.hooks.cleanup = () => (++calls === 3 ? stuck : undefined);
    const id = w.publish();
    await until(() => calls === 3, () => `третья копия; ${JSON.stringify(w.sent)}`);
    assert.equal(outcomes(w.sent).length, 1, "итог пришёл до конца уборки");
    assert.deepEqual(w.cleaned, ["env_th4", "env_th3"]);
    assert.ok(!existsSync(w.envs[3]!.path), "копии выкладки уже нет");
    const status = await w.cli(["status", "PLUG-801"]);
    assert.match(status.stdout, /PLUG-801 выложена, идёт уборка копий 2 из 4/);
    const json = JSON.parse((await w.cli(["status", "--all", "--json"])).stdout);
    assert.deepEqual(json.cleanups, [
      { taskKey: "PLUG-801", releaseId: id, state: "running", done: 2, total: 4, retryAt: null },
    ]);
    assert.equal(w.mark(id).repoPath, w.repo);

    await w.reload();
    await until(() => w.mark(id) === undefined, () => `конец уборки; ${JSON.stringify(w.mark(id))}`);
    release();
    await sleep(300);
    assert.deepEqual([...new Set(w.cleaned)].sort(), w.envs.map((e) => e.id));
    assert.ok(w.envs.every((e) => !existsSync(e.path)));
    assert.equal(git(w.repo, ["for-each-ref", "refs/heads/bb/"]), "");
    assert.equal(outcomes(w.sent).length, 1);
    assert.equal(w.sent.length, 1, JSON.stringify(w.sent));
    assert.equal(readFileSync(join(w.root, "pp.log"), "utf8"), "run\n");
    assert.deepEqual(w.uncaught, []);
  } finally {
    release();
    await w.close();
  }
});

test("PLUG-602 R30: пауза повтора перезагрузку не держит, повтор делает новый экземпляр", async () => {
  const w = await world(2, (seed) => ({
    checkout: seed, branch: "main", reloadPlugins: true,
  }));
  let agent: ChildProcess | undefined;
  try {
    agent = spawn("sleep", ["120"], { cwd: w.envs[0]!.path, stdio: "ignore" });
    const id = w.publish();
    await until(() => w.mark(id)?.retried === true, () => `пауза; ${JSON.stringify(w.sent)}`);
    assert.deepEqual(w.cleaned, ["env_th2"]);
    const { retryAt, starts } = w.mark(id);
    assert.equal(starts, 0);
    await until(() => w.automations.length === 1, () => "автоматизация перезагрузки");
    const { runId } = JSON.parse(w.store().metaGet(SELF_RELOAD_RUN_KEY)!);
    const claim = await w.cli(["self-reload", "claim", runId]);
    assert.equal(claim.stdout.split("\n")[0], "claimed");

    await w.reload();
    await until(
      () => w.sent.some((m) => /перезагружено: orchestrator/.test(m)),
      () => `строка о перезагрузке; ${JSON.stringify(w.sent)}`,
    );
    assert.equal(w.mark(id).retryAt, retryAt, "перезагрузка срок не сдвинула");
    assert.equal(w.cleaned.length, 1, "до срока повтора нет");
    assert.match((await w.cli(["status", "--all"])).stdout, /повтор уборки копий через \d+ мин/);

    agent.kill("SIGKILL");
    w.advance(600_000);
    await until(() => w.mark(id) === undefined, () => `повтор; ${JSON.stringify(w.mark(id))}`);
    assert.deepEqual(w.cleaned, ["env_th2", "env_th1"]);
    assert.equal(outcomes(w.sent).length, 1, JSON.stringify(w.sent));
    assert.ok(!w.sent.some((m) => /после уборки осталось/.test(m)));
    assert.equal(w.automations.length, 1, "postPublish не повторился");
    assert.deepEqual(w.uncaught, []);
  } finally {
    agent?.kill("SIGKILL");
    await w.close();
  }
});

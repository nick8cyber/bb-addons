/**
 * §48.6 (r34.72, PLUG-595, ADR-0096): приёмочные и сценарные тесты
 * самоперезагрузки orchestrator на настоящем `harness.lifecycle.reload` из SDK
 * и настоящих процессах (пп. 1, 1а, 2, 7, 8, 9, 10, 11, 14 + заметки архитектора №2–3).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { createPlugin } from "../server.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  OrchestratorError,
  PLUGIN_RELOADING_CODE,
  isPluginDisposedError,
} from "../src/errors.js";
import {
  SELF_RELOAD_GATE_TTL_MS,
  createInstanceState,
  isLiveInstance,
  registerLiveInstance,
  unregisterLiveInstance,
} from "../src/instance-state.js";
import {
  MERGE_LOCK_NAME,
  acquireCopyLock,
  parseLock,
  type MergeGit,
} from "../src/merge.js";
import { createCmd } from "../src/cmd.js";
import { createCommandRunner } from "../src/commands.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import {
  SELF_RELOAD_PENDING_PREFIX,
  SELF_RELOAD_RUN_KEY,
  checkSelfReloadCeiling,
  handleSelfReloadClaim,
  handleSelfReloadDefer,
  handleSelfReloadFinish,
  pumpReleases,
  runRelease,
  selfReloadBlockers,
  selfReloadCeilingMinutes,
  selfReloadStatusLine,
  type ReleaseDeps,
} from "../src/release.js";
import { T_RU } from "../src/i18n/index.js";

const REAL_CMD = createCmd();

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
}

function makeRepoWithSeed(prefix: string): {
  root: string;
  remote: string;
  repo: string;
  seed: string;
} {
  const root = makeTempDir(prefix);
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const repo = join(root, "work");
  mkdirSync(remote, { recursive: true });
  gitSync(remote, ["init", "--bare", "-b", "main"]);
  gitSync(root, ["clone", "-q", remote, seed]);
  gitSync(seed, ["config", "user.name", "Test"]);
  gitSync(seed, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(seed, "plugins", "bb-plugin-orchestrator", "src"), {
    recursive: true,
  });
  writeFileSync(
    join(seed, "plugins", "bb-plugin-orchestrator", "src", "init.ts"),
    "export const v = 0;\n",
  );
  gitSync(seed, ["add", "."]);
  gitSync(seed, ["commit", "-q", "-m", "init"]);
  gitSync(seed, ["push", "-q", "origin", "main"]);
  gitSync(root, ["clone", "-q", remote, repo]);
  gitSync(repo, ["config", "user.name", "Test"]);
  gitSync(repo, ["config", "user.email", "test@example.com"]);
  return { root, remote, repo, seed };
}

function openMigratedDb(file = ":memory:"): {
  db: Database.Database;
  store: DelegationStore;
} {
  const db = new Database(file);
  for (const sql of MIGRATIONS) db.exec(sql);
  return { db, store: new DelegationStore(db) };
}

const BASE_POLICY = JSON.stringify({
  version: 1,
  limits: { maxActive: 6 },
  levels: {
    medium: { chain: ["r1"] },
    review: { chain: ["r1"] },
    "release-audit": { chain: ["r1"], autoFallback: true },
  },
  routes: {
    r1: { preset: "p1", provider: "codex", quotaGroup: "g1" },
  },
});

function makeSelfReloadDeps(
  repo: string,
  seed: string,
  store: DelegationStore,
  opts: {
    instanceState?: ReturnType<typeof createInstanceState>;
    now?: () => number;
    releaseConfigObj?: Record<string, unknown>;
    automationCreateFail?: boolean;
    taskCleanup?: ReleaseDeps["taskCleanup"];
    commandRunner?: ReleaseDeps["commandRunner"];
    prView?: () => string;
    cmd?: typeof REAL_CMD;
  } = {},
) {
  const hooksDir = makeTempDir("orch-hooks-lc-");
  const packetDir = makeTempDir("orch-pkt-lc-");
  const sent: Array<{ threadId: string; text: string }> = [];
  const comments: Array<{ taskKey: string; body: string }> = [];
  const automationCreates: string[][] = [];
  const warns: string[] = [];
  const inst = opts.instanceState ?? createInstanceState();
  const releaseCfg = opts.releaseConfigObj ?? {
    commitIdentity: "Test <test@example.com>",
    defaults: {
      target: { action: "push", branch: "main" },
      checks: [],
      leaks: { public: false },
    },
    projects: {
      proj_main: {
        target: { action: "push", branch: "main" },
        postPublish: {
          checkout: seed,
          branch: "main",
          reloadPlugins: true,
        },
      },
    },
  };
  const bbCli = {
    run: async (args: string[]) => {
      if (args[0] === "automation" && args[1] === "create") {
        automationCreates.push([...args]);
        if (opts.automationCreateFail) {
          return { exitCode: 1, stdout: "", stderr: "automation boom" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      if (args[0] === "plugin" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "orchestrator",
              rootDir: join(seed, "plugins", "bb-plugin-orchestrator"),
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "provider" && args[1] === "list") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      if (args[0] === "project" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "proj_main",
              name: "Main",
              sources: [{ type: "local_path", hostId: "h1", path: realpathSync(repo), isDefault: true }],
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "comment") {
        const bodyIdx = args.indexOf("--body");
        comments.push({
          taskKey: args[2] ?? "",
          body: bodyIdx >= 0 ? (args[bodyIdx + 1] ?? "") : "",
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "tasks" && args[1] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task: { key: args[2], title: "Task", status: "in_review" },
            comments: [
              {
                id: "c1",
                kind: "agent",
                threadId: "thr_rev",
                body: '{"verdict":"OK","blockers":0}',
                createdAt: new Date(Date.now() + 1000).toISOString(),
              },
            ],
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  const baseCmd = opts.cmd ?? REAL_CMD;
  const cmd = {
    run: async (file: string, args: string[], o?: any) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "view" && opts.prView) {
        return { exitCode: 0, stdout: opts.prView(), stderr: "" };
      }
      return baseCmd.run(file, args, o);
    },
  };
  const deps: ReleaseDeps = {
    store,
    bbCli,
    cmd,
    localHostId: () => "h1",
    instanceId: inst.instanceId,
    instanceState: inst,
    now: opts.now ?? Date.now,
    commandRunner: opts.commandRunner,
    taskCleanup: opts.taskCleanup,
    threads: {
      get: async ({ threadId }) => ({
        id: threadId,
        status: "idle",
        environmentPath: repo,
        environmentBranchName: gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
        projectId: "proj_main",
      }),
      send: async ({ threadId, input }) => {
        const text = (input[0] as { text?: string })?.text ?? "";
        sent.push({ threadId, text });
      },
      output: async () => ({ output: '{"verdict":"APPROVE","findings":[]}' }),
      events: { list: async () => [] },
    },
    stepsDeps: {
      store,
      bbCli,
      policy: () => parsePolicy(BASE_POLICY).policy!,
      threads: {
        spawn: async () => ({ id: "thr_audit" }),
        stop: async () => {},
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
        send: async () => {},
      },
      log: { warn: (m: string) => warns.push(m) },
    } as never,
    loadPolicy: async () => parsePolicy(BASE_POLICY),
    loadReleaseConfig: () => parseReleaseConfig(JSON.stringify(releaseCfg)),
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => "orchestrator",
    } as never,
    hooksDir: () => hooksDir,
    packetDir: () => packetDir,
    enqueue: (fn) => fn(),
    log: { warn: (m) => warns.push(m), info: () => {}, error: (m) => warns.push(m) },
    t: T_RU,
  };
  return { deps, sent, comments, automationCreates, warns, hooksDir };
}

function seedOrchestratorCommitAndPublishedRelease(
  repo: string,
  store: DelegationStore,
  taskKey: string,
  coordinatorThreadId: string,
  branchName: string,
): { sha: string; releaseId: number } {
  gitSync(repo, ["checkout", "-q", "main"]);
  gitSync(repo, ["pull", "-q", "origin", "main"]);
  gitSync(repo, ["checkout", "-q", "-B", branchName]);
  writeFileSync(
    join(repo, "plugins", "bb-plugin-orchestrator", "src", `${taskKey}.ts`),
    `export const k = "${taskKey}";\n`,
  );
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", `feat: ${taskKey}`]);
  gitSync(repo, ["push", "-q", "origin", `${branchName}:refs/heads/main`]);
  const sha = gitSync(repo, ["rev-parse", "HEAD"]);
  const rel = store.insertRelease({
    taskKey,
    projectId: "proj_main",
    coordinatorThreadId,
    repoPath: repo,
    branch: branchName,
    targetAction: "push",
    targetBranch: "main",
    settingsProjectId: "proj_main",
    repoRoot: realpathSync(repo),
  });
  store.updateRelease(rel.id, { status: "published", headSha: sha, publishedSha: sha });
  return { sha, releaseId: rel.id };
}

// ────────────────────────────────────────────────────────────────────────
// Тест 1 + Тест 14: Приёмка исходного инцидента дословно (SDK reload) + SQL-числа
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.1 & п.14: исходный инцидент дословно (перезагрузка отложена до конца выкладки Б, затем выполнена сама) + SQL §48.7 п.3", async () => {
  const { root, repo, seed } = makeRepoWithSeed("orch-inc-1-");
  const dbFile = join(root, "orch.db");
  const { db, store } = openMigratedDb(dbFile);
  let at = Date.now();
  const instA = createInstanceState(`orch-${process.pid}-A`, at - 10_000);
  registerLiveInstance(instA.instanceId);

  const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
    instanceState: instA,
    now: () => at,
  });

  try {
    // Выкладка А (сам плагин) опубликована; выкладка Б (другой координатор) в auditing со своей running проверкой
    const { releaseId: relAId } = seedOrchestratorCommitAndPublishedRelease(
      repo,
      store,
      "PLUG-A",
      "thr_coord_A",
      "feat-a",
    );
    const relB = store.insertRelease({
      taskKey: "PLUG-B",
      projectId: "proj_other",
      coordinatorThreadId: "thr_coord_B",
      repoPath: join(root, "other-repo"),
      branch: "feat-b",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: join(root, "other-repo"),
    });
    const checkRun = store.enqueueCommandRun(
      {
        source: "check",
        runKey: `${relB.id}:check:1`,
        groupKey: `check:${relB.id}`,
        name: "npm test",
        argv: ["true"],
        cwd: repo,
      },
      at,
    );
    store.claimCommandRun(checkRun.id, at);

    // Такт 1: А доходит до postPublish → ставит selfreload_pending
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 0, "автоматизация ещё не создана");

    // Такт 2: насос видит проверку Б → автоматизации нет, перезагрузка отложена, А получает объявление с rel.selfReloadDeferred
    at += 5_000;
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 0, "при идущих проверках Б автоматизация не создаётся");
    const deferredMsg = sent.find((m) => m.threadId === "thr_coord_A" && /перезагрузится сам/.test(m.text));
    assert.ok(deferredMsg, `А должна получить объявление ожидания: ${JSON.stringify(sent)}`);
    assert.match(deferredMsg!.text, /PLUG-B/);
    assert.equal(store.commandRunByKey(`${relB.id}:check:1`)!.status, "running", "проверка Б не прервана");

    // status показывает ожидание (§48.3 п.10)
    const statusLine = selfReloadStatusLine(deps);
    assert.ok(statusLine && /ждёт перезагрузки/.test(statusLine) && /PLUG-B/.test(statusLine));

    // Б завершает проверку, проходит аудит и доходит до своего итога
    at += 120_000;
    store.finishCommandRun(checkRun.id, "ok", 0, "ok", at);
    store.updateRelease(relB.id, { status: "published", publishedSha: "b".repeat(40) });
    store.setReleaseNotice(relB.id, "published", "выложено PLUG-B: bbbbbbb в main; задача done");
    await pumpReleases(deps);
    assert.ok(sent.some((m) => m.threadId === "thr_coord_B" && /выложено PLUG-B/.test(m.text)));

    // На следующем такте создаётся ровно одна автоматизация
    at += 5_000;
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 1, "создана ровно одна автоматизация");
    const run = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
    assert.ok(typeof run.runId === "string" && run.runId.length >= 16);

    // Сценарий берёт claim → получает claimed + координаторов
    const claim = handleSelfReloadClaim(deps, run.runId);
    assert.equal(claim.status, "claimed");
    assert.deepEqual(claim.coordinators, ["thr_coord_A"]);

    // Перезагрузка: уходит instA, поднимается instNew
    at += 10_000;
    unregisterLiveInstance(instA.instanceId);
    const instNew = createInstanceState(`orch-${process.pid}-New`, at);
    registerLiveInstance(instNew.instanceId);
    try {
      const { deps: depsNew, sent: sentNew } = makeSelfReloadDeps(repo, seed, store, {
        instanceState: instNew,
        now: () => at,
      });
      // finish на новом экземпляре отвечает done
      assert.equal(handleSelfReloadFinish(depsNew, run.runId, 0).status, "done");
      // Такт нового экземпляра разбирает метку и шлёт rel.selfReloadLate + rel.selfReloadOk
      await pumpReleases(depsNew);
      const late = sentNew.find((m) => m.threadId === "thr_coord_A");
      assert.ok(late, "А получила итоговую строку после отложенной перезагрузки");
      assert.match(late!.text, /PLUG-A: отложенная перезагрузка orchestrator; перезагружено: orchestrator/);
      assert.equal(store.metaGet(SELF_RELOAD_PENDING_PREFIX + relAId), undefined);
      assert.equal(store.metaGet(SELF_RELOAD_RUN_KEY), undefined);

      // §48.6 п.14: имитируем также 1 прерванную принудительной выгрузкой выкладку и прогоняем точные SQL из §48.7 п.3 на read-only БД
      const relInt = store.insertRelease({
        taskKey: "PLUG-INT",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_C",
        repoPath: repo,
        branch: "feat-int",
        targetAction: "push",
        targetBranch: "main",
        repoRoot: join(root, "int-repo"),
        now: at,
      });
      store.updateRelease(relInt.id, {
        status: "failed",
        error: "выкладка остановлена до аудита: прервана перезапуском плагина",
      });

      const roDb = new Database(dbFile, { readonly: true });
      try {
        const since = at - 600_000;
        const reloadStats = roDb
          .prepare(
            `SELECT json_extract(payload, '$.outcome') AS outcome,
                    COUNT(DISTINCT json_extract(payload, '$.instance')) AS reloads,
                    COUNT(*) AS releases,
                    MAX(json_extract(payload, '$.waitedMs')) / 60000.0 AS max_wait_min
               FROM events
              WHERE kind = 'plugin.self_reload' AND created_at >= ?
                AND json_extract(payload, '$.deferred') = 1
              GROUP BY outcome`,
          )
          .all(since) as Array<{ outcome: string; reloads: number; releases: number; max_wait_min: number }>;
        assert.equal(reloadStats.length, 1);
        assert.equal(reloadStats[0]!.outcome, "reloaded");
        assert.equal(reloadStats[0]!.reloads, 1);
        assert.ok(reloadStats[0]!.max_wait_min > 0);

        const interrupted = roDb
          .prepare(
            `SELECT COUNT(*) AS interrupted
               FROM releases
              WHERE created_at >= ? AND error LIKE '%прервана перезапуском плагина%'`,
          )
          .get(since) as { interrupted: number };
        assert.equal(interrupted.interrupted, 1);
      } finally {
        roDb.close();
      }
    } finally {
      unregisterLiveInstance(instNew.instanceId);
    }
  } finally {
    unregisterLiveInstance(instA.instanceId);
    db.close();
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 1а: Чужое завершение выкладки (все 6 подпунктов а–е)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.1а: чужое завершение выкладки — (а) долгая уборка merged-upstream, (б) 26.12 PR merging + потолок, (в) 2 команды postPublish, (г) падающее завершение, (д) закрытые ворота, (е) две выкладки плагина", async () => {
  // (а) Б — merged-upstream с долгой уборкой; А заказала перезагрузку → отложена с «завершение выкладки PLUG-B»
  {
    const { root, repo, seed } = makeRepoWithSeed("orch-1a-a-");
    const { db, store } = openMigratedDb();
    let at = Date.now();
    const inst = createInstanceState(`orch-${process.pid}-1aa`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    let releaseCleanup!: () => void;
    let cleanupEntered!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    const enteredPromise = new Promise<void>((r) => {
      cleanupEntered = r;
    });
    let cleanupCalls = 0;

    const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
      taskCleanup: async ({ taskKey }) => {
        if (taskKey === "PLUG-B") {
          cleanupCalls += 1;
          cleanupEntered();
          await cleanupGate;
          return { envsRemoved: 1, branchesRemoved: 1, threadsArchived: 0, rescued: 0, kept: [] };
        }
        return { envsRemoved: 0, branchesRemoved: 0, threadsArchived: 0, rescued: 0, kept: [] };
      },
    });

    try {
      // Сначала вставляем Б (merged-upstream), затем А (сам плагин):
      // А доходит до selfreload_pending, Б начинает долгую уборку.
      const delB = store.insert({
        taskKey: "PLUG-B",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_B",
        level: "medium",
        route: "r1",
        preset: "p1",
        provider: "codex",
      });
      store.setThreadInfo(delB.id, "thr_b");
      const headMain = gitSync(repo, ["rev-parse", "HEAD"]);
      store.setRoundResult(delB.id, { branch: "feat-b", sha: headMain, commits: 1, dirty: false });
      store.setStatus(delB.id, "done");
      store.markMergedUpstream(delB.id, headMain, "origin/main", headMain);
      const relB = store.insertRelease({
        taskKey: "PLUG-B",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_B",
        repoPath: repo,
        branch: "origin/main",
        targetAction: "push",
        targetBranch: "main",
        settingsProjectId: "proj_other",
        repoRoot: join(root, "other-b"),
      });
      store.updateRelease(relB.id, { status: "published", publishedSha: headMain });

      seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-A", "thr_coord_A", "feat-a");

      // Такт начинает завершение Б и застревает на уборке; А в этом же такте доходит до selfreload_pending?
      // Нет, Б идёт раньше по id, поэтому Б висит на cleanup, а на втором параллельном такте А завершается и ставит selfreload_pending!
      const pumpB = pumpReleases(deps);
      await enteredPromise;

      // Пока уборка Б идёт: selfReloadBlockers видит «завершение выкладки PLUG-B»
      const blockers = selfReloadBlockers(deps);
      assert.equal(blockers.blocked, true);
      assert.ok(blockers.labels.includes("завершение выкладки PLUG-B"), `got: ${blockers.formatted}`);

      // Параллельный такт насоса: НЕ начинает завершение Б второй раз, А ставит selfreload_pending;
      // следующий такт видит Б в finishingReleases и доставляет объявление ожидания А.
      await pumpReleases(deps);
      await pumpReleases(deps);
      assert.equal(cleanupCalls, 1, "завершение Б не начато второй раз");
      assert.equal(automationCreates.length, 0);
      assert.ok(
        sent.some(
          (m) =>
            m.threadId === "thr_coord_A" &&
            /завершение выкладки PLUG-B/.test(m.text),
        ),
        `ожидалось объявление с «завершение выкладки PLUG-B»: ${JSON.stringify(sent)}`,
      );

      // Уборка Б завершается → Б получает итог с очисткой, затем А создаёт автоматизацию
      releaseCleanup();
      await pumpB;
      assert.ok(
        sent.some((m) => m.threadId === "thr_coord_B" && /очистка задачи: убрано копий 1/.test(m.text)),
      );
      await pumpReleases(deps);
      assert.equal(automationCreates.length, 1);
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // (б) Случай 26.12 дословно: автоматизация уже создана, насос начал уборку влитого PR → claim=busy → defer → потолок
  {
    const { root, repo, seed } = makeRepoWithSeed("orch-1a-b-");
    const { db, store } = openMigratedDb();
    let at = 1_000_000;
    const inst = createInstanceState(`orch-${process.pid}-1ab`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    let releaseCleanup!: () => void;
    let cleanupEntered!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    const enteredPromise = new Promise<void>((r) => {
      cleanupEntered = r;
    });

    const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
      taskCleanup: async ({ taskKey }) => {
        if (taskKey === "PLUG-PR") {
          cleanupEntered();
          await cleanupGate;
        }
        return { envsRemoved: 1, branchesRemoved: 1, threadsArchived: 0, rescued: 0, kept: [] };
      },
    });
    try {
      seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-A", "thr_coord_A", "feat-a");
      await pumpReleases(deps); // ставит метку
      await pumpReleases(deps); // создаёт заход + автоматизацию
      assert.equal(automationCreates.length, 1);
      const run = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);

      // Влитый PR задачи PLUG-PR входит в merging
      const relPr = store.insertRelease({
        taskKey: "PLUG-PR",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_PR",
        repoPath: repo,
        branch: "feat-pr",
        targetAction: "pr",
        targetBranch: "main",
        settingsProjectId: "proj_other",
        repoRoot: join(root, "pr-repo"),
      });
      store.updateRelease(relPr.id, {
        status: "published",
        prUrl: "https://github.com/org/repo/pull/1",
        publishedSha: "a".repeat(40),
      });
      store.initPrTracking(relPr.id);
      store.transitionPrState(relPr.id, ["open"], "merging");
      store.setPrMergeSha(relPr.id, "1234567890abcdef");

      const pumpPr = pumpReleases(deps);
      await enteredPromise;

      // claim отвечает busy, defer возвращает заход в ожидание без потери попытки
      assert.equal(handleSelfReloadClaim(deps, run.runId).status, "busy");
      assert.equal(handleSelfReloadDefer(deps, run.runId).status, "deferred");
      const deferredRun = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
      assert.equal(deferredRun.attempts, 0);
      assert.equal(deferredRun.runId, null);

      // Пока такт стоит на уборке, выходит потолок (45 мин) → checkSelfReloadCeiling шлёт предупреждение!
      at += 46 * 60_000;
      await checkSelfReloadCeiling(deps);
      assert.ok(
        sent.some(
          (m) =>
            m.threadId === "thr_coord_A" &&
            /orchestrator не перезагружен уже/.test(m.text) &&
            /завершение выкладки PLUG-PR/.test(m.text),
        ),
        `ожидалось предупреждение о потолке: ${JSON.stringify(sent)}`,
      );

      // Уборка закончилась → Б получила «PR влит», затем перезагрузка создала новый заход
      releaseCleanup();
      await pumpPr;
      assert.ok(sent.some((m) => m.threadId === "thr_coord_PR" && /PR влит PLUG-PR/.test(m.text)));
      await pumpReleases(deps);
      assert.equal(automationCreates.length, 2);
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // (в) 2 команды postPublish без checkout: 1-я закончилась, 2-я queued; затем обе закончились, такта не было → оба раза claim=busy
  {
    const { root, repo, seed } = makeRepoWithSeed("orch-1a-v-");
    const { db, store } = openMigratedDb();
    let at = Date.now();
    const inst = createInstanceState(`orch-${process.pid}-1av`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    const spawned: Array<{ resolve: (r: any) => void }> = [];
    const runner = createCommandRunner({
      store,
      maxConcurrent: () => 4,
      spawn: () => {
        let resolve!: (r: any) => void;
        const done = new Promise<any>((r) => {
          resolve = r;
        });
        spawned.push({ resolve });
        return { pid: 1000 + spawned.length, pgid: 1000 + spawned.length, done, killGroup: () => {} };
      },
    });
    const { deps } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
      commandRunner: runner,
      releaseConfigObj: {
        commitIdentity: "Test <test@example.com>",
        defaults: { target: { action: "push", branch: "main" }, checks: [], leaks: { public: false } },
        projects: {
          proj_main: {
            target: { action: "push", branch: "main" },
            postPublish: {
              commands: [
                { name: "c1", run: ["true"] },
                { name: "c2", run: ["true"] },
              ],
            },
          },
        },
      },
    });
    try {
      const relB = store.insertRelease({
        taskKey: "PLUG-B",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord_B",
        repoPath: repo,
        branch: "feat-b",
        targetAction: "push",
        targetBranch: "main",
        settingsProjectId: "proj_main",
        repoRoot: join(root, "b-repo"),
      });
      store.updateRelease(relB.id, { status: "published", publishedSha: gitSync(repo, ["rev-parse", "HEAD"]) });
      // Заход самоперезагрузки для А уже создан (вместе со своей меткой, чтобы шаг 2 его не удалил)
      store.metaSet(
        SELF_RELOAD_PENDING_PREFIX + 9991,
        JSON.stringify({
          rootDir: seed,
          expectedSha: gitSync(repo, ["rev-parse", "HEAD"]),
          instanceId: inst.instanceId,
          createdAt: at,
          targetKind: "published",
          line: "выложено PLUG-A",
          announced: false,
          deferred: false,
          warnedAt: null,
        }),
      );
      store.metaSet(
        SELF_RELOAD_RUN_KEY,
        JSON.stringify({
          runId: "run-v",
          instanceId: inst.instanceId,
          startedAt: at,
          claimedAt: null,
          attempts: 0,
          nextAt: 0,
          failKind: null,
          lastError: null,
        }),
      );

      // Такт запускает c1 → pp.done = false, отметка finishingReleases остаётся с working=false
      await pumpReleases(deps);
      assert.equal(spawned.length, 1);
      // c1 завершилась → такт ставит c2 (queued→running), но даже в паузе между c1 и тактом отметка держит claim=busy!
      spawned[0]!.resolve({ code: 0, signal: null, output: "" });
      await new Promise((r) => setImmediate(r));
      assert.equal(store.runningCommandRuns().length, 0, "в журнале пусто перед тактом");
      assert.equal(handleSelfReloadClaim(deps, "run-v").status, "busy", "между командами claim отвечает busy");

      await pumpReleases(deps); // запускает c2
      assert.equal(spawned.length, 2);
      spawned[1]!.resolve({ code: 0, signal: null, output: "" });
      await new Promise((r) => setImmediate(r));
      assert.equal(store.runningCommandRuns().length, 0, "обе команды закончились, такта ещё не было");
      assert.equal(handleSelfReloadClaim(deps, "run-v").status, "busy", "после обеих команд до такта claim всё ещё busy");

      await pumpReleases(deps); // собирает итог и снимает отметку
      assert.equal(handleSelfReloadClaim(deps, "run-v").status, "claimed");
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // (г) Падающее завершение → после падения отметки нет, claim отвечает claimed
  {
    const { root, repo, seed } = makeRepoWithSeed("orch-1a-g-");
    const { db, store } = openMigratedDb();
    let at = Date.now();
    const inst = createInstanceState(`orch-${process.pid}-1ag`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    const { deps } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
      taskCleanup: async () => {
        throw new Error("cleanup boom");
      },
    });
    try {
      const relB = store.insertRelease({
        taskKey: "PLUG-FAIL",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_B",
        repoPath: repo,
        branch: "feat-fail",
        targetAction: "push",
        targetBranch: "main",
        settingsProjectId: "proj_other",
        repoRoot: join(root, "fail-repo"),
      });
      store.updateRelease(relB.id, { status: "published", publishedSha: gitSync(repo, ["rev-parse", "HEAD"]) });
      // Подмешиваем throw в deliverReleaseNotice через сломанный setReleaseNotice (или throw из postPublish)
      const origSet = store.setReleaseNotice.bind(store);
      store.setReleaseNotice = () => {
        throw new Error("simulated finish crash");
      };
      store.metaSet(
        SELF_RELOAD_PENDING_PREFIX + 9992,
        JSON.stringify({
          rootDir: seed,
          expectedSha: gitSync(repo, ["rev-parse", "HEAD"]),
          instanceId: inst.instanceId,
          createdAt: at,
          targetKind: "published",
          line: "выложено PLUG-A",
          announced: false,
          deferred: false,
          warnedAt: null,
        }),
      );
      store.metaSet(
        SELF_RELOAD_RUN_KEY,
        JSON.stringify({
          runId: "run-g",
          instanceId: inst.instanceId,
          startedAt: at,
          claimedAt: null,
          attempts: 0,
          nextAt: 0,
          failKind: null,
          lastError: null,
        }),
      );
      await pumpReleases(deps);
      store.setReleaseNotice = origSet;
      assert.equal(inst.finishingReleases.size, 0, "отметка снята после падения завершения");
      assert.equal(handleSelfReloadClaim(deps, "run-g").status, "claimed");
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // (д) Закрытые ворота → завершение published и переход PR в merging не начинаются; ворота открылись → такт довёл
  {
    const { root, repo, seed } = makeRepoWithSeed("orch-1a-d-");
    const { db, store } = openMigratedDb();
    let at = Date.now();
    const inst = createInstanceState(`orch-${process.pid}-1ad`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    const { deps, sent } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
      prView: () => JSON.stringify({ state: "MERGED", mergeCommit: { oid: "deadbeef1234" } }),
    });
    try {
      const relPub = store.insertRelease({
        taskKey: "PLUG-PUB",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_1",
        repoPath: repo,
        branch: "feat-1",
        targetAction: "push",
        targetBranch: "main",
        settingsProjectId: "proj_other",
        repoRoot: join(root, "pub-repo"),
      });
      store.updateRelease(relPub.id, { status: "published", publishedSha: gitSync(repo, ["rev-parse", "HEAD"]) });
      const relPr = store.insertRelease({
        taskKey: "PLUG-PR2",
        projectId: "proj_other",
        coordinatorThreadId: "thr_coord_2",
        repoPath: repo,
        branch: "feat-2",
        targetAction: "pr",
        targetBranch: "main",
        settingsProjectId: "proj_other",
        repoRoot: join(root, "pr2-repo"),
      });
      store.updateRelease(relPr.id, {
        status: "published",
        prUrl: "https://github.com/org/repo/pull/2",
        publishedSha: "c".repeat(40),
      });
      store.initPrTracking(relPr.id);
      store.setReleaseNotice(relPr.id, "published", "PR открыт");
      store.confirmReleaseNotify(relPr.id, "PR открыт");

      inst.closeReloadGate(at, SELF_RELOAD_GATE_TTL_MS);
      at += 6 * 60_000 - SELF_RELOAD_GATE_TTL_MS + 10_000; // still within gate if we re-close
      inst.closeReloadGate(at, SELF_RELOAD_GATE_TTL_MS);
      await pumpReleases(deps);
      assert.equal(store.getRelease(relPub.id)!.notice_text, null, "при закрытых воротах published не завершалась");
      assert.equal(store.getRelease(relPr.id)!.pr_state, "open", "при закрытых воротах PR не перешёл в merging");

      inst.openReloadGate();
      await pumpReleases(deps);
      assert.equal(store.getRelease(relPr.id)!.pr_state, "merged", "после открытия ворот PR довёлся");
      assert.equal(sent.filter((m) => m.threadId === "thr_coord_1").length, 1);
      assert.equal(sent.filter((m) => m.threadId === "thr_coord_2").length, 1);
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // (е) Две выкладки плагина подряд → не держат друг друга, одна перезагрузка закрывает обе
  {
    const { repo, seed } = makeRepoWithSeed("orch-1a-e-");
    const { db, store } = openMigratedDb();
    let at = Date.now();
    const inst1 = createInstanceState(`orch-${process.pid}-1ae-1`, at - 10_000);
    registerLiveInstance(inst1.instanceId);
    const { deps, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst1,
      now: () => at,
    });
    try {
      // Выкладка 1 обновляет seed до E1; пока держится короткий замок, автоматизация ещё не создаётся;
      // затем выкладка 2 обновляет seed до E2 → обе метки в ожидании, одна автоматизация закрывает обе!
      const tmpLock = join(makeTempDir("orch-1ae-lk-"), "hold.lock");
      const hold = await acquireCopyLock(
        async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        repo,
        tmpLock,
        { owner: `bootstrap:${inst1.instanceId}:hold`, label: "bootstrap", instanceState: inst1, now: () => at },
      );
      seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-E1", "thr_e1", "feat-e1");
      await pumpReleases(deps); // E1 → selfreload_pending (seed на E1)
      seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-E2", "thr_e2", "feat-e2");
      await pumpReleases(deps); // E2 → selfreload_pending (seed на E2)
      hold();
      await pumpReleases(deps); // одна автоматизация на обе
      assert.equal(automationCreates.length, 1);

      at += 5_000;
      const inst2 = createInstanceState(`orch-${process.pid}-1ae-2`, at);
      registerLiveInstance(inst2.instanceId);
      try {
        const { deps: deps2, sent: sent2 } = makeSelfReloadDeps(repo, seed, store, {
          instanceState: inst2,
          now: () => at,
        });
        await pumpReleases(deps2);
        assert.equal(sent2.filter((m) => m.threadId === "thr_e1").length, 1);
        assert.equal(sent2.filter((m) => m.threadId === "thr_e2").length, 1);
        assert.match(sent2[0]!.text, /перезагружено: orchestrator/);
        assert.match(sent2[1]!.text, /перезагружено: orchestrator/);
      } finally {
        unregisterLiveInstance(inst2.instanceId);
      }
    } finally {
      unregisterLiveInstance(inst1.instanceId);
      db.close();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 2: Приёмка принудительной перезагрузки через SDK `harness.lifecycle.reload` (3 прогона)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.2: принудительная перезагрузка через SDK reload — (а) check (исполнитель + координатор reserved), (б) publishing, (в) postPublish", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  const onRejection = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);

  try {
    // Прогон 2(а): принудительная перезагрузка во время идущей проверки (копия исполнителя И копия координатора с reserved)
    const { root, repo } = makeRepoWithSeed("orch-force-2a-");
    gitSync(repo, ["checkout", "-q", "-b", "feat-2a"]);
    writeFileSync(join(repo, "f.txt"), "x\n");
    gitSync(repo, ["add", "f.txt"]);
    gitSync(repo, ["commit", "-q", "-m", "feat 2a"]);
    const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
    const lockPath = join(gitDir, MERGE_LOCK_NAME);

    const { bb, harness } = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: makeTempDir("orch-host-2a-"),
      settings: { language: "ru" },
    });
    let activeHarness = harness;
    try {
    let inst1Ret!: Awaited<ReturnType<typeof createPlugin>>;
    const factory = async (api: any) => {
      inst1Ret = await createPlugin(api, {
        bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
      });
    };
    await factory(bb);
    harness.runService("orchestrator-watchdog");
    await new Promise((r) => setTimeout(r, 40));

    // Симулируем идущую проверку и захваченный замок копии исполнителя в первом экземпляре
    const rel = inst1Ret.store.insertRelease({
      taskKey: "PLUG-2A",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: repo,
      branch: "feat-2a",
      targetAction: "push",
      targetBranch: "main",
      worktreePath: repo,
      repoRoot: repo,
    });
    const cr = inst1Ret.store.enqueueCommandRun(
      {
        source: "check",
        runKey: `${rel.id}:check:1`,
        groupKey: `check:${rel.id}`,
        name: "sleep",
        argv: ["/bin/sh", "-c", "sleep 30"],
        cwd: repo,
      },
      Date.now(),
    );
    inst1Ret.store.claimCommandRun(cr.id, Date.now());
    const oldInstId = inst1Ret.instanceId;
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date().toISOString()}\n\n\nrelease-exec:${oldInstId}:abc\n`,
    );

    // Настоящая перезагрузка через SDK harness.lifecycle.reload!
    let inst2Ret!: Awaited<ReturnType<typeof createPlugin>>;
    const replacement = await harness.lifecycle.reload(async (api) => {
      inst2Ret = await createPlugin(api, {
        bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
      });
    });
    activeHarness = replacement.harness;
    assert.equal(isLiveInstance(oldInstId), false, "старый экземпляр убран из реестра при выгрузке");
    assert.equal(isLiveInstance(inst2Ret.instanceId), true, "новый экземпляр в реестре");

    replacement.harness.runService("orchestrator-watchdog");
    // Даём короткому восстановлению в start() отработать
    await new Promise((r) => setTimeout(r, 100));

    const updatedRel = inst2Ret.store.getRelease(rel.id)!;
    assert.equal(updatedRel.status, "failed");
    assert.match(updatedRel.error ?? "", /прервана перезапуском плагина/);

    // Следующий захват той же копии новым экземпляром проходит БЕЗ ручного rm!
    const mgit: MergeGit = (a) => REAL_CMD.run("git", ["-C", repo, ...a]);
    const releaseNew = await acquireCopyLock(mgit, repo, lockPath, {
      owner: `release-exec:${inst2Ret.instanceId}:next`,
      instanceState: inst2Ret.instanceState,
      store: inst2Ret.store,
    });
    assert.equal(
      parseLock(readFileSync(lockPath, "utf8"))?.owner,
      `release-exec:${inst2Ret.instanceId}:next`,
    );
    releaseNew();
    assert.equal(existsSync(lockPath), false);

    // Прогон 2(а) для копии координатора (`reserved`): копия возвращается на исходную ветку и HEAD
    const coordCopy = join(root, "coord-copy");
    gitSync(root, ["clone", "-q", join(root, "remote.git"), coordCopy]);
    gitSync(coordCopy, ["config", "user.name", "Test"]);
    gitSync(coordCopy, ["config", "user.email", "test@example.com"]);
    const origMainSha = gitSync(coordCopy, ["rev-parse", "HEAD"]);
    gitSync(coordCopy, ["checkout", "-q", "-b", "feat-coord"]);
    const coordGitDir = gitSync(coordCopy, ["rev-parse", "--absolute-git-dir"]);
    const coordLock = join(coordGitDir, MERGE_LOCK_NAME);
    const deadCoordOwner = `release:${oldInstId}:coord99`;
    writeFileSync(
      coordLock,
      `${process.pid}\n${new Date().toISOString()}\nmain\n${origMainSha}\n${deadCoordOwner}\nreserved\n`,
    );
    const relCoord = inst2Ret.store.insertRelease({
      taskKey: "PLUG-2A-COORD",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: coordCopy,
      branch: "feat-coord",
      targetAction: "push",
      targetBranch: "main",
      worktreePath: coordCopy,
      repoRoot: coordCopy,
      copyRestore: {
        branch: "main",
        head: origMainSha,
        lockPath: coordLock,
        owner: deadCoordOwner,
      },
    });
    inst2Ret.store.updateRelease(relCoord.id, {
      status: "failed",
      error: "прервана перезапуском плагина",
    });

    const { deps: coordDeps } = makeSelfReloadDeps(coordCopy, coordCopy, inst2Ret.store, {
      instanceState: inst2Ret.instanceState,
    });
    await pumpReleases(coordDeps);
    assert.equal(existsSync(coordLock), false, "reserved-замок снят насосом нового экземпляра");
    assert.equal(gitSync(coordCopy, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(gitSync(coordCopy, ["rev-parse", "HEAD"]), origMainSha);
    assert.equal(inst2Ret.store.getRelease(relCoord.id)!.restore_owner, null);

    // Прогоны 2(б) publishing и 2(в) postPublish: после перезагрузки доводит насос нового экземпляра, одна строка
    const relPub = inst2Ret.store.insertRelease({
      taskKey: "PLUG-2B",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord_2b",
      repoPath: repo,
      branch: "feat-2a",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: repo,
    });
    inst2Ret.store.updateRelease(relPub.id, {
      status: "publishing",
      headSha: gitSync(repo, ["rev-parse", "HEAD"]),
    });

    const relPp = inst2Ret.store.insertRelease({
      taskKey: "PLUG-2C",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord_2c",
      repoPath: repo,
      branch: "feat-2a",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: join(root, "pp-repo"),
    });
    inst2Ret.store.updateRelease(relPp.id, {
      status: "published",
      headSha: gitSync(repo, ["rev-parse", "HEAD"]),
      publishedSha: gitSync(repo, ["rev-parse", "HEAD"]),
    });
    const ppCmd = inst2Ret.store.enqueueCommandRun(
      {
        source: "postPublish",
        runKey: `pp:${relPp.id}:build`,
        groupKey: `pp:${relPp.id}`,
        name: "build",
        argv: ["true"],
        cwd: repo,
      },
      Date.now(),
    );
    inst2Ret.store.claimCommandRun(ppCmd.id, Date.now());

    let inst3Ret!: Awaited<ReturnType<typeof createPlugin>>;
    const rep3 = await replacement.harness.lifecycle.reload(async (api) => {
      inst3Ret = await createPlugin(api, {
        bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
      });
    });
    activeHarness = rep3.harness;
    rep3.harness.runService("orchestrator-watchdog");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      inst3Ret.store.commandRunByKey(`pp:${relPp.id}:build`)?.status,
      "interrupted",
      "команда postPublish после перезагрузки — interrupted",
    );
    // publishing осталась в publishing для доведения насосом нового экземпляра
    assert.equal(inst3Ret.store.getRelease(relPub.id)!.status, "publishing");

    assert.equal(uncaught.length, 0, `unexpected uncaught: ${uncaught.map(String).join("; ")}`);
    } finally {
      await activeHarness.lifecycle.dispose();
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onRejection);
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 7: Гонка (ворота, claim/defer/finish, merged-upstream, заметка архитектора №3)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.7 & Заметка архитектора №3: гонка ворот, stale lock при закрытых воротах, повторный claim, merged-upstream, отказ self-reload из треда агента", async () => {
  const { root, repo, seed } = makeRepoWithSeed("orch-race-7-");
  const { db, store } = openMigratedDb();
  let at = 2_000_000;
  const inst = createInstanceState(`orch-${process.pid}-7`, at - 10_000);
  registerLiveInstance(inst.instanceId);
  const { deps } = makeSelfReloadDeps(repo, seed, store, {
    instanceState: inst,
    now: () => at,
  });

  try {
    const git = (a: string[]) => REAL_CMD.run("git", ["-C", repo, ...a]);
    const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
    const lockPath = join(gitDir, MERGE_LOCK_NAME);

    store.metaSet(
      SELF_RELOAD_RUN_KEY,
      JSON.stringify({
        runId: "run-active",
        instanceId: inst.instanceId,
        startedAt: at,
        claimedAt: null,
        attempts: 0,
        nextAt: 0,
        failKind: null,
        lastError: null,
      }),
    );

    // 1. Замок взят до claim → busy
    const relLock = await acquireCopyLock(git, repo, lockPath, {
      owner: `release-exec:${inst.instanceId}:1`,
      label: "release PLUG-1",
      instanceState: inst,
      store,
      now: () => at,
    });
    assert.equal(handleSelfReloadClaim(deps, "run-active").status, "busy");
    relLock();

    // 2. claim раньше → ворота закрыты; захват замка (даже при протухшем файле замка!) получает plugin-reloading и НЕ трогает файл, ветку и HEAD
    assert.equal(handleSelfReloadClaim(deps, "run-active").status, "claimed");
    const staleLockContent = `${process.pid}\n${new Date(at - 5000).toISOString()}\nmain\n${gitSync(repo, ["rev-parse", "HEAD"])}\nmerge:dead-inst:x\n`;
    writeFileSync(lockPath, staleLockContent);
    const headBefore = gitSync(repo, ["rev-parse", "HEAD"]);
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${inst.instanceId}:2`,
        instanceState: inst,
        store,
        now: () => at,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === PLUGIN_RELOADING_CODE,
    );
    assert.equal(readFileSync(lockPath, "utf8"), staleLockContent, "протухший замок не тронут при закрытых воротах");
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), headBefore);

    // 3. Повторный claim без чужой работы → claimed, срок ворот продлён
    at += 120_000;
    assert.equal(handleSelfReloadClaim(deps, "run-active").status, "claimed");
    assert.equal(inst.isReloadGateClosed(at + 120_000), true, "срок ворот продлён на 3 мин от нового claim");

    // 4. Через 3 минуты без перезагрузки ворота открываются сами; если началась чужая выкладка, повторный claim → busy
    at += SELF_RELOAD_GATE_TTL_MS + 1000;
    assert.equal(inst.isReloadGateClosed(at), false, "ворота открылись через 3 минуты");
    const foreign = store.insertRelease({
      taskKey: "PLUG-F",
      projectId: "proj_other",
      coordinatorThreadId: "thr_f",
      repoPath: join(root, "f"),
      branch: "f",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: join(root, "f"),
    });
    assert.equal(handleSelfReloadClaim(deps, "run-active").status, "busy");
    assert.equal(inst.isReloadGateClosed(at), false, "после busy ворота открыты");
    store.updateRelease(foreign.id, { status: "failed", error: "done" });

    // 5. defer и finish с прежним runId → не меняют активный заход
    assert.equal(handleSelfReloadDefer(deps, "old-run-id").status, "stale");
    assert.equal(handleSelfReloadFinish(deps, "old-run-id", 1).status, "done");
    assert.equal(JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!).runId, "run-active");

    // 6. Неудавшийся acquire убирает heldCopyLocks → следующий claim = claimed
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(at).toISOString()}\n\n\nrelease-exec:${inst.instanceId}:busy\n`,
    );
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${inst.instanceId}:try`,
        instanceState: inst,
        store,
        now: () => at,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
    );
    assert.equal(inst.heldCopyLocks.size, 0, "запись heldCopyLocks убрана после неудачного захвата");
    assert.equal(handleSelfReloadClaim(deps, "run-active").status, "claimed");

    // 7. merged-upstream при закрытых воротах → plugin-reloading, строки releases нет
    const delUp = store.insert({
      taskKey: "PLUG-701",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "medium",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(delUp.id, "thr_up");
    store.setRoundResult(delUp.id, { branch: "main", sha: headBefore, commits: 1, dirty: false });
    store.setStatus(delUp.id, "done");
    store.markMergedUpstream(delUp.id, headBefore, "origin/main", headBefore);
    const revUp = store.insert({
      taskKey: "PLUG-701",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "review",
      route: "r1",
      preset: "p1",
      provider: "codex",
      continueFrom: headBefore,
    });
    store.setThreadInfo(revUp.id, "thr_rev");
    store.setStatus(revUp.id, "done");
    await assert.rejects(
      runRelease(
        {
          taskKey: "PLUG-701",
          caller: {
            threadId: "thr_coord",
            projectId: "proj_main",
            parentThreadId: null,
            title: "Coord",
            originPluginId: null,
          },
        },
        deps,
      ),
      (e: unknown) => e instanceof OrchestratorError && e.code === PLUGIN_RELOADING_CODE,
    );
    assert.equal(store.releasesByTask("PLUG-701").length, 0, "строки releases не создано при закрытых воротах");

    // 8. Заметка архитектора №3: self-reload claim|defer|finish отказывают при вызове из треда агента (ctx.threadId)
    const { bb, harness } = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: makeTempDir("orch-host-7-"),
    });
    await createPlugin(bb, {
      bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
    });
    for (const sub of ["claim", "defer", "finish"]) {
      const res = await harness.runCli(["self-reload", sub, "run-x", "0"], {
        threadId: "thr_agent_123",
      });
      assert.equal(res.exitCode, 1, `self-reload ${sub} must fail from agent thread`);
      assert.match(res.stderr, /permission-denied/);
    }
    // Без треда (как сценарий автоматизации, где BB_THREAD_ID не задан) — проходит!
    const savedThreadEnv = process.env.BB_THREAD_ID;
    delete process.env.BB_THREAD_ID;
    try {
      const okRes = await harness.runCli(["self-reload", "claim", "unknown-run"], {});
      assert.equal(okRes.exitCode, 0);
      assert.equal(okRes.stdout.trim(), "stale");
    } finally {
      if (savedThreadEnv !== undefined) process.env.BB_THREAD_ID = savedThreadEnv;
    }
    await harness.lifecycle.dispose();
  } finally {
    unregisterLiveInstance(inst.instanceId);
    db.close();
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 8: Потолок ожидания (подставные часы)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.8: потолок ожидания — C=10 → 45 мин, C=60 → 75 мин, одно предупреждение без обрыва Б", async () => {
  const { root, repo, seed } = makeRepoWithSeed("orch-ceil-8-");
  const { db, store } = openMigratedDb();
  let at = 10_000_000;
  const inst = createInstanceState(`orch-${process.pid}-8`, at - 10_000);
  registerLiveInstance(inst.instanceId);

  const cfg10 = {
    commitIdentity: "Test <test@example.com>",
    defaults: { target: { action: "push", branch: "main" }, timing: { checksMinutes: 10 }, leaks: { public: false } },
    projects: { proj_main: { postPublish: { checkout: seed, branch: "main", reloadPlugins: true } } },
  };
  const cfg60 = {
    ...cfg10,
    projects: {
      proj_main: {
        timing: { checksMinutes: 60 },
        postPublish: { checkout: seed, branch: "main", reloadPlugins: true },
      },
    },
  };

  assert.equal(
    selfReloadCeilingMinutes({ loadReleaseConfig: () => parseReleaseConfig(JSON.stringify(cfg10)) }),
    45,
  );
  assert.equal(
    selfReloadCeilingMinutes({ loadReleaseConfig: () => parseReleaseConfig(JSON.stringify(cfg60)) }),
    75,
  );

  const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
    instanceState: inst,
    now: () => at,
    releaseConfigObj: cfg60,
  });

  try {
    seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-A", "thr_coord_A", "feat-a");
    const relB = store.insertRelease({
      taskKey: "PLUG-B",
      projectId: "proj_other",
      coordinatorThreadId: "thr_coord_B",
      repoPath: join(root, "b"),
      branch: "b",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: join(root, "b"),
    });
    await pumpReleases(deps); // А ставит метку
    await pumpReleases(deps); // А объявляет ожидание

    // На 74-й минуте предупреждения ещё нет
    at += 74 * 60_000;
    await checkSelfReloadCeiling(deps);
    assert.equal(sent.filter((m) => /не перезагружен уже/.test(m.text)).length, 0);

    // На 75-й минуте — ровно одно предупреждение; повторный проход не дублирует; Б жива; автоматизации нет
    at += 60_000;
    await checkSelfReloadCeiling(deps);
    await checkSelfReloadCeiling(deps);
    assert.equal(sent.filter((m) => /не перезагружен уже 75 мин/.test(m.text)).length, 1);
    assert.equal(store.getRelease(relB.id)!.status, "auditing", "выкладка Б не прервана");
    assert.equal(automationCreates.length, 0);

    // Б закончилась → перезагрузка создаёт автоматизацию
    store.updateRelease(relB.id, { status: "rejected", error: "done" });
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 1);
  } finally {
    unregisterLiveInstance(inst.instanceId);
    db.close();
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 9 + Заметка архитектора №2: Кандидат не загрузился + 3 неудачи подряд + bornAt
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.9 & Заметка архитектора №2: отброшенный кандидат не трогает старый экземпляр, 3 неудачи подряд (с идущей доставкой и create-ошибками), bornAt для auditing", async () => {
  // Часть 1: Настоящая SDK reload с падающим кандидатом
  {
    const { bb, harness } = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: makeTempDir("orch-host-9-"),
      settings: { language: "ru" },
    });
    try {
    let oldInst!: Awaited<ReturnType<typeof createPlugin>>;
    await createPlugin(bb, {
      bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
    }).then((r) => {
      oldInst = r;
    });
    harness.runService("orchestrator-watchdog");
    await new Promise((r) => setTimeout(r, 40));

    // В старом экземпляре есть ждущая одобрения задача с interaction_id и активная проверка
    oldInst.store.insertTask({
      taskKey: "PLUG-WAIT",
      projectId: "proj_main",
      route: "feature",
      level: "medium",
      coordinatorThreadId: "thr_coord",
      confirmationMode: "manual",
    });
    oldInst.store.transitionTask({
      taskKey: "PLUG-WAIT",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "owner_gate",
      toStatus: "waiting_approval",
      actor: "orchestrator",
      reason: "test",
      updates: { interaction_id: "inter-keep-me" },
    });

    let candidateInstId = "";
    await assert.rejects(
      harness.lifecycle.reload(async (candidateApi) => {
        const created = await createPlugin(candidateApi, {
          bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
        });
        candidateInstId = created.instanceId;
        throw new Error("candidate boom");
      }),
      /candidate boom/,
    );
    // Экземпляра кандидата нет в реестре, старый экземпляр жив, interaction_id НЕ сброшен!
    assert.ok(candidateInstId);
    assert.equal(isLiveInstance(candidateInstId), false, "отброшенный кандидат убран из реестра");
    assert.equal(isLiveInstance(oldInst.instanceId), true, "старый экземпляр всё ещё в реестре");
    assert.equal(
      oldInst.store.getTask("PLUG-WAIT")?.interaction_id,
      "inter-keep-me",
      "отброшенный кандидат не сбросил interaction_id старого экземпляра",
    );
    } finally {
      await harness.lifecycle.dispose();
    }
  }

  // Часть 2: 3 неудачи подряд (finish rc=1), одна из двух меток имеет идущую доставку (notified_at < 0)
  {
    const { repo, seed } = makeRepoWithSeed("orch-fail-9-");
    const { db, store } = openMigratedDb();
    let at = 20_000_000;
    const inst = createInstanceState(`orch-${process.pid}-9`, at - 10_000);
    registerLiveInstance(inst.instanceId);
    const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
      instanceState: inst,
      now: () => at,
    });
    try {
      // Две последовательные выкладки плагина (seed обновляется на каждую), пока перезагрузка не ушла
      const { releaseId: id1 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-9A", "thr_9a", "f-9a");
      await pumpReleases(deps); // id1 → selfreload_pending
      await pumpReleases(deps); // попытка 1 (run1)
      assert.equal(automationCreates.length, 1);
      const { releaseId: id2 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-9B", "thr_9b", "f-9b");
      await pumpReleases(deps); // id2 → selfreload_pending (пока run1 ещё в полёте, 2-й автоматизации нет)
      assert.equal(automationCreates.length, 1);

      // Попытка 1 → finish rc=1 → объявление «попытка 1 из 3» (по одному на каждую из двух выкладок)
      const run1 = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
      assert.equal(handleSelfReloadFinish(deps, run1.runId, 1).status, "failed");
      await pumpReleases(deps); // доставить объявления
      assert.equal(sent.filter((m) => /попытка 1 из 3/.test(m.text)).length, 2);

      // Попытка 2 → finish rc=1 → ВТОРАЯ неудача молчит (уже объявлены)
      at += 61_000;
      await pumpReleases(deps);
      assert.equal(automationCreates.length, 2);
      const run2 = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
      assert.notEqual(run2.runId, run1.runId, "runId случайный, не повторяется");
      assert.equal(handleSelfReloadFinish(deps, run2.runId, 1).status, "failed");
      const sentBefore2 = sent.length;
      await pumpReleases(deps);
      assert.equal(sent.length, sentBefore2, "вторая неудача молчит для уже объявленных меток");

      // Попытка 3 → finish rc=1, причём у первой метки доставка сейчас в полёте (notified_at = -at)
      at += 61_000;
      await pumpReleases(deps);
      assert.equal(automationCreates.length, 3);
      const run3 = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
      assert.equal(handleSelfReloadFinish(deps, run3.runId, 1).status, "failed");

      // Имитируем свежий захват доставки у id1
      db.prepare("UPDATE releases SET notified_at = ? WHERE id = ?").run(-at, id1);
      await pumpReleases(deps);
      // id2 получил итог сразу, id1 ждёт окончания доставки, selfreload_run ещё на месте и 4-й автоматизации НЕТ!
      assert.equal(store.metaGet(SELF_RELOAD_PENDING_PREFIX + id2), undefined);
      assert.ok(store.metaGet(SELF_RELOAD_PENDING_PREFIX + id1), "id1 ждёт окончания доставки");
      assert.ok(store.metaGet(SELF_RELOAD_RUN_KEY), "заход остаётся до последней метки");
      assert.equal(automationCreates.length, 3, "четвёртой автоматизации нет");
      assert.equal(sent.filter((m) => m.threadId === "thr_9b" && /не поднялся/.test(m.text)).length, 1);

      // Доставка id1 завершилась → следующий такт доводит id1 и удаляет заход одной транзакцией
      db.prepare("UPDATE releases SET notified_at = ?, notice_text = NULL WHERE id = ?").run(at, id1);
      await pumpReleases(deps);
      assert.equal(store.metaGet(SELF_RELOAD_PENDING_PREFIX + id1), undefined);
      assert.equal(store.metaGet(SELF_RELOAD_RUN_KEY), undefined);
      assert.equal(automationCreates.length, 3, "четвёртой автоматизации по-прежнему нет");
      assert.equal(sent.filter((m) => m.threadId === "thr_9a" && /не поднялся/.test(m.text)).length, 1);
    } finally {
      unregisterLiveInstance(inst.instanceId);
      db.close();
    }
  }

  // Часть 3 (Заметка архитектора №2): осиротевшая auditing закрывается на start() только если created_at < bornAt
  {
    let clock = 50_000_000;
    const { bb, harness } = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: makeTempDir("orch-host-9b-"),
      settings: { language: "ru" },
    });
    try {
    const inst = await createPlugin(bb, {
      now: () => clock,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
    });
    // Создаём две auditing-строки без audit_delegation_id: одну ДО bornAt, одну ПОСЛЕ bornAt
    const oldRow = inst.store.insertRelease({
      taskKey: "PLUG-OLD-AUD",
      projectId: "proj_main",
      coordinatorThreadId: "thr_c",
      repoPath: "/tmp/r1",
      branch: "b1",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: "/tmp/r1",
      now: clock - 10_000,
    });
    const freshRow = inst.store.insertRelease({
      taskKey: "PLUG-NEW-AUD",
      projectId: "proj_main",
      coordinatorThreadId: "thr_c",
      repoPath: "/tmp/r2",
      branch: "b2",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: "/tmp/r2",
      now: clock + 5_000,
    });
    harness.runService("orchestrator-watchdog");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(inst.store.getRelease(oldRow.id)!.status, "failed", "строка до bornAt закрыта на start()");
    assert.match(inst.store.getRelease(oldRow.id)!.error ?? "", /прервана перезапуском плагина/);
    assert.equal(inst.store.getRelease(freshRow.id)!.status, "auditing", "строка после bornAt не тронута");
    } finally {
      await harness.lifecycle.dispose();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 10: Кто и когда перезагрузил (пп. а–ж)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.10: ручная перезагрузка, пачка из 3 меток, метка после bornAt, чужой run удаляется сразу, блокер hook/bootstrap", async () => {
  const { repo, seed } = makeRepoWithSeed("orch-who-10-");
  const { db, store } = openMigratedDb();
  let at = 30_000_000;
  const inst1 = createInstanceState(`orch-${process.pid}-10-1`, at - 10_000);
  registerLiveInstance(inst1.instanceId);
  const { deps: deps1, sent: sent1, automationCreates: autos1 } = makeSelfReloadDeps(
    repo,
    seed,
    store,
    { instanceState: inst1, now: () => at },
  );

  try {
    // (ж) Держит только хук → подпись называет хук, не пустая
    const hookRow = store.enqueueCommandRun(
      {
        source: "hook",
        runKey: "hook:notify:1",
        name: "notify-slack",
        argv: ["true"],
        cwd: "/tmp",
      },
      at,
    );
    store.claimCommandRun(hookRow.id, at);
    const hb = selfReloadBlockers(deps1);
    assert.equal(hb.blocked, true);
    assert.deepEqual(hb.labels, ["хук notify-slack"]);
    store.finishCommandRun(hookRow.id, "ok", 0, "", at);

    // (г) Пачка из 3 меток: объявленная (M1), необъявленная (M2), отцеплённый координатор (M3)
    store.setThreadRole("thr_m3", "none", "owner");

    // Сначала только M1 с активным блокером (bootstrap lock) → M1 объявляется
    const bsLock = join(makeTempDir("orch-bs-10-"), "bs.lock");
    const relBs = await acquireCopyLock(
      async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      repo,
      bsLock,
      { owner: `bootstrap:${inst1.instanceId}:1`, label: "bootstrap", instanceState: inst1, now: () => at },
    );
    const { releaseId: m1 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-M1", "thr_m1", "f-m1");
    await pumpReleases(deps1); // M1 → selfreload_pending + объявление с «bootstrap»
    await pumpReleases(deps1); // доставить объявление M1
    assert.ok(sent1.some((m) => m.threadId === "thr_m1" && /bootstrap/.test(m.text)));
    relBs();

    // Теперь M2 и M3 публикуются последовательно (пока M2/M3 обрабатываются — без блокера, поэтому ставим run или берём короткий блокер на M2?
    // Нет: держим другой блокер только на шаг постановки M2 без объявления? Лучше: ставим M2, даём M2 создать run, затем ставим M3 пока run в полёте!)
    const { releaseId: m2 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-M2", "thr_m2", "f-m2");
    await pumpReleases(deps1); // M2 → selfreload_pending (необъявленная) + ОДНА автоматизация на пачку
    const { releaseId: m3 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-M3", "thr_m3", "f-m3");
    await pumpReleases(deps1); // M3 (отцеплённый) → selfreload_pending (run уже идёт, новой автоматизации нет)
    assert.equal(autos1.length, 1);
    const run = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
    // defer возвращает в ожидание все 3 метки
    assert.equal(handleSelfReloadDefer(deps1, run.runId).status, "deferred");
    for (const id of [m1, m2, m3]) {
      assert.equal(JSON.parse(store.metaGet(SELF_RELOAD_PENDING_PREFIX + id)!).deferred, true);
    }

    // (а) и (б): ручная перезагрузка между create и claim → claim отвечает stale, каждый координатор получает 1 строку
    at += 61_000;
    await pumpReleases(deps1); // новый run
    const runBeforeReload = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
    const tip = gitSync(repo, ["rev-parse", "HEAD"]);

    // (д) и (е): добавим ещё метку M4 с createdAt > bornAt нового экземпляра!
    at += 5_000;
    const newBornAt = at;
    const { releaseId: m4 } = seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-M4", "thr_m4", "f-m4");
    store.setReleaseNotice(m4, "self-reload-pending", "выложено PLUG-M4: 1234567 в main");
    store.metaSet(
      SELF_RELOAD_PENDING_PREFIX + m4,
      JSON.stringify({
        rootDir: seed,
        expectedSha: tip,
        instanceId: inst1.instanceId,
        createdAt: newBornAt + 1000, // ПОЗЖЕ bornAt нового экземпляра!
        targetKind: "published",
        line: "выложено PLUG-M4: 1234567 в main",
        announced: false,
        deferred: false,
        warnedAt: null,
      }),
    );

    const inst2 = createInstanceState(`orch-${process.pid}-10-2`, newBornAt);
    registerLiveInstance(inst2.instanceId);
    try {
      const { deps: deps2, sent: sent2, automationCreates: autos2 } = makeSelfReloadDeps(
        repo,
        seed,
        store,
        { instanceState: inst2, now: () => newBornAt + 2000 },
      );
      // Запоздалый claim старого захода отвечает stale
      assert.equal(handleSelfReloadClaim(deps2, runBeforeReload.runId).status, "stale");

      // Первый такт нового экземпляра:
      // - удаляет чужой selfreload_run сразу (без 11 мин ожидания, attempts с нуля)
      // - разбирает M1 (announced → selfReloadLate), M2 (unannounced → полная строка), M3 (detached → ждёт rebind)
      // - переписывает M4 (createdAt > bornAt) на inst2 и сразу создаёт новую автоматизацию!
      await pumpReleases(deps2);
      assert.equal(sent2.filter((m) => m.threadId === "thr_m1").length, 1);
      assert.match(sent2.find((m) => m.threadId === "thr_m1")!.text, /PLUG-M1: отложенная перезагрузка orchestrator; перезагружено: orchestrator/);
      assert.equal(sent2.filter((m) => m.threadId === "thr_m2").length, 1);
      assert.match(sent2.find((m) => m.threadId === "thr_m2")!.text, /выложено PLUG-M2.*перезагружено: orchestrator/s);
      assert.equal(sent2.filter((m) => m.threadId === "thr_m3").length, 0, "отцеплённый M3 ждёт преемника");
      // M4 переписана на inst2 и сразу пошла в новый заход (attempts = 0)
      assert.equal(autos2.length, 1, "новая автоматизация для M4 создана сразу без 11 мин ожидания");
      const m4Marker = JSON.parse(store.metaGet(SELF_RELOAD_PENDING_PREFIX + m4)!);
      assert.equal(m4Marker.instanceId, inst2.instanceId);
      assert.equal(JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!).attempts, 0);

      // Перенос M3 к преемнику → доставляется ровно один раз
      store.rebindCoordinator("thr_m3", "thr_m3_new");
      await pumpReleases(deps2);
      assert.equal(sent2.filter((m) => m.threadId === "thr_m3_new").length, 1);
    } finally {
      unregisterLiveInstance(inst2.instanceId);
    }
  } finally {
    unregisterLiveInstance(inst1.instanceId);
    db.close();
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 11: Плагин не поднялся — настоящий сгенерированный shell-сценарий
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.11: плагин не поднялся (finish не отвечает 16 раз) → настоящий скрипт шлёт rel.selfReloadDown, итог приходит после подъёма", async () => {
  const { root, repo, seed } = makeRepoWithSeed("orch-down-11-");
  const { db, store } = openMigratedDb();
  let at = Date.now();
  const inst1 = createInstanceState(`orch-${process.pid}-11-1`, at - 10_000);
  registerLiveInstance(inst1.instanceId);
  const { deps, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
    instanceState: inst1,
    now: () => at,
  });

  try {
    seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-11", "thr_coord_11", "feat-11");
    await pumpReleases(deps);
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 1);
    const autoArgs = automationCreates[0]!;
    const scriptBody = autoArgs[autoArgs.indexOf("--script") + 1]!;
    assert.equal(autoArgs[autoArgs.indexOf("--timeout") + 1], "10m");

    // Запускаем НАСТОЯЩИЙ сгенерированный sh-скрипт с фейковым `bb` и быстрым `sleep`
    const binDir = join(root, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const logFile = join(root, "bb-calls.log");
    writeFileSync(join(binDir, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(binDir, "sleep"), 0o755);
    writeFileSync(
      join(binDir, "bb"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
if [ "$1" = "orchestrator" ] && [ "$2" = "self-reload" ] && [ "$3" = "claim" ]; then
  printf 'claimed\\nthr_coord_11\\n'
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "reload" ]; then
  exit 0
fi
if [ "$1" = "orchestrator" ] && [ "$2" = "self-reload" ] && [ "$3" = "finish" ]; then
  exit 1
fi
exit 0
`,
    );
    chmodSync(join(binDir, "bb"), 0o755);
    const scriptFile = join(root, "reload.sh");
    writeFileSync(scriptFile, scriptBody);
    chmodSync(scriptFile, 0o755);

    execFileSync("/bin/sh", [scriptFile], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      timeout: 15_000,
    });

    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    const finishCalls = lines.filter((l) => l.startsWith("orchestrator self-reload finish "));
    assert.equal(finishCalls.length, 16, "ровно 16 попыток опроса finish");
    const tellCall = lines.find((l) => l.startsWith("thread tell thr_coord_11"));
    assert.ok(tellCall, `сценарий должен прислать тревогу координатору: ${lines.join("\n")}`);
    assert.match(tellCall!, /orchestrator не отвечает 3 мин после перезагрузки/);

    // Метка цела! Когда новый экземпляр наконец поднялся — он доставляет ровно один итог
    at += 200_000;
    const inst2 = createInstanceState(`orch-${process.pid}-11-2`, at);
    registerLiveInstance(inst2.instanceId);
    try {
      const { deps: deps2, sent: sent2 } = makeSelfReloadDeps(repo, seed, store, {
        instanceState: inst2,
        now: () => at,
      });
      await pumpReleases(deps2);
      assert.equal(sent2.filter((m) => m.threadId === "thr_coord_11").length, 1);
      assert.match(sent2[0]!.text, /выложено PLUG-11.*перезагружено: orchestrator/s);
    } finally {
      unregisterLiveInstance(inst2.instanceId);
    }
  } finally {
    unregisterLiveInstance(inst1.instanceId);
    db.close();
  }
});

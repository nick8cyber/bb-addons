/**
 * §48.6 (r34.72, PLUG-595, ADR-0096): тесты замков копий, живого git,
 * отмены незаписанного коммита `release`, закрытой базы (`guardDatabase`),
 * прерванного `merge` и миграции `live-checkout` (пп. 3, 4, 5, 6, 12, 13).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  JanitorStore,
  MIGRATIONS,
  guardDatabase,
} from "../src/store.js";
import {
  OrchestratorError,
  PLUGIN_DISPOSED_CODE,
  isPluginDisposedError,
} from "../src/errors.js";
import {
  createInstanceState,
  liveInstancesRegistry,
  registerLiveInstance,
  unregisterLiveInstance,
} from "../src/instance-state.js";
import {
  MERGE_LOCK_NAME,
  acquireCopyLock,
  clearLockSync,
  copyHeldByGit,
  parseLock,
  recordLockState,
  recordLockSync,
  restoreReleaseCopyLock,
  runMerge,
  type MergeDeps,
  type MergeGit,
} from "../src/merge.js";
import { createCmd } from "../src/cmd.js";
import { createCommandRunner } from "../src/commands.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import {
  abortActiveReleaseChecks,
  pumpReleases,
  runPostPublish,
  runRelease,
  type ReleaseDeps,
} from "../src/release.js";
import { createJanitor } from "../src/janitor.js";
import {
  beginPublish,
  canonicalRepoPath,
  chmodRecursive,
  getLiveCheckoutRequest,
  isLiveCheckoutMigrating,
  liveCopyLockPath,
  migrationLockPath,
  requestLiveCheckout,
  resumeLiveCheckout,
  runLiveCheckoutMigration,
  saveLiveCheckoutRequest,
  type LiveCheckoutRequest,
  type MigrationDeps,
} from "../src/live-checkout.js";
import { T_RU } from "../src/i18n/index.js";

const REAL_CMD = createCmd();

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...(env ?? {}) },
  }).trim();
}

function makeGitFixture(prefix: string): {
  root: string;
  remote: string;
  repo: string;
  seedSha: string;
} {
  const root = makeTempDir(prefix);
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  mkdirSync(remote, { recursive: true });
  gitSync(remote, ["init", "--bare", "-b", "main"]);
  gitSync(root, ["clone", "-q", remote, repo]);
  gitSync(repo, ["config", "user.name", "Test"]);
  gitSync(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  gitSync(repo, ["add", "README.md"]);
  gitSync(repo, ["commit", "-q", "-m", "initial"]);
  gitSync(repo, ["push", "-q", "origin", "main"]);
  const seedSha = gitSync(repo, ["rev-parse", "HEAD"]);
  return { root, remote, repo, seedSha };
}

function openMigratedDb(): { db: Database.Database; store: DelegationStore } {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return { db, store: new DelegationStore(db) };
}

function makeMergeGit(repo: string): MergeGit {
  return (args, opts) =>
    REAL_CMD.run("git", ["-C", repo, ...args], {
      timeoutMs: opts?.timeoutMs ?? 60_000,
    });
}

function makeMinimalReleaseDeps(
  repo: string,
  store: DelegationStore,
  opts: {
    instanceState?: ReturnType<typeof createInstanceState>;
    cmd?: typeof REAL_CMD;
    checks?: string[];
    sync?: "merge" | "rebase";
    killGraceMs?: number;
    now?: () => number;
  } = {},
): { deps: ReleaseDeps; sent: string[]; warns: string[]; hooksDir: string } {
  const hooksDir = makeTempDir("orch-hooks-595-");
  const packetDir = makeTempDir("orch-packet-595-");
  const sent: string[] = [];
  const warns: string[] = [];
  const policyText = JSON.stringify({
    version: 1,
    limits: { maxActive: 4 },
    levels: {
      medium: { chain: ["r1"] },
      review: { chain: ["r1"] },
      "release-audit": { chain: ["r1"], autoFallback: true },
    },
    routes: {
      r1: { preset: "p1", provider: "codex", quotaGroup: "g1" },
    },
  });
  const releaseText = JSON.stringify({
    commitIdentity: "Test <test@example.com>",
    defaults: {
      target: { action: "push", branch: "main" },
      sync: opts.sync ?? "merge",
      checks: opts.checks ?? [],
      leaks: { public: false },
    },
    projects: {
      proj_main: {
        target: { action: "push", branch: "main" },
        sync: opts.sync ?? "merge",
        checks: opts.checks ?? [],
      },
    },
  });
  const inst = opts.instanceState ?? createInstanceState();
  const cmd = opts.cmd ?? REAL_CMD;
  const bbCli = {
    run: async (args: string[]) => {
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
      if (args[0] === "tasks" && args[1] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task: { key: args[2], title: "Task", status: "in_review" },
            project: { id: "trk_1", linkedBbProjectId: "proj_main" },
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
  const deps: ReleaseDeps = {
    store,
    bbCli,
    cmd,
    localHostId: () => "h1",
    instanceId: inst.instanceId,
    instanceState: inst,
    now: opts.now ?? Date.now,
    killGraceMs: opts.killGraceMs ?? 50,
    threads: {
      get: async ({ threadId }) => ({
        id: threadId,
        status: "idle",
        environmentPath: repo,
        environmentBranchName: gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
        projectId: "proj_main",
      }),
      send: async ({ input }) => {
        const text = (input[0] as { text?: string })?.text ?? "";
        sent.push(text);
      },
      output: async () => ({ output: '{"verdict":"OK","blockers":0}' }),
      events: { list: async () => [] },
    },
    stepsDeps: {
      store,
      bbCli,
      policy: () => parsePolicy(policyText).policy!,
      threads: {
        spawn: async () => ({ id: "thr_audit" }),
        stop: async () => {},
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
        send: async () => {},
      },
      log: { warn: (m: string) => warns.push(m) },
    } as never,
    loadPolicy: async () => parsePolicy(policyText),
    loadReleaseConfig: () => parseReleaseConfig(releaseText),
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
  return { deps, sent, warns, hooksDir };
}

// ────────────────────────────────────────────────────────────────────────
// Тест 3: База закрыта (`guardDatabase` + `plugin-disposed`)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.3: guardDatabase — общая обёртка, EVENT_OBSERVERS между хранилищами, все методы 3 хранилищ дают plugin-disposed", async () => {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);

  const g1 = guardDatabase(db);
  const g2 = guardDatabase(db);
  const g3 = guardDatabase(g1);
  assert.equal(g1, g2, "повторный guardDatabase возвращает ту же обёртку");
  assert.equal(g1, g3, "guardDatabase(guarded) возвращает ту же обёртку");

  // Подписчик событий, поставленный через одно хранилище, виден из другого
  const s1 = new DelegationStore(db);
  const s2 = new DelegationStore(g1);
  const seen: string[] = [];
  s1.eventObserver = (kind) => seen.push(kind);
  s2.recordTaskEvent("task.enqueued", { taskKey: "PLUG-1" });
  assert.deepEqual(seen, ["task.enqueued"]);

  // Заранее подготовленное выражение и транзакция тоже проверяют db.open
  const preStmt = g1.prepare("SELECT 1 AS v");
  const preTx = g1.transaction(() => g1.prepare("SELECT 1").get());
  assert.deepEqual(preStmt.get(), { v: 1 });

  const janitorStore = new JanitorStore(db);
  const wtStore = new CoordinatorWorktreeStore(db);
  db.close();

  const assertDisposed = (fn: () => unknown, label: string) => {
    assert.throws(
      fn,
      (e: unknown) => {
        assert.ok(
          e instanceof OrchestratorError && e.code === PLUGIN_DISPOSED_CODE,
          `${label}: expected OrchestratorError("plugin-disposed"), got ${String(e)}`,
        );
        return true;
      },
      label,
    );
  };

  assertDisposed(() => g1.prepare("SELECT 1"), "guarded.prepare");
  assertDisposed(() => g1.exec("SELECT 1"), "guarded.exec");
  assertDisposed(() => g1.transaction(() => {}), "guarded.transaction");
  assertDisposed(() => preStmt.get(), "pre-prepared stmt.get");
  assertDisposed(() => preStmt.all(), "pre-prepared stmt.all");
  assertDisposed(() => preStmt.run(), "pre-prepared stmt.run");
  assertDisposed(() => preTx(), "pre-created tx()");

  // Проверяем все публичные методы трёх хранилищ на закрытой базе
  const checkStoreMethods = async (
    name: string,
    instance: object,
    skip = new Set<string>(),
  ) => {
    const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
    const methods = Object.getOwnPropertyNames(proto).filter((k) => {
      if (k === "constructor" || skip.has(k)) return false;
      const desc = Object.getOwnPropertyDescriptor(proto, k);
      return desc && typeof desc.value === "function";
    });
    assert.ok(methods.length > 0, `${name} must have methods`);
    for (const m of methods) {
      const fn = (instance as Record<string, (...a: unknown[]) => unknown>)[m]!;
      try {
        const ret = fn.call(instance, "PLUG-1", 1, {}, "x", 1, "y");
        if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
          await ret;
        }
      } catch (e) {
        // Ошибки валидации аргументов до DB допустимы, но TypeError("The database connection is not open") — никогда!
        assert.ok(
          !(e instanceof TypeError && /database connection is not open/i.test(e.message)),
          `${name}.${m} leaked raw SQLite closed-db TypeError: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  };

  await checkStoreMethods("DelegationStore", s1, new Set(["setNodeTimeoutResolver"]));
  await checkStoreMethods("JanitorStore", janitorStore);
  await checkStoreMethods("CoordinatorWorktreeStore", wtStore);

  // Точечная проверка ключевых методов каждого из трёх хранилищ
  assertDisposed(() => s1.list({}), "DelegationStore.list");
  assertDisposed(() => s1.runningCommandRuns(), "DelegationStore.runningCommandRuns");
  assertDisposed(() => s1.finishCommandRun(1, "ok", 0, "", Date.now()), "DelegationStore.finishCommandRun");
  assertDisposed(() => janitorStore.items(), "JanitorStore.items");
  assertDisposed(() => janitorStore.latestRun(), "JanitorStore.latestRun");
  assertDisposed(() => wtStore.byThread("thr_1"), "CoordinatorWorktreeStore.byThread");
  assertDisposed(() => wtStore.liveByThread("thr_1"), "CoordinatorWorktreeStore.liveByThread");
});

test("§48.6 п.3: закрытие базы во время игнорирующей SIGTERM проверки, уборщика, восстановления копии и удалённых проверок", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  const onRejection = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);
  try {
    // 3(а): проверка игнорирует SIGTERM дольше выгрузки — SIGKILL уходит, база закрыта, uncaught нет
    const { db, store } = openMigratedDb();
    const warns: string[] = [];
    const signals: Array<{ pgid: number; signal: string }> = [];
    const runner = createCommandRunner({
      store,
      maxConcurrent: () => 2,
      killGraceMs: 80,
      warn: (m) => warns.push(m),
      killGroup: (pgid, signal) => {
        signals.push({ pgid, signal });
        try {
          process.kill(-pgid, signal);
        } catch {}
      },
    });
    const runRow = store.enqueueCommandRun({
      source: "postPublish",
      runKey: "1:pp:trap",
      groupKey: "pp:1",
      name: "trap",
      argv: ["/bin/sh", "-c", "trap '' TERM; sleep 30"],
      cwd: "/tmp",
    }, Date.now());
    await runner.pump();
    // Даём sh успеть поставить trap '' TERM
    await new Promise((r) => setTimeout(r, 120));
    const started = store.commandRunByKey("1:pp:trap")!;
    assert.equal(started.status, "running");
    assert.ok(started.pgid && started.pgid > 0);

    // Останавливаем runner и сразу закрываем базу ДО истечения killGraceMs (80 мс)
    const stopPromise = runner.stopAll();
    db.close();
    await stopPromise;
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(uncaught.length, 0, `uncaught errors: ${uncaught.map(String).join("; ")}`);
    assert.ok(
      !warns.some((w) => /database connection is not open/i.test(w)),
      `closed db error leaked to warn: ${warns.join("; ")}`,
    );
    // Убеждаемся, что группа реально убита (SIGKILL сработал даже после закрытия БД)
    let aliveAfter = false;
    try {
      process.kill(-(started.pgid!), 0);
      aliveAfter = true;
    } catch {}
    assert.equal(aliveAfter, false, "child process group must be killed by SIGKILL even after DB close");

    // 3(в): проход уборщика просыпается после закрытия базы
    const { db: jdb, store: jstore } = openMigratedDb();
    const jStore = new JanitorStore(jdb);
    let releaseList!: () => void;
    const listBlocked = new Promise<void>((r) => {
      releaseList = r;
    });
    const janitor = createJanitor({
      store: jstore,
      janitor: jStore,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
      cmd: REAL_CMD,
      threads: {
        send: async () => {},
        list: async () => {
          await listBlocked;
          return [];
        },
      },
      loadConfig: () => ({
        config: {
          enabled: true,
          intervalMinutes: 10,
          protectedBranches: ["main"],
          cleanAfterDays: 1,
          staleDays: 7,
          keepMergedCount: 0,
        },
        errors: [],
        warnings: [],
      }) as never,
      projectCoordinator: async () => null,
      localHostId: () => "h1",
      log: { warn: (m) => warns.push(m), info: () => {} },
    });
    const jRun = janitor.run();
    await new Promise((r) => setTimeout(r, 30));
    jdb.close();
    releaseList();
    await assert.rejects(jRun, (e: unknown) => isPluginDisposedError(e));
    assert.equal(uncaught.length, 0);

    // 3 (конвейер runProjectChecks просыпается после закрытия базы — trap '' TERM):
    {
      const { repo } = makeGitFixture("orch-3a-pipe-");
      gitSync(repo, ["checkout", "-q", "-b", "feat-3a"]);
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      gitSync(repo, ["add", "a.ts"]);
      gitSync(repo, ["commit", "-q", "-m", "feat 3a"]);
      const sha3a = gitSync(repo, ["rev-parse", "HEAD"]);
      const lock3a = join(
        gitSync(repo, ["rev-parse", "--absolute-git-dir"]),
        MERGE_LOCK_NAME,
      );
      const { db: db3, store: store3 } = openMigratedDb();
      const inst3 = createInstanceState(`orch-${process.pid}-3a`, Date.now() - 5000);
      registerLiveInstance(inst3.instanceId);
      try {
        const del3 = store3.insert({
          taskKey: "PLUG-301",
          projectId: "proj_main",
          coordinatorThreadId: "thr_coord",
          level: "medium",
          route: "r1",
          preset: "p1",
          provider: "codex",
        });
        store3.setThreadInfo(del3.id, "thr_exec");
        store3.setRoundResult(del3.id, { branch: "feat-3a", sha: sha3a, commits: 1, dirty: false, envId: "env_1" });
        store3.setStatus(del3.id, "done");
        const rev3 = store3.insert({
          taskKey: "PLUG-301",
          projectId: "proj_main",
          coordinatorThreadId: "thr_coord",
          level: "review",
          route: "r1",
          preset: "p1",
          provider: "codex",
          continueFrom: sha3a,
        });
        store3.setThreadInfo(rev3.id, "thr_rev");
        store3.setStatus(rev3.id, "done");

        const { deps: deps3, warns: warns3 } = makeMinimalReleaseDeps(repo, store3, {
          instanceState: inst3,
          checks: ["trap '' TERM; sleep 30"],
          killGraceMs: 150,
        });
        const runner3 = createCommandRunner({
          store: store3,
          maxConcurrent: () => 2,
          killGraceMs: 150,
          warn: (m) => warns3.push(m),
        });
        deps3.commandRunner = runner3;
        const p3 = runRelease(
          {
            taskKey: "PLUG-301",
            caller: {
              threadId: "thr_coord",
              projectId: "proj_main",
              parentThreadId: null,
              title: "Coord",
              originPluginId: null,
            },
          },
          deps3,
        ).then(
          (v) => ({ ok: v }),
          (e) => ({ err: e }),
        );
        let runningCheck: { id: number; pgid: number | null } | undefined;
        for (let i = 0; i < 200 && !runningCheck; i += 1) {
          await new Promise((r) => setTimeout(r, 30));
          const r = store3.runningCommandRuns().find((x) => x.source === "check");
          if (r) runningCheck = { id: r.id, pgid: r.pgid };
        }
        assert.ok(runningCheck && runningCheck.pgid, "runProjectChecks check started");
        // Даём sh успеть поставить trap '' TERM
        await new Promise((r) => setTimeout(r, 150));

        // Имитируем выгрузку: stopAll() + abortActiveReleaseChecks() и закрытие базы ДО истечения killGraceMs (150 мс)
        abortActiveReleaseChecks(inst3);
        const stop3 = runner3.stopAll();
        unregisterLiveInstance(inst3.instanceId);
        db3.close();

        const [settled3] = await Promise.all([
          Promise.race([
            p3,
            new Promise<{ timeout: true }>((r) => setTimeout(() => r({ timeout: true }), 15_000)),
          ]),
          stop3,
        ]);
        assert.ok(!("timeout" in settled3), "runRelease/runProjectChecks must settle after DB close");
        assert.ok(
          "err" in settled3 && isPluginDisposedError(settled3.err),
          `expected plugin-disposed from pipeline, got ${JSON.stringify(settled3)}`,
        );
        assert.ok(
          !warns3.some((w) => /database connection is not open/i.test(w)),
          `closed db error leaked to warn: ${warns3.join("; ")}`,
        );
        let checkAlive = false;
        try {
          process.kill(-runningCheck.pgid!, 0);
          checkAlive = true;
        } catch {}
        assert.equal(checkAlive, false, "check process group must be killed by SIGKILL after DB close");
        assert.equal(existsSync(lock3a), false, "finally must still release non-reserved copy lock");
      } finally {
        unregisterLiveInstance(inst3.instanceId);
        try { db3.close(); } catch {}
      }
    }

    // 3 (экземпляры изолированы): остановка старого экземпляра не прерывает удалённую проверку нового,
    // а перезагрузка посреди восстановления копии координатора позволяет новому экземпляру начать своё,
    // не дожидаясь зависшего восстановления прежнего.
    const stateOld = createInstanceState("inst-old");
    const stateNew = createInstanceState("inst-new");
    const acOld = new AbortController();
    const acNew = new AbortController();
    stateOld.activeRemoteCheckAborts.set(1, acOld);
    stateNew.activeRemoteCheckAborts.set(1, acNew);
    abortActiveReleaseChecks(stateOld);
    assert.equal(acOld.signal.aborted, true, "old instance remote check aborted");
    assert.equal(acNew.signal.aborted, false, "new instance remote check untouched");

    {
      const { repo: coordRepo, seedSha } = makeGitFixture("orch-3-coord-restore-");
      gitSync(coordRepo, ["checkout", "-q", "-b", "feat-coord-3"]);
      const coordLock = join(
        gitSync(coordRepo, ["rev-parse", "--absolute-git-dir"]),
        MERGE_LOCK_NAME,
      );
      const { db: dbR, store: storeR } = openMigratedDb();
      const instOldR = createInstanceState(`orch-${process.pid}-3r-old`, Date.now() - 5000);
      const instNewR = createInstanceState(`orch-${process.pid}-3r-new`, Date.now());
      registerLiveInstance(instOldR.instanceId);
      const restoreOwner = `release:${instOldR.instanceId}:coord3`;
      writeFileSync(
        coordLock,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n${seedSha}\n${restoreOwner}\nreserved\n`,
      );
      const relR = storeR.insertRelease({
        taskKey: "PLUG-3R",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        repoPath: coordRepo,
        branch: "feat-coord-3",
        targetAction: "push",
        targetBranch: "main",
        worktreePath: coordRepo,
        repoRoot: coordRepo,
        copyRestore: {
          branch: "main",
          head: seedSha,
          lockPath: coordLock,
          owner: restoreOwner,
        },
      });
      storeR.updateRelease(relR.id, {
        status: "failed",
        error: "прервана перезапуском плагина",
      });

      let releaseOldGit!: () => void;
      let oldGitEntered!: () => void;
      const oldGitGate = new Promise<void>((r) => {
        releaseOldGit = r;
      });
      const oldEnteredPromise = new Promise<void>((r) => {
        oldGitEntered = r;
      });
      let oldGitBlockedOnce = false;
      const hangingCmd = {
        run: async (file: string, args: string[], opts?: any) => {
          if (file === "git" && !oldGitBlockedOnce) {
            oldGitBlockedOnce = true;
            oldGitEntered();
            await oldGitGate;
            return { exitCode: 1, stdout: "", stderr: "aborted old restore", timedOut: false };
          }
          return REAL_CMD.run(file, args, opts);
        },
      };
      const { deps: depsOldR } = makeMinimalReleaseDeps(coordRepo, storeR, {
        instanceState: instOldR,
        cmd: hangingCmd as typeof REAL_CMD,
      });
      const { deps: depsNewR } = makeMinimalReleaseDeps(coordRepo, storeR, {
        instanceState: instNewR,
      });

      try {
        // Старый экземпляр начинает восстановление и застревает посреди git
        const oldPump = pumpReleases(depsOldR);
        await oldEnteredPromise;
        assert.equal(instOldR.restoringReleaseCopies.has(restoreOwner), true);

        // Перезагрузка: старый экземпляр уходит из реестра, новый поднимается
        unregisterLiveInstance(instOldR.instanceId);
        registerLiveInstance(instNewR.instanceId);
        assert.equal(instNewR.restoringReleaseCopies.has(restoreOwner), false);

        // Новый экземпляр НЕ ждёт зависший промис старого — сразу сам восстанавливает копию!
        await pumpReleases(depsNewR);
        assert.equal(existsSync(coordLock), false, "новый экземпляр снял reserved-замок без ожидания старого");
        assert.equal(gitSync(coordRepo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        assert.equal(gitSync(coordRepo, ["rev-parse", "HEAD"]), seedSha);
        assert.equal(storeR.getRelease(relR.id)!.restore_owner, null);

        // Отпускаем зависшее восстановление старого экземпляра — оно не ломает копию и не даёт uncaught
        releaseOldGit();
        await oldPump;
        assert.equal(gitSync(coordRepo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        assert.equal(gitSync(coordRepo, ["rev-parse", "HEAD"]), seedSha);
        assert.equal(uncaught.length, 0);
      } finally {
        releaseOldGit();
        unregisterLiveInstance(instOldR.instanceId);
        unregisterLiveInstance(instNewR.instanceId);
        dbR.close();
      }
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onRejection);
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 4: Таблица исходов замков §48.2 + события copy_lock.broken (Тест 14 часть)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.4 & п.14: таблица исходов замков §48.2 и события copy_lock.broken без путей", async () => {
  const { root, repo, seedSha } = makeGitFixture("orch-locks-4-");
  const { db, store } = openMigratedDb();
  const git = makeMergeGit(repo);
  const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
  const lockPath = join(gitDir, MERGE_LOCK_NAME);

  const instA = `orch-${process.pid}-liveA`;
  const instB = `orch-${process.pid}-liveB`;
  const instDead = `orch-${process.pid}-deadInst`;
  registerLiveInstance(instA);
  registerLiveInstance(instB);
  const stateB = createInstanceState(instB);

  try {
    // 1. Старый формат из двух строк с нашим pid → снят (reason: no-owner)
    writeFileSync(lockPath, `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n`);
    const rel1 = await acquireCopyLock(git, repo, lockPath, {
      owner: `merge:${instB}:n1`,
      instanceState: stateB,
      store,
    });
    rel1();

    // 2. Экземпляр не в реестре → снят (reason: instance-gone)
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\nrelease-exec:${instDead}:abc\n`,
    );
    const rel2 = await acquireCopyLock(git, repo, lockPath, {
      owner: `merge:${instB}:n2`,
      instanceState: stateB,
      store,
    });
    rel2();

    // 3. Экземпляр в реестре (чужой живой экземпляр instA) → merge-in-progress
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date().toISOString()}\n\n\nrelease-exec:${instA}:abc\n`,
    );
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:n3`,
        instanceState: stateB,
        store,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
    );
    rmSync(lockPath, { force: true });

    // 4. Экземпляр в реестре (свой instB) → merge-in-progress
    const relOwn = await acquireCopyLock(git, repo, lockPath, {
      owner: `merge:${instB}:own1`,
      instanceState: stateB,
      store,
    });
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:own2`,
        instanceState: stateB,
        store,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
    );
    relOwn();

    // 5. Чужой живой pid (запущен раньше замка) → merge-in-progress
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const sleeperPid = sleeper.pid!;
      writeFileSync(
        lockPath,
        `${sleeperPid}\n${new Date(Date.now() + 60_000).toISOString()}\n\n\nmerge:foreign:1\n`,
      );
      await assert.rejects(
        acquireCopyLock(git, repo, lockPath, {
          owner: `merge:${instB}:n5`,
          instanceState: stateB,
          store,
        }),
        (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
      );

      // 6. Чужой pid моложе замка (pid переиспользован) → снят (reason: pid-reused)
      const oldTime = new Date(Date.now() - 120_000).toISOString();
      writeFileSync(
        lockPath,
        `${sleeperPid}\n${oldTime}\n\n\nmerge:foreign:2\n`,
      );
      const rel6 = await acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:n6`,
        instanceState: stateB,
        store,
        procStartEpochMs: () => Date.now(), // явно моложе замка на >2 с
      });
      rel6();
    } finally {
      sleeper.kill("SIGKILL");
    }

    // 7. Мёртвый чужой pid → снят (reason: pid-dead)
    writeFileSync(
      lockPath,
      `999999\n${new Date(Date.now() - 5000).toISOString()}\n\n\nbootstrap:foreign:1\n`,
    );
    const rel7 = await acquireCopyLock(git, repo, lockPath, {
      owner: `merge:${instB}:n7`,
      instanceState: stateB,
      store,
    });
    rel7();

    // 8. §64.7 п.6 (r34.97): при записанном SHA и сдвинувшейся ветке — отказ
    // copy-not-restored без раскладки нового дерева; при замке без SHA —
    // копия возвращается на ветку, чужой коммит на ветке цел и замок снят.
    gitSync(repo, ["checkout", "-q", "-b", "other"]);
    writeFileSync(join(repo, "f.txt"), "foreign\n");
    gitSync(repo, ["add", "f.txt"]);
    gitSync(repo, ["commit", "-q", "-m", "commit on other"]);
    gitSync(repo, ["checkout", "-q", "main"]);
    writeFileSync(join(repo, "after-crash.txt"), "keep me\n");
    gitSync(repo, ["add", "after-crash.txt"]);
    gitSync(repo, ["commit", "-q", "-m", "foreign commit on main after crash"]);
    const mainWithForeign = gitSync(repo, ["rev-parse", "HEAD"]);
    gitSync(repo, ["checkout", "-q", "other"]);
    // 8a. Замок указывает на main@seedSha (до чужого коммита), владелец протух
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n${seedSha}\nmerge:${instDead}:x\n`,
    );
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:n8-pinned`,
        instanceState: stateB,
        store,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "copy-not-restored",
    );
    assert.equal(gitSync(repo, ["rev-parse", "refs/heads/main"]), mainWithForeign);
    assert.equal(existsSync(join(repo, "after-crash.txt")), false, "чужое дерево не разложено");
    assert.ok(existsSync(lockPath), "замок остался на месте при сдвинувшейся ветке");
    assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), seedSha, "копия отсоединена на исходном коммите");
    assert.equal(gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
    // 8b. Замок без SHA (пустая 4-я строка) — возвращается на ветку, чужой коммит цел, замок снят
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n\nmerge:${instDead}:x\n`,
    );
    const rel8 = await acquireCopyLock(git, repo, lockPath, {
      owner: `merge:${instB}:n8`,
      instanceState: stateB,
      store,
    });
    assert.equal(gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(
      gitSync(repo, ["rev-parse", "HEAD"]),
      mainWithForeign,
      "чужой коммит на исходной ветке сохранился",
    );
    rel8();

    // 9. Восстановление не удалось (грязная копия) → copy-not-restored, замок на месте
    writeFileSync(join(repo, "README.md"), "dirty\n");
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n${mainWithForeign}\nmerge:${instDead}:dirty\n`,
    );
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:n9`,
        instanceState: stateB,
        store,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "copy-not-restored",
    );
    assert.ok(existsSync(lockPath), "замок остался на месте при ошибке восстановления");
    gitSync(repo, ["checkout", "--", "README.md"]);
    rmSync(lockPath, { force: true });

    // 10. reserved → общим правилом не снят
    writeFileSync(
      lockPath,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n${mainWithForeign}\nrelease:${instDead}:r1\nreserved\n`,
    );
    await assert.rejects(
      acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${instB}:n10`,
        instanceState: stateB,
        store,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
    );
    rmSync(lockPath, { force: true });

    // 11. Каталога копии ещё нет (первая настройка live-checkout) → захват проходит сразу
    const missingCopy = join(root, "does-not-exist-yet");
    const extLock = join(root, "ext.lock");
    writeFileSync(
      extLock,
      `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\n${instDead}\n`,
    );
    const rel11 = await acquireCopyLock(git, missingCopy, extLock, {
      owner: instB,
      instanceState: stateB,
      store,
    });
    rel11();

    // Проверка событий copy_lock.broken (§48.6 п.14)
    const brokenEvents = store.listEvents("copy_lock.broken").map((e) =>
      JSON.parse(e.payload) as Record<string, unknown>,
    );
    const reasons = brokenEvents.map((e) => e.reason);
    assert.ok(reasons.includes("no-owner"));
    assert.ok(reasons.includes("instance-gone"));
    assert.ok(reasons.includes("pid-reused"));
    assert.ok(reasons.includes("pid-dead"));
    assert.equal(brokenEvents.length, 6, `ожидалось ровно 6 снятых протухших замков, получили ${brokenEvents.length}`);
    for (const ev of brokenEvents) {
      const s = JSON.stringify(ev);
      assert.ok(!s.includes(root), `пути не должны попадать в событие: ${s}`);
      assert.ok(!s.includes(lockPath), `путь замка не должен попадать в событие: ${s}`);
    }
  } finally {
    unregisterLiveInstance(instA);
    unregisterLiveInstance(instB);
    db.close();
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 5: Живой git (настоящие процессы)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.5: живой пишущий git защищает копию, git log не мешает, clone по аргументу защищает, чужой репо не мешает live-checkout", async () => {
  const { root, remote, repo } = makeGitFixture("orch-live-git-5-");
  const git = makeMergeGit(repo);
  const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
  const lockPath = join(gitDir, MERGE_LOCK_NAME);
  const deadInst = `orch-${process.pid}-dead5`;
  const liveInst = `orch-${process.pid}-live5`;
  registerLiveInstance(liveInst);

  try {
    // 1. Настоящий `git commit` с ждущим редактором → merge-in-progress с pid, замок нетронут
    writeFileSync(join(repo, "staged.txt"), "data\n");
    gitSync(repo, ["add", "staged.txt"]);
    const editorMarker = join(root, "editor-started");
    const commitProc = spawn("git", ["commit"], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_EDITOR: `/bin/sh -c 'touch "${editorMarker}"; sleep 30'`,
      },
      stdio: "ignore",
    });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(editorMarker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(existsSync(editorMarker), "git commit editor started");

      const staleContent = `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\nrelease-exec:${deadInst}:1\n`;
      writeFileSync(lockPath, staleContent);

      const probe = await copyHeldByGit(repo);
      assert.equal(probe.held, true);
      if (probe.held === true) {
        assert.equal(probe.pid, commitProc.pid);
        assert.equal(probe.subcommand, "commit");
      }

      await assert.rejects(
        acquireCopyLock(git, repo, lockPath, { owner: `merge:${liveInst}:1` }),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "merge-in-progress" &&
          e.message.includes(String(commitProc.pid)),
      );
      assert.equal(readFileSync(lockPath, "utf8"), staleContent, "замок не тронут");

      // Завершаем git commit → захват проходит
      commitProc.kill("SIGKILL");
      await new Promise((r) => commitProc.once("exit", r));
      rmSync(join(gitDir, "index.lock"), { force: true });
      const rel = await acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${liveInst}:2`,
      });
      rel();
    } finally {
      try {
        commitProc.kill("SIGKILL");
      } catch {}
    }

    // 2. `git log`, ждущий пейджер (через PTY `script`, чтобы git реально поднял GIT_PAGER) → НЕ мешает
    const pagerMarker = join(root, "pager-started");
    const logProc = spawn("script", ["-qefc", "git log", "/dev/null"], {
      cwd: repo,
      detached: true,
      env: {
        ...process.env,
        GIT_PAGER: `/bin/sh -c 'touch "${pagerMarker}"; cat >/dev/null; sleep 30'`,
      },
      stdio: "ignore",
    });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(pagerMarker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(existsSync(pagerMarker), "git log pager started");
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\nrelease-exec:${deadInst}:log\n`,
      );
      const rel = await acquireCopyLock(git, repo, lockPath, {
        owner: `merge:${liveInst}:log`,
      });
      rel();
    } finally {
      try {
        process.kill(-logProc.pid!, "SIGKILL");
      } catch {
        try {
          logProc.kill("SIGKILL");
        } catch {}
      }
    }

    // 3. `git -C <liveCopy> commit` / `git clone` с cwd вне служебной копии → замок не снят;
    // а `git commit` в репозитории владельца захвату замка миграции НЕ мешает.
    const liveCopy = join(root, "live-copy");
    gitSync(root, ["clone", "-q", remote, liveCopy]);
    gitSync(liveCopy, ["config", "user.name", "Test"]);
    gitSync(liveCopy, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(liveCopy, "x.txt"), "1\n");
    gitSync(liveCopy, ["add", "x.txt"]);
    const liveEditorMarker = join(root, "live-editor");
    // cwd = root (ВНЕ liveCopy!), путь передан аргументом `-C <liveCopy>`
    const liveGitProc = spawn("git", ["-C", liveCopy, "commit"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_EDITOR: `/bin/sh -c 'touch "${liveEditorMarker}"; sleep 30'`,
      },
      stdio: "ignore",
    });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(liveEditorMarker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(existsSync(liveEditorMarker));
      const migLock = join(root, "mig.lock");
      writeFileSync(
        migLock,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\n${deadInst}\n`,
      );
      await assert.rejects(
        acquireCopyLock(git, repo, migLock, {
          owner: liveInst,
          gitCheckDir: liveCopy,
        }),
        (e: unknown) => e instanceof OrchestratorError && e.code === "merge-in-progress",
      );
      liveGitProc.kill("SIGKILL");
      await new Promise((r) => liveGitProc.once("exit", r));
    } finally {
      try {
        liveGitProc.kill("SIGKILL");
      } catch {}
    }

    // Теперь `git commit` в репозитории владельца, а gitCheckDir = liveCopy → НЕ мешает!
    const ownerMarker = join(root, "owner-editor");
    const ownerCommit = spawn("git", ["commit"], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_EDITOR: `/bin/sh -c 'touch "${ownerMarker}"; sleep 30'`,
      },
      stdio: "ignore",
    });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ownerMarker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(existsSync(ownerMarker));
      const migLock = join(root, "mig2.lock");
      writeFileSync(
        migLock,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\n${deadInst}\n`,
      );
      const rel = await acquireCopyLock(git, repo, migLock, {
        owner: liveInst,
        gitCheckDir: liveCopy,
      });
      rel();
    } finally {
      try {
        ownerCommit.kill("SIGKILL");
      } catch {}
    }
  } finally {
    unregisterLiveInstance(liveInst);
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 6: Незаписанный коммит `release` (пп. а–д + Заметка архитектора №1)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.6: незаписанный коммит release — (а) закрытая БД на merge/rebase, (б) kill с sync/MERGE_HEAD, (в) чужой коммит, (г) --no-docs/--no-adr с индексом, (д) чужой замок в основном пути и finally", async () => {
  // 6(б): процесс убит, в копии замок с 7-й строкой sync и готовым коммитом сведения (и с MERGE_HEAD)
  {
    const { root, remote, repo } = makeGitFixture("orch-sync-6b-");
    const git = makeMergeGit(repo);
    const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
    const lockPath = join(gitDir, MERGE_LOCK_NAME);

    // Делаем ветку feat и отдельный коммит на origin/main
    gitSync(repo, ["checkout", "-q", "-b", "feat"]);
    writeFileSync(join(repo, "feat.txt"), "feat\n");
    gitSync(repo, ["add", "feat.txt"]);
    gitSync(repo, ["commit", "-q", "-m", "feat work"]);
    const preSyncSha = gitSync(repo, ["rev-parse", "HEAD"]);
    // Незакоммиченный файл исполнителя должен остаться цел!
    writeFileSync(join(repo, "untracked-note.txt"), "executor wip\n");

    const other = join(root, "other");
    gitSync(root, ["clone", "-q", remote, other]);
    gitSync(other, ["config", "user.name", "Other"]);
    gitSync(other, ["config", "user.email", "other@example.com"]);
    writeFileSync(join(other, "upstream.txt"), "up\n");
    gitSync(other, ["add", "upstream.txt"]);
    gitSync(other, ["commit", "-q", "-m", "upstream"]);
    gitSync(other, ["push", "-q", "origin", "main"]);
    gitSync(repo, ["fetch", "-q", "origin"]);

    const deadInst = `orch-${process.pid}-dead6b`;
    const liveInst = `orch-${process.pid}-live6b`;
    registerLiveInstance(liveInst);
    try {
      // Симулируем: конвейер записал sync, выполнил git merge, и процесс умер до addReleasePipelineShas
      const ownerDead = `release-exec:${deadInst}:1`;
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\n${ownerDead}\n\nsync:merge:feat:${preSyncSha}\n`,
      );
      gitSync(repo, ["merge", "-q", "-m", "merge origin/main", "origin/main"]);
      assert.notEqual(gitSync(repo, ["rev-parse", "HEAD"]), preSyncSha);

      // Следующий захват откатывает сведение назад к preSyncSha, незакоммиченный файл цел
      const rel = await acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${liveInst}:2`,
        gitDir,
      });
      assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), preSyncSha, "незаписанное сведение отменено");
      assert.equal(readFileSync(join(repo, "untracked-note.txt"), "utf8"), "executor wip\n");
      rel();

      // 6(в): после сведения в ветку добавлен чужой коммит → ветка НЕ сдвинута
      gitSync(repo, ["merge", "-q", "-m", "merge origin/main", "origin/main"]);
      writeFileSync(join(repo, "foreign.txt"), "foreign\n");
      gitSync(repo, ["add", "foreign.txt"]);
      gitSync(repo, ["commit", "-q", "-m", "foreign after sync"]);
      const withForeign = gitSync(repo, ["rev-parse", "HEAD"]);
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\n${ownerDead}\n\nsync:merge:feat:${preSyncSha}\n`,
      );
      const relForeign = await acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${liveInst}:3`,
        gitDir,
      });
      assert.equal(
        gitSync(repo, ["rev-parse", "HEAD"]),
        withForeign,
        "при чужом коммите поверх сведения ветка не откатывается",
      );
      relForeign();

      // 6(б) для копии координатора (restoreReleaseCopyLock — копия координатора чистая)
      rmSync(join(repo, "untracked-note.txt"), { force: true });
      gitSync(repo, ["checkout", "-q", "main"]);
      const origMain = gitSync(repo, ["rev-parse", "HEAD"]);
      gitSync(repo, ["checkout", "-q", "feat"]);
      const featBefore = gitSync(repo, ["rev-parse", "HEAD"]);
      gitSync(repo, ["commit", "-q", "--allow-empty", "-m", "unrecorded trailer"]);
      const coordOwner = `release:${deadInst}:coord1`;
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\nmain\n${origMain}\n${coordOwner}\nreserved\nsync:commit:feat:${featBefore}\n`,
      );
      const restoreErr = await restoreReleaseCopyLock(
        git,
        lockPath,
        coordOwner,
        "main",
        origMain,
        T_RU,
        { repo, gitDir, instanceId: liveInst },
      );
      assert.equal(restoreErr, null);
      assert.equal(gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
      assert.equal(gitSync(repo, ["rev-parse", "feat"]), featBefore, "незаписанный коммит координатора отменён");
    } finally {
      unregisterLiveInstance(liveInst);
    }
  }

  // 6(г): пометки --no-docs и --no-adr (--amend с проиндексированными правками и --allow-empty)
  {
    const { repo } = makeGitFixture("orch-sync-6g-");
    const git = makeMergeGit(repo);
    const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
    const lockPath = join(gitDir, MERGE_LOCK_NAME);
    const deadInst = `orch-${process.pid}-dead6g`;
    const liveInst = `orch-${process.pid}-live6g`;
    registerLiveInstance(liveInst);
    try {
      gitSync(repo, ["checkout", "-q", "-b", "feat"]);
      writeFileSync(join(repo, "code.ts"), "export const a = 1;\n");
      gitSync(repo, ["add", "code.ts"]);
      gitSync(repo, ["commit", "-q", "-m", "feat: code"]);
      const origTip = gitSync(repo, ["rev-parse", "HEAD"]);
      // Проиндексированные правки исполнителя + неотслеживаемый файл
      writeFileSync(join(repo, "staged-wip.ts"), "export const wip = 2;\n");
      gitSync(repo, ["add", "staged-wip.ts"]);
      writeFileSync(join(repo, "untracked.txt"), "keep\n");

      // --amend захватывает проиндексированные правки; reset --soft возвращает их в индекс!
      gitSync(repo, ["commit", "-q", "--amend", "-m", "feat: code", "-m", "Docs-not-needed: test"]);
      assert.notEqual(gitSync(repo, ["rev-parse", "HEAD"]), origTip);
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\nrelease-exec:${deadInst}:doc\n\nsync:commit:feat:${origTip}\n`,
      );
      const rel = await acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${liveInst}:doc`,
        gitDir,
      });
      assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), origTip, "--amend отменён назад к исходной вершине");
      assert.match(
        gitSync(repo, ["diff", "--cached", "--name-only"]),
        /staged-wip\.ts/,
        "проиндексированные правки исполнителя остались в индексе после reset --soft",
      );
      assert.equal(readFileSync(join(repo, "untracked.txt"), "utf8"), "keep\n");
      rel();

      // --allow-empty (для уже опубликованного коммита, --no-adr)
      gitSync(repo, ["reset", "-q", "HEAD", "--", "staged-wip.ts"]);
      gitSync(repo, ["commit", "-q", "--allow-empty", "-m", "adr trailer", "-m", "Adr-not-needed: test"]);
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\n\n\nrelease-exec:${deadInst}:adr\n\nsync:commit:feat:${origTip}\n`,
      );
      const rel2 = await acquireCopyLock(git, repo, lockPath, {
        owner: `release-exec:${liveInst}:adr`,
        gitDir,
      });
      assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), origTip, "пустой коммит --no-adr отменён");
      rel2();
    } finally {
      unregisterLiveInstance(liveInst);
    }
  }

  // 6(а) и 6(д) (включая Заметку архитектора №1: проверка owner в основном пути ДО git-команды!)
  {
    const { root, remote, repo } = makeGitFixture("orch-sync-6ad-");
    gitSync(repo, ["checkout", "-q", "-b", "feat"]);
    writeFileSync(join(repo, "feat.ts"), "export const x = 1;\n");
    gitSync(repo, ["add", "feat.ts"]);
    gitSync(repo, ["commit", "-q", "-m", "feat"]);
    const featSha = gitSync(repo, ["rev-parse", "HEAD"]);

    const other = join(root, "other");
    gitSync(root, ["clone", "-q", remote, other]);
    gitSync(other, ["config", "user.name", "Other"]);
    gitSync(other, ["config", "user.email", "other@example.com"]);
    writeFileSync(join(other, "up.txt"), "up\n");
    gitSync(other, ["add", "up.txt"]);
    gitSync(other, ["commit", "-q", "-m", "upstream"]);
    gitSync(other, ["push", "-q", "origin", "main"]);

    // 6(а): закрытие БД во время git merge и git rebase шага 2 → прерванный конвейер сам возвращает вершину и снимает замок
    for (const [idx, syncMode] of (["merge", "rebase"] as const).entries()) {
      const taskKey = `PLUG-${601 + idx}`;
      const { db, store } = openMigratedDb();
      const instA = createInstanceState(`orch-${process.pid}-6a-${syncMode}`);
      registerLiveInstance(instA.instanceId);
      const del = store.insert({
        taskKey,
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "medium",
        route: "r1",
        preset: "p1",
        provider: "codex",
      });
      store.setThreadInfo(del.id, "thr_exec");
      store.setRoundResult(del.id, {
        branch: "feat",
        sha: featSha,
        commits: 1,
        dirty: false,
        envId: "env_1",
      });
      store.setStatus(del.id, "done");
      const rev = store.insert({
        taskKey,
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "review",
        route: "r1",
        preset: "p1",
        provider: "codex",
        continueFrom: featSha,
      });
      store.setThreadInfo(rev.id, "thr_rev");
      store.setStatus(rev.id, "done");

      const wrappedCmd = {
        run: async (file: string, args: string[], opts?: any) => {
          const res = await REAL_CMD.run(file, args, opts);
          if (file === "git" && args[2] === syncMode) {
            // Симулируем закрытие БД сразу после завершения git merge/rebase (до addReleasePipelineShas)
            db.close();
          }
          return res;
        },
      };
      const { deps } = makeMinimalReleaseDeps(repo, store, {
        instanceState: instA,
        cmd: wrappedCmd,
        sync: syncMode,
      });
      try {
        await assert.rejects(
          runRelease(
            {
              taskKey,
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
          (e: unknown) => isPluginDisposedError(e),
        );
        const lockPath = join(gitSync(repo, ["rev-parse", "--absolute-git-dir"]), MERGE_LOCK_NAME);
        assert.equal(existsSync(lockPath), false, `${syncMode}: замок снят самим прерванным конвейером без БД`);
        assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), featSha, `${syncMode}: прерванный конвейер сам вернул вершину`);
      } finally {
        unregisterLiveInstance(instA.instanceId);
        if (db.open) db.close();
      }
    }

    // 6(д) + Заметка архитектора №1: чужой экземпляр забрал замок ПОКА старый конвейер в основном пути (до git merge)
    // и второй прогон — замок перехвачен перед finally (после git merge) → finally не трогает копию и чужой замок!
    for (const stealPhase of ["main-path", "finally"] as const) {
      const { db: db2, store: store2 } = openMigratedDb();
      const instOld = createInstanceState(`orch-${process.pid}-6d-old-${stealPhase}`);
      const instNew = createInstanceState(`orch-${process.pid}-6d-new-${stealPhase}`);
      registerLiveInstance(instOld.instanceId);
      registerLiveInstance(instNew.instanceId);
      const del2 = store2.insert({
        taskKey: "PLUG-603",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "medium",
        route: "r1",
        preset: "p1",
        provider: "codex",
      });
      store2.setThreadInfo(del2.id, "thr_exec2");
      store2.setRoundResult(del2.id, { branch: "feat", sha: featSha, commits: 1, dirty: false, envId: "env_2" });
      store2.setStatus(del2.id, "done");
      const rev2 = store2.insert({
        taskKey: "PLUG-603",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "review",
        route: "r1",
        preset: "p1",
        provider: "codex",
        continueFrom: featSha,
      });
      store2.setThreadInfo(rev2.id, "thr_rev");
      store2.setStatus(rev2.id, "done");

      const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
      const lockPath = join(gitDir, MERGE_LOCK_NAME);
      let mergeCalledByOld = false;
      let fetchCount = 0;
      const stealCmd = {
        run: async (file: string, args: string[], opts?: any) => {
          if (file === "git" && args[2] === "merge") {
            mergeCalledByOld = true;
          }
          const res = await REAL_CMD.run(file, args, opts);
          if (stealPhase === "main-path" && file === "git" && args.includes("fetch") && args.includes("origin")) {
            fetchCount += 1;
            if (fetchCount === 2) {
              unregisterLiveInstance(instOld.instanceId);
              writeFileSync(
                lockPath,
                `${process.pid}\n${new Date().toISOString()}\n\n\nrelease-exec:${instNew.instanceId}:stolen\n`,
              );
            }
          }
          if (stealPhase === "finally" && file === "git" && args[2] === "merge") {
            unregisterLiveInstance(instOld.instanceId);
            writeFileSync(
              lockPath,
              `${process.pid}\n${new Date().toISOString()}\n\n\nrelease-exec:${instNew.instanceId}:stolen\n`,
            );
            db2.close();
          }
          return res;
        },
      };
      const { deps: deps2 } = makeMinimalReleaseDeps(repo, store2, {
        instanceState: instOld,
        cmd: stealCmd,
        sync: "merge",
      });
      try {
        await assert.rejects(
          runRelease(
            {
              taskKey: "PLUG-603",
              caller: {
                threadId: "thr_coord",
                projectId: "proj_main",
                parentThreadId: null,
                title: "Coord",
                originPluginId: null,
              },
            },
            deps2,
          ),
          (e: unknown) => isPluginDisposedError(e),
        );
        if (stealPhase === "main-path") {
          assert.equal(mergeCalledByOld, false, "старый конвейер НЕ запустил git merge в основном пути после потери замка");
          assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), featSha, "копия не тронута");
        } else {
          assert.equal(mergeCalledByOld, true);
          // В finally старый конвейер НЕ откатывает HEAD (чужой владелец держит замок) и НЕ удаляет чужой замок!
          assert.notEqual(gitSync(repo, ["rev-parse", "HEAD"]), featSha, "finally не сдвинул копию под чужим замком");
          gitSync(repo, ["reset", "-q", "--soft", featSha]);
          gitSync(repo, ["reset", "-q", "HEAD", "--", "up.txt"]);
          rmSync(join(repo, "up.txt"), { force: true });
        }
        assert.equal(
          parseLock(readFileSync(lockPath, "utf8"))?.owner,
          `release-exec:${instNew.instanceId}:stolen`,
          `${stealPhase}: чужой замок нового экземпляра остался на месте`,
        );
        rmSync(lockPath, { force: true });
      } finally {
        unregisterLiveInstance(instOld.instanceId);
        unregisterLiveInstance(instNew.instanceId);
        if (db2.open) db2.close();
      }
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 12: Прерванный `merge` (а, б, в; для текущей и другой ветки `--into`)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.12: прерванный merge — (а) во время git merge, (б) при конфликте, (в) после setMerged — для текущей и другой ветки", async () => {
  for (const mode of ["current", "other"] as const) {
    for (const scenario of ["during-merge", "conflict", "after-setMerged"] as const) {
      const { repo } = makeGitFixture(`orch-merge-12-${mode}-${scenario}-`);
      gitSync(repo, ["checkout", "-q", "-b", "work"]);
      writeFileSync(join(repo, "base.txt"), "base\n");
      gitSync(repo, ["add", "base.txt"]);
      gitSync(repo, ["commit", "-q", "-m", "work base"]);
      const baseWorkSha = gitSync(repo, ["rev-parse", "HEAD"]);

      if (mode === "other") {
        gitSync(repo, ["checkout", "-q", "-b", "target-br"]);
        gitSync(repo, ["checkout", "-q", "work"]);
      }
      const targetBranch = mode === "other" ? "target-br" : "work";

      // Создаём коммит исполнителя в отдельном worktree execWt на ветке exec-br
      const execWt = join(makeTempDir("orch-exec-wt-12-"), "exec");
      gitSync(repo, ["worktree", "add", "-q", "-b", "exec-br", execWt, baseWorkSha]);
      if (scenario === "conflict") {
        writeFileSync(join(execWt, "base.txt"), "executor change\n");
        gitSync(execWt, ["add", "base.txt"]);
      } else {
        writeFileSync(join(execWt, "exec.txt"), "exec\n");
        gitSync(execWt, ["add", "exec.txt"]);
      }
      gitSync(execWt, ["commit", "-q", "-m", "exec commit"]);
      const execSha = gitSync(execWt, ["rev-parse", "HEAD"]);

      if (scenario === "conflict") {
        gitSync(repo, ["checkout", "-q", targetBranch]);
        writeFileSync(join(repo, "base.txt"), "target change\n");
        gitSync(repo, ["add", "base.txt"]);
        gitSync(repo, ["commit", "-q", "-m", "conflicting target"]);
      }
      gitSync(repo, ["checkout", "-q", "work"]);

      const dbPath = join(makeTempDir("orch-m12-db-"), "test.db");
      const db1 = new Database(dbPath);
      for (const sql of MIGRATIONS) db1.exec(sql);
      const store1 = new DelegationStore(db1);
      const row = store1.insert({
        taskKey: "PLUG-12",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "medium",
        route: "r1",
        preset: "p1",
        provider: "codex",
      });
      store1.setThreadInfo(row.id, "thr_exec");
      store1.setRoundResult(row.id, { branch: "exec-br", sha: execSha, commits: 1, dirty: false });
      store1.setStatus(row.id, "done");

      const inst1 = createInstanceState(`orch-${process.pid}-m12-1`);
      registerLiveInstance(inst1.instanceId);
      const gitDir = gitSync(repo, ["rev-parse", "--absolute-git-dir"]);
      const lockPath = join(gitDir, MERGE_LOCK_NAME);

      const deps1: MergeDeps = {
        store: store1,
        bbCli: {
          run: async () => {
            if (scenario === "after-setMerged") {
              db1.close();
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        git: async (r, args, opts) => {
          const res = await REAL_CMD.run("git", ["-C", r, ...args], {
            timeoutMs: opts?.timeoutMs ?? 60_000,
          });
          if (args[0] === "merge" && (scenario === "during-merge" || scenario === "conflict")) {
            // База закрывается, пока git merge шёл / перед --abort
            db1.close();
          }
          return res;
        },
        environment: async (tid) => ({ path: tid === "thr_exec" ? execWt : repo }),
        threads: { send: async () => {} },
        callerIsCoordinator: async () => true,
        delegate: async () => ({ delegationId: 99, threadId: "thr_fix" }),
        instanceId: inst1.instanceId,
        instanceState: inst1,
        t: T_RU,
      };

      try {
        if (scenario === "after-setMerged") {
          const res = await runMerge(
            {
              ref: "PLUG-12",
              into: mode === "other" ? targetBranch : undefined,
              callerThreadId: "thr_coord",
            },
            deps1,
          );
          assert.equal((res as any).mergeStatus, "merged");
        } else {
          await assert.rejects(
            runMerge(
              {
                ref: "PLUG-12",
                into: mode === "other" ? targetBranch : undefined,
                callerThreadId: "thr_coord",
              },
              deps1,
            ),
            (e: unknown) => isPluginDisposedError(e),
          );
        }
      } finally {
        unregisterLiveInstance(inst1.instanceId);
        if (db1.open) db1.close();
      }

      // Во всех случаях замка не осталось!
      assert.equal(existsSync(lockPath), false, `${mode}/${scenario}: lock must be removed`);
      assert.equal(
        existsSync(join(gitDir, "MERGE_HEAD")),
        false,
        `${mode}/${scenario}: no leftover MERGE_HEAD`,
      );

      // Новый экземпляр открывает ту же базу
      const db2 = new Database(dbPath);
      const store2 = new DelegationStore(db2);
      const inst2 = createInstanceState(`orch-${process.pid}-m12-2`);
      registerLiveInstance(inst2.instanceId);
      try {
        const deps2: MergeDeps = {
          store: store2,
          bbCli: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
          git: (r, args, opts) =>
            REAL_CMD.run("git", ["-C", r, ...args], {
              timeoutMs: opts?.timeoutMs ?? 60_000,
            }),
          environment: async (tid) => ({ path: tid === "thr_exec" ? execWt : repo }),
          threads: { send: async () => {} },
          callerIsCoordinator: async () => true,
          delegate: async () => ({ delegationId: 99, threadId: "thr_fix" }),
          instanceId: inst2.instanceId,
          instanceState: inst2,
          t: T_RU,
        };

        if (scenario === "during-merge") {
          const res = await runMerge(
            {
              ref: "PLUG-12",
              into: mode === "other" ? targetBranch : undefined,
              callerThreadId: "thr_coord",
            },
            deps2,
          );
          assert.equal((res as any).mergeStatus, "merged");
          // Ровно один коммит слияния на ветке-приёмнике
          const merges = gitSync(repo, [
            "rev-list",
            "--merges",
            `${baseWorkSha}..${targetBranch}`,
          ])
            .split("\n")
            .filter(Boolean);
          assert.equal(merges.length, 1, `${mode}: expected exactly 1 merge commit`);
        } else if (scenario === "conflict") {
          const res = await runMerge(
            {
              ref: "PLUG-12",
              into: mode === "other" ? targetBranch : undefined,
              callerThreadId: "thr_coord",
            },
            deps2,
          );
          assert.equal((res as any).mergeStatus, "conflict");
          assert.equal(existsSync(lockPath), false);
        } else {
          // after-setMerged: запись merged и коммит целы
          const saved = store2.get(row.id)!;
          assert.equal(saved.merge_status, "merged");
          assert.ok(saved.merged_sha);
        }
      } finally {
        unregisterLiveInstance(inst2.instanceId);
        db2.close();
      }
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 13: Миграция `live-checkout` (§48.5 п.4, §48.2 п.7)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.13: прерванная миграция live-checkout закрывается сама, старая не делает следующий шаг, beginPublish на закрытой БД не оставляет файл", async () => {
  const { root, repo } = makeGitFixture("orch-lc-13-");
  mkdirSync(join(repo, "plugins", "p1"), { recursive: true });
  mkdirSync(join(repo, "plugins", "p2"), { recursive: true });
  writeFileSync(join(repo, "plugins", "p1", "package.json"), JSON.stringify({ name: "p1" }));
  writeFileSync(join(repo, "plugins", "p2", "package.json"), JSON.stringify({ name: "p2" }));
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "add plugins"]);
  gitSync(repo, ["push", "-q", "origin", "main"]);

  const { db, store } = openMigratedDb();
  const liveDir = join(root, "live");
  const { request } = requestLiveCheckout({
    repoRoot: repo,
    projectId: "proj_main",
    targetBranch: "main",
    liveDir,
    store,
  });
  const approved: LiveCheckoutRequest = { ...request, status: "approved" };
  saveLiveCheckoutRequest(store, approved);

  // 1. Старая метка live-checkout:migrating:* с живым pid ни на что не влияет
  store.metaSet(
    `live-checkout:migrating:${canonicalRepoPath(repo)}`,
    JSON.stringify({ pid: process.pid, at: Date.now() }),
  );
  assert.equal(isLiveCheckoutMigrating(store, repo), false);

  // 2. Прерывание после перевода первого из двух плагинов (симулируем смену статуса при перезагрузке)
  const instOld = createInstanceState(`orch-${process.pid}-lc-old`);
  const instNew = createInstanceState(`orch-${process.pid}-lc-new`);
  registerLiveInstance(instOld.instanceId);
  registerLiveInstance(instNew.instanceId);
  const switched: string[] = [];
  const ownerLines: string[] = [];
  let switchedCount = 0;

  try {
    const oldDeps: MigrationDeps = {
      store,
      instanceId: instOld.instanceId,
      instanceState: instOld,
      selfPluginId: "orchestrator",
      listPlugins: async () => [
        { id: "plug-a", rootDir: join(realpathSync(repo), "plugins", "p1"), source: `path:${join(realpathSync(repo), "plugins", "p1")}`, status: "running" },
        { id: "plug-b", rootDir: join(realpathSync(repo), "plugins", "p2"), source: `path:${join(realpathSync(repo), "plugins", "p2")}`, status: "running" },
      ],
      buildPlugin: async () => {},
      switchPlugin: async (id, dir) => {
        switched.push(id);
        switchedCount += 1;
        if (switchedCount === 1) {
          // Имитируем перезагрузку после перевода первого плагина: новый экземпляр разбирает migrating
          // (замок миграции в heldCopyLocks нового экземпляра отсутствует!)
          const res = await resumeLiveCheckout({
            store,
            instanceId: instNew.instanceId,
            instanceState: instNew,
            listPlugins: async () => [
              { id: "plug-a", rootDir: dir, source: `path:${dir}`, status: "running" },
              { id: "plug-b", rootDir: join(realpathSync(repo), "plugins", "p2"), source: `path:${join(realpathSync(repo), "plugins", "p2")}`, status: "running" },
            ],
            writeCheckout: async () => {},
            notifyOwner: async (line) => {
              ownerLines.push(line);
              return true;
            },
          });
          assert.equal(res.length, 1);
          assert.equal(res[0]!.ok, false);
        }
      },
      writeCheckout: async () => {},
      notifyOwner: async (line) => {
        ownerLines.push(line);
        return true;
      },
    };

    await assert.rejects(
      runLiveCheckoutMigration(oldDeps, approved),
      (e: unknown) => isPluginDisposedError(e),
    );
    // Старая миграция НЕ перевела второй плагин plug-b!
    assert.deepEqual(switched, ["plug-a"]);
    assert.equal(getLiveCheckoutRequest(store, approved.id)?.status, "failed");
    assert.equal(isLiveCheckoutMigrating(store, repo), false, "выкладки разрешены без рестарта BB");
    assert.equal(ownerLines.length, 1);
    assert.match(ownerLines[0]!, /прервана перезапуском плагина/);
    assert.match(ownerLines[0]!, /plug-a/);
    assert.match(ownerLines[0]!, /live-checkout setup/);

    // 3. Во время самоперевода: 2-я миграция того же репозитория с другим liveDir → live-checkout-migrating
    const reqSelf: LiveCheckoutRequest = {
      ...approved,
      id: "lc-self-1",
      status: "migrating",
    };
    saveLiveCheckoutRequest(store, reqSelf);
    store.metaSet(
      `live-checkout:inflight:${canonicalRepoPath(repo)}`,
      JSON.stringify({
        requestId: reqSelf.id,
        projectId: "proj_main",
        canonicalRoot: canonicalRepoPath(repo),
        liveDir,
        liveSha: gitSync(repo, ["rev-parse", "HEAD"]),
        switched: [{ id: "plug-a", prevDir: join(realpathSync(repo), "plugins", "p1") }],
        selfId: "orchestrator",
        selfPrev: join(realpathSync(repo), "plugins", "p2"),
        selfNew: join(liveDir, "plugins", "p2"),
        at: 1_000_000,
      }),
    );

    const reqSecond: LiveCheckoutRequest = {
      ...approved,
      id: "lc-second",
      liveDir: join(root, "live-other"),
      status: "approved",
    };
    saveLiveCheckoutRequest(store, reqSecond);
    await assert.rejects(
      runLiveCheckoutMigration(
        {
          store,
          instanceId: instNew.instanceId,
          instanceState: instNew,
          writeCheckout: async () => {},
          notifyOwner: async () => true,
        },
        reqSecond,
      ),
      (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-migrating",
    );

    // 4. Самоперевод: новый экземпляр не из liveDir → до 15 мин ждёт, через 15 мин (подставные часы) откат
    const rolledBack: string[] = [];
    let fakeNow = 1_000_000 + 10 * 60_000;
    const selfResumeDeps = (): MigrationDeps => ({
      store,
      instanceId: instNew.instanceId,
      instanceState: instNew,
      now: () => fakeNow,
      selfPluginId: "orchestrator",
      selfRoot: join(realpathSync(repo), "plugins", "p2"),
      switchPlugin: async (id) => {
        rolledBack.push(id);
      },
      writeCheckout: async () => {},
      notifyOwner: async () => true,
    });
    assert.deepEqual(await resumeLiveCheckout(selfResumeDeps()), [], "на 10-й минуте ещё ждёт");
    fakeNow = 1_000_000 + 15 * 60_000;
    const rolled = await resumeLiveCheckout(selfResumeDeps());
    assert.equal(rolled.length, 1);
    assert.equal(rolled[0]!.ok, false);
    assert.deepEqual(rolledBack, ["plug-a"]);
    assert.equal(getLiveCheckoutRequest(store, reqSelf.id)?.status, "failed");

    // 5. beginPublish на закрытой базе → файла publish-*.lock не осталось
    const { db: closedDb, store: closedStore } = openMigratedDb();
    closedDb.close();
    assert.throws(
      () => beginPublish(closedStore, repo, "rel-closed-db"),
      (e: unknown) => isPluginDisposedError(e),
    );
    const lockDir = join(process.env.HOME!, ".bb", "orchestrator-locks");
    const leftovers = existsSync(lockDir)
      ? execFileSync("ls", [lockDir], { encoding: "utf8" })
          .split("\n")
          .filter((f) => f.includes("rel-closed-db"))
      : [];
    assert.deepEqual(leftovers, [], "publish-*.lock удалён при ошибке на закрытой базе");
  } finally {
    if (existsSync(liveDir)) await chmodRecursive(liveDir, true).catch(() => {});
    unregisterLiveInstance(instOld.instanceId);
    unregisterLiveInstance(instNew.instanceId);
    db.close();
  }
});

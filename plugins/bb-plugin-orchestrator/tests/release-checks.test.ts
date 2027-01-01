import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import {
  MIGRATIONS,
  DelegationStore,
} from "../src/store.js";
import {
  cleanCommandDetail,
  confirmGroupStopped,
  defaultSpawner,
  groupBelongsToCwd,
  groupAlive,
  killGroupOf,
  procStartTime,
  createCommandRunner,
} from "../src/commands.js";
import {
  parseReleaseConfig,
  resolveProject,
} from "../src/release-config.js";
import {
  runRelease,
  runPostPublish,
  pumpReleases,
  selfReloadBlockers,
  canonicalizeFuturePath,
  checksLockEnv,
  isChecksQueueBusy,
  detectChecksCgroup,
  moveToChecksCgroup,
  niceCheckArgv,
  type CheckIsolationDeps,
  type ReleaseDeps,
} from "../src/release.js";
import { OrchestratorError } from "../src/errors.js";
import { acquireCopyLock, MERGE_LOCK_NAME } from "../src/merge.js";
import { parsePolicy } from "../src/policy.js";
import { evaluateServiceWorktreePrunable } from "../src/janitor.js";
import { archiveAndCleanupTaskBranch } from "../src/workgraph.js";
import { createT, T_RU } from "../src/i18n/index.js";
import type { ThreadFacts } from "../src/agent-config.js";

const COORD: ThreadFacts = {
  threadId: "thr_coord",
  parentThreadId: null,
  title: "coord",
  originPluginId: null,
  projectId: "proj_main",
};

function makeRepo(): { repo: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rel-checks-"));
  const remote = join(dir, "remote.git");
  const repo = join(dir, "repo");
  const seed = join(dir, "seed");

  execFileSync("git", ["init", "--bare", remote]);

  execFileSync("git", ["init", seed]);
  execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", seed, "checkout", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# Repo\n");
  execFileSync("git", ["-C", seed, "add", "."]);
  execFileSync("git", ["-C", seed, "commit", "-m", "init"]);
  execFileSync("git", ["-C", seed, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", seed, "push", "origin", "main"]);

  execFileSync("git", ["init", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", repo, "fetch", "origin"]);
  execFileSync("git", ["-C", repo, "checkout", "-b", "feat-x", "origin/main"]);
  writeFileSync(join(repo, "file.txt"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-m", "feat: add file"]);

  return {
    repo,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

const POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
  routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
});

const RELEASE_CFG = JSON.stringify({
  defaults: {
    target: { action: "push", branch: "main" },
    timing: { prepareMinutes: 20, checksMinutes: 10 },
  },
  projects: {
    proj_main: {
      checks: ["echo check1", "echo check2"],
    },
  },
});

function setupHarness(repo: string, overrides: Partial<{
  releaseText: string;
  checks: string[];
  spawn: any;
  killGraceMs: number;
  now: () => number;
}> = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const sent: string[] = [];

  const tip = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const exec = store.insert({
    taskKey: "PLUG-443",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "direct",
    route: "direct",
    preset: "stub",
    provider: "stub",
  });
  store.setThreadInfo(exec.id, "thr_exec");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, {
    branch: "feat-x",
    sha: tip,
    commits: 1,
    dirty: false,
  });

  const rev = store.insert({
    taskKey: "PLUG-443",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "direct",
    preset: "stub",
    provider: "stub",
    continueFrom: tip,
  });
  store.setThreadInfo(rev.id, "thr_rev");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  let nowMs = 100_000;
  const now = overrides.now ?? (() => nowMs);

  const bbCli = {
    run: async (args: string[]) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task: {
              id: "task-1",
              key: args[2] ?? "PLUG-443",
              title: "do x",
              status: "in_review",
            },
            project: { name: "p", linkedBbProjectId: "proj_main" },
            subtasks: [],
            attachments: [],
            comments: [
              {
                kind: "agent",
                threadId: "thr_rev",
                body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
                createdAt: "2026-01-01",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (key.startsWith("thread show")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            thread: {
              parentThreadId: "thr_coord",
              parentNotifications: "auto",
              visibility: "hidden",
            },
          }),
          stderr: "",
        };
      }
      if (key.startsWith("project list")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{
            id: "proj_main",
            sources: [{ type: "local_path", path: repo, isDefault: true }],
          }]),
          stderr: "",
        };
      }
      if (key.startsWith("tasks preset show")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            preset: {
              providerId: "p",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
          stderr: "",
        };
      }
      if (key.startsWith("thread options")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ options: [] }),
          stderr: "",
        };
      }
      if (key.startsWith("tasks dispatch")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ threadId: "thr_audit" }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const threadGet = async ({ threadId }: { threadId: string; include?: string }) => ({
    id: threadId,
    environmentPath: repo,
    environmentBranchName: "feat-x",
    parentThreadId: null,
    ...(threadId === "thr_coord"
      ? {
          projectId: "proj_main",
          environment: {
            id: "env_coord",
            projectId: "proj_main",
            hostId: "host_test",
            path: repo,
            isGitRepo: true,
            status: "ready",
            branchName: "feat-x",
          },
        }
      : {}),
  });
  const deps: ReleaseDeps = {
    store,
    bbCli,
    cmd: {
      run: async (file, args, opts) => {
        try {
          // Honour `stdin`/`env` like the real runner: `check-attr --stdin`
          // and the temporary index (GIT_INDEX_FILE) depend on them.
          const out = execFileSync(file, args, {
            cwd: opts?.cwd ?? repo,
            encoding: "utf8",
            ...(opts?.stdin !== undefined ? { input: opts.stdin } : {}),
            env: opts?.cleanEnv
              ? { ...opts.env }
              : opts?.env
                ? { ...process.env, ...opts.env }
                : process.env,
          });
          return { exitCode: 0, stdout: out, stderr: "" };
        } catch (e: any) {
          return { exitCode: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
        }
      },
    },
    threads: {
      get: threadGet,
      send: async (a: any) => {
        sent.push((a.input[0] as { text: string }).text);
        return {};
      },
      output: async () => null,
      events: { list: async () => [] },
    },
    stepsDeps: {
      store,
      bbCli: bbCli as any,
      policy: () => parsePolicy(POLICY).policy,
      threads: {
        get: threadGet,
        spawn: async () => ({ id: "thr_audit" }),
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "host_test",
    },
    localHostId: async () => "host_test",
    loadPolicy: async () => parsePolicy(POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(overrides.releaseText ?? RELEASE_CFG),
    probes: {
      delegationByThreadId: (id: string) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) =>
        id === "thr_coord" ? "orchestrator" : undefined,
    },
    hooksDir: () => join(repo, ".hooks"),
    packetDir: () => join(repo, ".packets"),
    enqueue: async (fn) => fn(),
    now,
    spawn: overrides.spawn,
    killGraceMs: overrides.killGraceMs ?? 100,
  };
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).cmd = deps.cmd;
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).localHostId = deps.localHostId;

  return { deps, store, sent, db, exec, rev, setNow: (t: number) => { nowMs = t; } };
}

function sigtermProofCheck(repo: string): string {
  const ready = join(repo, "..", "sigterm-ready");
  return `node -e 'process.on("SIGTERM",()=>{});require("fs").writeFileSync("${ready}","1");setInterval(()=>{},1000)' & while [ ! -f "${ready}" ]; do sleep 0.01; done; exit 0`;
}

function insertTestRelease(
  store: DelegationStore,
  repo: string,
  overrides: Record<string, unknown> = {},
) {
  const input: Record<string, unknown> = {
    taskKey: "PLUG-T",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
    settingsProjectId: "proj_main",
    repoRoot: repo,
    worktreePath: repo,
  };
  return store.insertRelease({ ...input, ...overrides } as never);
}

function addRunningCheck(
  store: DelegationStore,
  releaseId: number,
  cwd: string,
  at = 1000,
) {
  const trans = store.transitionReleaseStage(
    releaseId,
    "checks",
    "1/1 npm test",
    at,
  );
  assert.equal(trans.ok, true);
  const row = store.startCheckCommandRun(
    releaseId,
    trans.stageVersion,
    {
      source: "check",
      runKey: `${releaseId}:check:1`,
      name: "check 1/1",
      argv: ["/bin/sh", "-c", "npm test"],
      cwd,
      timeoutSec: 60,
    },
    at,
  );
  assert.ok(row);
  return { trans, row: row! };
}

test("PLUG-443 1: нижняя граница prepareMinutes ≥ checksMinutes + 5 и предупреждение rel.prepareFloor", () => {
  const cfg = JSON.stringify({
    defaults: {
      timing: { prepareMinutes: 20, checksMinutes: 25 },
    },
  });
  const loaded = parseReleaseConfig(cfg);
  assert.equal(loaded.warnings.length, 1);
  assert.equal(loaded.warnings[0].path, "defaults.timing.prepareMinutes");
  assert.match(loaded.warnings[0].message, /20.*25.*30/);

  const resolved = resolveProject(loaded.config!, "any");
  assert.equal(resolved.timing.checksMinutes, 25);
  assert.equal(resolved.timing.prepareMinutes, 20);
});

test("PLUG-443 2: новая запись выкладки сразу создаётся с stage = 'precheck', stage_at = created_at, stage_version = 1", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    assert.equal(res.ok, true);
    const rel = store.getRelease(res.releaseId)!;
    assert.equal(rel.status, "auditing");
    assert.equal(rel.stage, "audit-dispatch");
    assert.equal(rel.stage_version, 8); // precheck(1) -> sync(2) -> docs-gate(3) -> checks(4,5) -> docs-trailer(6) -> scan(7) -> audit-dispatch(8)
    assert.ok(rel.stage_version! >= 1);
  } finally {
    cleanup();
  }
});

test("PLUG-443 3: atomic worktree reservation prevents parallel release or reuse until terminal and stopped", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    assert.equal(res.ok, true);

    // Try starting another release on the same worktree while first is in auditing
    assert.throws(
      () =>
        store.insertRelease({
          taskKey: "PLUG-OTHER",
          projectId: "proj_main",
          coordinatorThreadId: "thr_coord",
          repoPath: repo,
          branch: "feat-x",
          targetAction: "push",
          targetBranch: "main",
          worktreePath: repo,
        }),
      (e: any) => {
        assert.equal(e.code, "release-worktree-busy");
        assert.match(e.message, /уже занята/);
        return true;
      },
    );
  } finally {
    cleanup();
  }
});

test("PLUG-443 4: checks use direct detached /bin/sh spawn without a shell wrapper", async () => {
  const spawned = defaultSpawner({
    argv: ["/bin/sh", "-c", "printf direct-ok"],
    cwd: process.cwd(),
    env: {},
    resolveOnExit: true,
  });
  const res = await spawned.done;
  assert.equal(res.code, 0);
  assert.match(res.output, /direct-ok/);
  assert.equal(spawned.pgid, spawned.pid);
});

test("PLUG-443 5: cleanCommandDetail truncates to 120 and masks secrets", () => {
  const longCmd = "npm test --token=aaaaaaaaaaaa " + "x".repeat(200);
  const cleaned = cleanCommandDetail(longCmd);
  assert.ok(cleaned.length <= 120);
  assert.ok(!cleaned.includes("aaaaaaaaaaaa"));
  assert.ok(cleaned.includes("token=***"));
});

test("PLUG-443 6: groupBelongsToCwd detects current process working directory", async () => {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
  const myPgid = parseInt(after[2], 10);
  assert.equal(await groupBelongsToCwd(myPgid, process.cwd()), true);
  assert.equal(await groupBelongsToCwd(myPgid, "/nonexistent/foreign/path/xyz"), false);
});

test("PLUG-443 7: confirmGroupStopped does not signal recycled PGID not belonging to cwd", async () => {
  const killed: [number, string][] = [];
  const stopped = await confirmGroupStopped(
    999999, // non-existent or foreign
    null,
    null,
    "/some/cwd",
    {
      alive: () => true, // simulates OS recycled alive PGID
      killGroup: (pgid, sig) => killed.push([pgid, sig]),
      procStart: () => null,
      groupBelongsToCwd: () => false, // does NOT belong to cwd!
      sleep: async () => {},
      killGraceMs: 1,
      sameProcess: false,
    },
  );
  assert.equal(stopped, true);
  assert.equal(killed.length, 0); // No signals sent!
});

test("PLUG-443 8: confirmGroupStopped sends SIGTERM -> SIGKILL if group belongs to cwd", async () => {
  const killed: [number, string][] = [];
  let aliveCount = 2;
  const stopped = await confirmGroupStopped(
    12345,
    null,
    null,
    "/target/cwd",
    {
      alive: () => aliveCount > 0,
      killGroup: (pgid, sig) => {
        killed.push([pgid, sig]);
        aliveCount--;
      },
      procStart: () => null,
      groupBelongsToCwd: () => true,
      sleep: async () => {},
      killGraceMs: 1,
    },
  );
  assert.equal(stopped, true);
  assert.deepEqual(killed, [
    [12345, "SIGTERM"],
    [12345, "SIGKILL"],
  ]);
});

test("PLUG-443 9: watchdog timeout for stage = 'checks' is checksMinutes + 5 min, names stage and last_output_line", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store, sent, setNow } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 30, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: ["sleep 1000"] },
      },
    }),
  });

  try {
    let checkStartedResolve: () => void;
    const checkStartedPromise = new Promise<void>((r) => { checkStartedResolve = r; });
    let outputSeenResolve: () => void;
    const outputSeenPromise = new Promise<void>((r) => { outputSeenResolve = r; });

    deps.spawn = (spec) => {
      const child = defaultSpawner({
        ...spec,
        argv: ["node", "-e", "console.log('line 1: initializing'); setInterval(()=>{}, 1000)"],
        onOutput: (chunk, stream) => {
          spec.onOutput?.(chunk, stream);
          outputSeenResolve();
        },
      });
      checkStartedResolve();
      return child;
    };

    setNow(1_000_000);
    const releasePromise = runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    releasePromise.catch(() => {});
    await checkStartedPromise;
    await outputSeenPromise;

    const rel = store.releasesByStatuses(["auditing"])[0];
    assert.ok(rel);
    assert.equal(rel.stage, "checks");
    assert.ok(rel.stage_detail?.includes("sleep 1000"));

    // Advance time by 14 minutes (less than checksMinutes(10) + 5 = 15 min)
    setNow(1_000_000 + 14 * 60_000);
    const p1 = await pumpReleases(deps);
    assert.equal(p1.failed, 0);
    assert.equal(store.getRelease(rel.id)!.status, "auditing");

    // Advance time by 16 minutes (exceeds 15 min)
    setNow(1_000_000 + 16 * 60_000);
    const p2 = await pumpReleases(deps);
    assert.equal(p2.failed, 1);

    const relAfter = store.getRelease(rel.id)!;
    assert.equal(relAfter.status, "failed");
    assert.match(relAfter.error!, /выкладка остановилась до раздачи аудита: шаг «проверка проекта 1\/1: sleep 1000», без движения 16 мин/);
    assert.match(relAfter.error!, /последняя строка вывода: «line 1: initializing»/);
    assert.match(sent[sent.length - 1], /остановлена до раздачи аудита на шаге «проверка проекта 1\/1: sleep 1000» \(16 мин без движения\)/);
    assert.match(sent[sent.length - 1], /последняя строка вывода: «line 1: initializing»/);

    // Release promise should reject with the watchdog error without overwriting it
    await assert.rejects(
      releasePromise,
      (e: any) => {
        assert.equal(e.code, "release-refused");
        assert.equal(e.message, relAfter.error);
        return true;
      },
    );
  } finally {
    cleanup();
  }
});

test("PLUG-443 10: check timeout terminates the real process tree and records command_runs.timeout", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 1_000_000;
  const check = 'sleep 1000 & node -e "setInterval(()=>{},1000)"';
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 30, checksMinutes: 1 },
      },
      projects: {
        proj_main: { checks: [check] },
      },
    }),
    now: () => nowMs,
    killGraceMs: 50,
  });

  try {
    let pgid = -1;
    deps.spawn = (spec) => {
      const child = defaultSpawner(spec);
      pgid = child.pgid;
      return child;
    };
    deps.checkTimeoutMs = 50;

    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      (e: any) => {
        assert.equal(e.code, "release-refused");
        assert.match(e.message, /не уложилась в 1 мин/);
        return true;
      },
    );

    const rel = store.releasesByStatuses(["failed"])[0]!;
    const runRow = store.commandRunByKey(`${rel.id}:check:1`)!;
    assert.equal(runRow.status, "timeout");
    assert.ok(pgid > 0);
    assert.equal(groupAlive(pgid), false);
  } finally {
    cleanup();
  }
});

test("PLUG-443 11: recover marks release failed with restart duration on uncompleted checks", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    const rel = store.insertRelease({
      taskKey: "PLUG-443",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: repo,
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
      worktreePath: repo,
    });
    const trans = store.transitionReleaseStage(rel.id, "checks", "1/1 npm test");
    const runRow = store.startCheckCommandRun(
      rel.id,
      trans.stageVersion,
      {
        source: "check",
        runKey: `${rel.id}:check:1`,
        name: "check 1/1",
        argv: ["npm", "test"],
        cwd: repo,
      },
      1000,
    );
    assert.ok(runRow);
    store.attachCheckProcess(rel.id, trans.stageVersion, runRow.id, 9999, 9999, "start");

    const runner = createCommandRunner({
      store,
      maxConcurrent: () => 1,
      alive: () => false,
      groupBelongsToCwd: () => false,
    });

    await runner.recover();

    const relAfter = store.getRelease(rel.id)!;
    assert.equal(relAfter.status, "failed");
    assert.match(relAfter.error!, /прервана перезапуском плагина/);
    assert.equal(relAfter.worktree_path, null); // cleared!
    const cr = store.commandRunByKey(`${rel.id}:check:1`)!;
    assert.equal(cr.status, "interrupted");
  } finally {
    cleanup();
  }
});


test("PLUG-443 13: janitor keeps a release copy while its check run is still running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rel-checks-janitor-"));
  try {
    const wt = join(dir, "wt", "release", "PLUG-443");
    mkdirSync(wt, { recursive: true });
    const db = new Database(":memory:");
    for (const migration of MIGRATIONS) db.exec(migration);
    const store = new DelegationStore(db);
    const rel = store.insertRelease({
      taskKey: "PLUG-443",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: wt,
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
      worktreePath: wt,
    });
    const trans = store.transitionReleaseStage(rel.id, "checks", "1/1 npm test");
    const row = store.startCheckCommandRun(
      rel.id,
      trans.stageVersion,
      {
        source: "check",
        runKey: `${rel.id}:check:1`,
        name: "check 1/1",
        argv: ["/bin/sh", "-c", "npm test"],
        cwd: wt,
      },
      1000,
    );
    assert.ok(row);

    const evalRes = await evaluateServiceWorktreePrunable(
      wt,
      {
        store,
        cmd: (async () => ({ exitCode: 0, stdout: "", stderr: "" })) as any,
        now: () => 2000,
      },
      0,
    );
    assert.equal(evalRes.prunable, false);
    assert.equal(evalRes.reason, "check-running");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PLUG-443 12: pre-spawn audit binding rolls back when watchdog fired before dispatch", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    const origBind = store.insertReleaseAuditBinding.bind(store);
    store.insertReleaseAuditBinding = ((releaseId: number, input: any, binding: any) => {
      // Сторож успел до до-spawn транзакции: транзакция обязана откатиться,
      // поэтому ни раздачи, ни треда аудита не появляется.
      store.failReleaseIfAuditing(releaseId, "watchdog timeout occurred");
      return origBind(releaseId, input, binding);
    }) as typeof store.insertReleaseAuditBinding;

    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      (e: any) => {
        assert.equal(e.code, "release-refused");
        assert.match(e.message, /watchdog timeout occurred/);
        return true;
      },
    );

    assert.equal(
      store.latestDelegationByTaskAndLevel("PLUG-443", "release-audit"),
      undefined,
    );
    const rel = store.getRelease(1)!;
    assert.equal(rel.audit_delegation_id, null);
    assert.equal(rel.error, "watchdog timeout occurred");
  } finally {
    cleanup();
  }
});

test("PLUG-443 14: checksMinutes > prepareMinutes — сторож разделяет checks и следующий шаг", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 1_000_000;
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 20, checksMinutes: 25 },
      },
    }),
    now: () => nowMs,
  });

  try {
    const rel = insertTestRelease(store, repo, {
      taskKey: "PLUG-T1",
      now: nowMs,
    });
    store.transitionReleaseStage(rel.id, "checks", "1/1 npm test", nowMs);

    nowMs += 29 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 0);
    assert.equal(store.getRelease(rel.id)!.status, "auditing");

    // Конец проверки — новый шаг с новым stage_at: prepareMinutes считается
    // заново от этого момента, а не от начала checks.
    store.transitionReleaseStage(rel.id, "scan", null, nowMs);
    const scanStartedAt = nowMs;
    assert.equal(store.getRelease(rel.id)!.stage_at, scanStartedAt);

    nowMs += 19 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 0);
    assert.equal(store.getRelease(rel.id)!.status, "auditing");

    nowMs += 2 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 1);
    assert.match(store.getRelease(rel.id)!.error!, /машинный скан/);
    assert.match(store.getRelease(rel.id)!.error!, /без движения 21 мин/);
  } finally {
    cleanup();
  }
});

test("PLUG-443 15: docs-trailer с --no-docs и зависший precheck используют prepareMinutes", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 2_000_000;
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 20, checksMinutes: 25 },
      },
    }),
    now: () => nowMs,
  });

  try {
    const relDocs = insertTestRelease(store, repo, {
      taskKey: "PLUG-DT",
      targetBranch: "main-docs",
      worktreePath: `${repo}-docs`,
      noDocsReason: "только конфиг",
      now: nowMs,
    });
    store.transitionReleaseStage(relDocs.id, "docs-trailer", null, nowMs);
    const relPre = insertTestRelease(store, repo, {
      taskKey: "PLUG-PC",
      targetBranch: "main-pre",
      worktreePath: `${repo}-pre`,
      now: nowMs,
    });

    nowMs += 19 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 0);
    assert.equal(store.getRelease(relDocs.id)!.status, "auditing");
    assert.equal(store.getRelease(relPre.id)!.status, "auditing");

    nowMs += 2 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 2);
    assert.match(
      store.getRelease(relDocs.id)!.error!,
      /подпись Docs-not-needed/,
    );
    assert.match(
      store.getRelease(relPre.id)!.error!,
      /проверки перед выкладкой/,
    );
  } finally {
    cleanup();
  }
});

test("PLUG-443 16: legacy stage IS NULL считается от created_at с именем «неизвестен»", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 3_000_000;
  const { deps, store, db } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 20, checksMinutes: 25 },
      },
    }),
    now: () => nowMs,
  });

  try {
    const rel = insertTestRelease(store, repo, {
      taskKey: "PLUG-LG",
      now: nowMs,
    });
    db.prepare(
      `UPDATE releases
       SET stage = NULL, stage_detail = NULL, stage_at = NULL,
           stage_version = NULL, created_at = ?
       WHERE id = ?`,
    ).run(nowMs, rel.id);

    nowMs += 29 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 0);
    assert.equal(store.getRelease(rel.id)!.status, "auditing");

    nowMs += 2 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 1);
    const error = store.getRelease(rel.id)!.error!;
    assert.match(error, /неизвестен \(выкладка до PLUG-443\)/);
    assert.match(error, /без движения 31 мин/);
  } finally {
    cleanup();
  }
});

test("PLUG-443 17: четыре гонки опоздавшего сторожа не перезаписывают свежее состояние", () => {
  const { repo, cleanup } = makeRepo();
  const { store } = setupHarness(repo);
  const build = (r: any) => ({
    error: `watchdog for ${r.id}`,
    notice: { kind: "failed", text: "watchdog" },
  });

  try {
    const relFail = insertTestRelease(store, repo, {
      taskKey: "PLUG-W1",
      targetBranch: "main-w1",
      worktreePath: `${repo}-w1`,
    });
    const failTrans = store.transitionReleaseStage(
      relFail.id,
      "checks",
      "1/1 npm test",
      1000,
    );
    store.failReleaseIfAuditing(relFail.id, "pipeline refusal");
    assert.equal(
      store.transitionReleaseWatchdog(
        relFail.id,
        failTrans.stageVersion,
        build,
      ).ok,
      false,
    );
    assert.equal(store.getRelease(relFail.id)!.error, "pipeline refusal");

    const relChecks = insertTestRelease(store, repo, {
      taskKey: "PLUG-W2",
      targetBranch: "main-w2",
      worktreePath: `${repo}-w2`,
    });
    const check1 = store.transitionReleaseStage(
      relChecks.id,
      "checks",
      "1/2 first",
      2000,
    );
    const check2 = store.transitionReleaseStage(
      relChecks.id,
      "checks",
      "2/2 second",
      2000,
    );
    assert.equal(store.getRelease(relChecks.id)!.stage_at, 2000);
    assert.equal(
      store.transitionReleaseWatchdog(
        relChecks.id,
        check1.stageVersion,
        build,
      ).ok,
      false,
    );
    assert.equal(store.getRelease(relChecks.id)!.status, "auditing");
    assert.equal(
      store.getRelease(relChecks.id)!.stage_detail,
      "2/2 second",
    );

    store.transitionReleaseStage(relChecks.id, "scan", null, 2000);
    assert.equal(
      store.transitionReleaseWatchdog(
        relChecks.id,
        check2.stageVersion,
        build,
      ).ok,
      false,
    );
    assert.equal(store.getRelease(relChecks.id)!.status, "auditing");
    assert.equal(store.getRelease(relChecks.id)!.stage, "scan");

    const relAudit = insertTestRelease(store, repo, {
      taskKey: "PLUG-W3",
      targetBranch: "main-w3",
      worktreePath: `${repo}-w3`,
    });
    const scan = store.transitionReleaseStage(relAudit.id, "scan", null, 3000);
    assert.equal(
      store.setReleaseAuditDelegationIfAuditing(relAudit.id, 999),
      true,
    );
    assert.equal(
      store.transitionReleaseWatchdog(relAudit.id, scan.stageVersion, build).ok,
      false,
    );
    assert.equal(store.getRelease(relAudit.id)!.status, "auditing");
  } finally {
    cleanup();
  }
});

test("PLUG-443 18: повтор в окне завершения проверок получает rel.checksPending раньше worktreeBusy", () => {
  const { repo, cleanup } = makeRepo();
  const { store } = setupHarness(repo);
  try {
    const rel = insertTestRelease(store, repo, { taskKey: "PLUG-B1" });
    const { row } = addRunningCheck(store, rel.id, repo);
    store.failReleaseIfAuditing(rel.id, "primary failure");
    assert.equal(store.getRelease(rel.id)!.status, "failed");
    assert.notEqual(store.getRelease(rel.id)!.worktree_path, null);

    assert.throws(
      () => insertTestRelease(store, repo, { taskKey: "PLUG-B2" }),
      (e: any) => {
        assert.match(e.message, /ещё завершаются проверки выкладки/);
        assert.doesNotMatch(e.message, /уже занята/);
        return true;
      },
    );

    store.interruptCommandRun(row.id, 2000);
    store.clearReleaseWorktreePath(rel.id);
    const retry = insertTestRelease(store, repo, { taskKey: "PLUG-B2" });
    assert.ok(retry.id > 0);
  } finally {
    cleanup();
  }
});

test("PLUG-443 19: confirmGroupStopped=false оставляет check running и копию зарезервированной", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: ["echo ok"] },
      },
    }),
  });

  try {
    const signals: string[] = [];
    deps.spawn = () => ({
      pid: 0,
      pgid: 424242,
      done: Promise.resolve({
        code: 0,
        signal: null,
        output: "ok",
        stdout: "ok",
        stderr: "",
      }),
      killGroup: () => {},
    });
    deps.alive = () => true;
    deps.groupBelongsToCwd = async () => true;
    deps.killGroup = (_pgid, signal) => {
      signals.push(signal);
    };
    deps.sleep = async () => {};

    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      /оставила процессы/,
    );

    const rel = store.releasesByStatuses(["failed"])[0]!;
    const runRow = store.commandRunByKey(`${rel.id}:check:1`)!;
    assert.equal(runRow.status, "running");
    assert.notEqual(rel.worktree_path, null);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  } finally {
    cleanup();
  }
});

test("PLUG-443 20: фон держит stdout после exit 0 — шаг возвращается, фон остановлен, warn записан", async () => {
  const { repo, cleanup } = makeRepo();
  const check = "node -e 'setInterval(()=>{},1000)' & exit 0";
  const { deps } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: [check] },
      },
    }),
    killGraceMs: 80,
  });

  try {
    const warnings: string[] = [];
    let pgid = -1;
    deps.log = {
      warn: (m) => {
        warnings.push(m);
      },
    };
    deps.spawn = (spec) => {
      const child = defaultSpawner({ ...spec, closeOutputDelayMs: 40 });
      pgid = child.pgid;
      return child;
    };

    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    assert.equal(res.ok, true);
    assert.ok(pgid > 0);
    assert.equal(groupAlive(pgid), false);
    assert.ok(
      warnings.some((m) => /оставила процессы/.test(m)),
      `нет rel.procLeftoverWarn: ${warnings.join(" | ")}`,
    );
  } finally {
    cleanup();
  }
});

test("PLUG-443 21: окно SIGTERM→SIGKILL держит повтор и копию закрытыми, затем разрешает повтор", async () => {
  const { repo, cleanup } = makeRepo();
  const check =
    "node -e 'process.on(\"SIGTERM\",()=>{});setInterval(()=>{},1000)' & exit 1";
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: [check] },
      },
    }),
    killGraceMs: 300,
  });

  try {
    let pgid = -1;
    let termSeenResolve!: () => void;
    const termSeen = new Promise<void>((resolve) => {
      termSeenResolve = resolve;
    });
    deps.spawn = (spec) => {
      const child = defaultSpawner({ ...spec, closeOutputDelayMs: 30 });
      pgid = child.pgid;
      return child;
    };
    deps.killGroup = (target, signal) => {
      if (signal === "SIGTERM") termSeenResolve();
      killGroupOf(target, signal);
    };

    const releasePromise = runRelease(
      { taskKey: "PLUG-443", caller: COORD },
      deps,
    );
    releasePromise.catch(() => {});
    await termSeen;

    const during = store.releasesByStatuses(["auditing"])[0]!;
    const runDuring = store.commandRunByKey(`${during.id}:check:1`)!;
    assert.equal(runDuring.status, "running");
    assert.notEqual(during.worktree_path, null);
    assert.throws(() =>
      insertTestRelease(store, repo, { taskKey: "PLUG-R2" }),
    );

    await assert.rejects(releasePromise, /проверка проекта упала/);
    const after = store.getRelease(during.id)!;
    const runAfter = store.commandRunByKey(`${during.id}:check:1`)!;
    assert.equal(runAfter.status, "failed");
    assert.equal(after.worktree_path, null);
    assert.ok(pgid > 0);
    assert.equal(groupAlive(pgid), false);

    const retry = insertTestRelease(store, repo, { taskKey: "PLUG-R2" });
    assert.ok(retry.id > 0);
  } finally {
    cleanup();
  }
});

test("PLUG-443 22: штатный stopAll сам фиксирует перезапуск и не ждёт сторож", async () => {
  const { repo, cleanup } = makeRepo();
  const { store } = setupHarness(repo);
  try {
    const rel = insertTestRelease(store, repo, { taskKey: "PLUG-S1" });
    const { trans, row } = addRunningCheck(store, rel.id, repo);
    store.attachCheckProcess(rel.id, trans.stageVersion, row.id, 9999, 9999, "start");
    const signals: string[] = [];
    const runner = createCommandRunner({
      store,
      maxConcurrent: () => 1,
      alive: () => false,
      killGroup: (_pgid, signal) => {
        signals.push(signal);
      },
      groupBelongsToCwd: () => false,
      sleep: async () => {},
    });

    await runner.stopAll();

    assert.equal(runner.isStopped(), true);
    const relAfter = store.getRelease(rel.id)!;
    assert.equal(relAfter.status, "failed");
    assert.match(relAfter.error!, /прервана перезапуском плагина/);
    assert.equal(relAfter.worktree_path, null);
    assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
    assert.deepEqual(signals, []);
  } finally {
    cleanup();
  }
});

test("PLUG-443 23: recover не перезаписывает причину, уже сохранённую сторожем", async () => {
  const { repo, cleanup } = makeRepo();
  const { store } = setupHarness(repo);
  try {
    const rel = insertTestRelease(store, repo, { taskKey: "PLUG-RV" });
    const { trans, row } = addRunningCheck(store, rel.id, repo);
    store.attachCheckProcess(rel.id, trans.stageVersion, row.id, 9999, 9999, "start");
    const watchdog = store.transitionReleaseWatchdog(
      rel.id,
      trans.stageVersion,
      () => ({
        error: "watchdog cause",
        notice: { kind: "failed", text: "watchdog cause" },
      }),
    );
    assert.equal(watchdog.ok, true);

    const runner = createCommandRunner({
      store,
      maxConcurrent: () => 1,
      alive: () => false,
      groupBelongsToCwd: () => false,
      sleep: async () => {},
    });
    await runner.recover();

    assert.equal(store.getRelease(rel.id)!.error, "watchdog cause");
    assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
    assert.equal(store.getRelease(rel.id)!.worktree_path, null);
  } finally {
    cleanup();
  }
});

test("PLUG-443 24: dequeue не удаляет release-копию, пока её check ещё running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rel-checks-wg-"));
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  const store = new DelegationStore(db);
  try {
    const wt = join(dir, "wt", "release", "PLUG-WG");
    mkdirSync(wt, { recursive: true });
    const canonicalWt = await canonicalizeFuturePath(wt);
    const rel = insertTestRelease(store, dir, {
      taskKey: "PLUG-WG",
      worktreePath: canonicalWt,
    });
    const { row } = addRunningCheck(store, rel.id, canonicalWt);
    const calls: string[] = [];
    const cmd = {
      run: async (_file: string, args: string[]) => {
        calls.push(args.join(" "));
        if (args[0] === "rev-parse") {
          return { exitCode: 1, stdout: "", stderr: "missing" };
        }
        if (args[0] === "ls-remote") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    await archiveAndCleanupTaskBranch(
      cmd as never,
      dir,
      "bb/wg",
      "PLUG-WG",
      store,
    );
    assert.equal(
      calls.some((c) => c.includes("worktree remove --force wt/release/PLUG-WG")),
      false,
    );

    store.interruptCommandRun(row.id, 2000);
    await archiveAndCleanupTaskBranch(
      cmd as never,
      dir,
      "bb/wg",
      "PLUG-WG",
      store,
    );
    assert.equal(
      calls.some((c) => c.includes("worktree remove --force wt/release/PLUG-WG")),
      true,
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PLUG-443 25 (r34.72 / PLUG-595): running source=check блокирует самоперезагрузку orchestrator", async () => {
  const { repo, cleanup } = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "rel-checks-pp-"));
  try {
    const remote = execFileSync(
      "git",
      ["-C", repo, "remote", "get-url", "origin"],
      { encoding: "utf8" },
    ).trim();
    execFileSync("git", [
      "--git-dir",
      remote,
      "symbolic-ref",
      "HEAD",
      "refs/heads/main",
    ]);
    const copy = join(dir, "copy");
    const work = join(dir, "work");
    execFileSync("git", ["clone", "-q", remote, copy]);
    execFileSync("git", ["clone", "-q", remote, work]);
    execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"]);
    mkdirSync(join(work, "plugins", "bb-plugin-orchestrator", "src"), {
      recursive: true,
    });
    writeFileSync(
      join(work, "plugins", "bb-plugin-orchestrator", "src", "x.ts"),
      "export const x = 1;\n",
    );
    execFileSync("git", ["-C", work, "add", "."]);
    execFileSync("git", ["-C", work, "commit", "-q", "-m", "feat: orchestrator change"]);
    execFileSync("git", ["-C", work, "push", "-q", "origin", "main"]);
    const newSha = execFileSync(
      "git",
      ["-C", work, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();

    const { deps, store } = setupHarness(repo);
    const relCheck = insertTestRelease(store, repo, {
      taskKey: "PLUG-C",
      targetBranch: "main-check",
      worktreePath: `${repo}-check`,
    });
    addRunningCheck(store, relCheck.id, repo);

    const releaseText = JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: {
        proj_main: {
          postPublish: {
            checkout: copy,
            branch: "main",
            on: "published",
            reloadPlugins: true,
          },
        },
      },
    });
    deps.loadReleaseConfig = () => parseReleaseConfig(releaseText);
    const baseRun = deps.bbCli.run;
    deps.bbCli.run = async (args: string[]) => {
      const key = args.join(" ");
      if (key === "plugin list --json") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "orchestrator",
              rootDir: join(copy, "plugins", "bb-plugin-orchestrator"),
            },
          ]),
          stderr: "",
        };
      }
      if (key === "provider list --json") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      return baseRun(args);
    };

    const row = {
      id: 77,
      task_key: "PLUG-PP",
      project_id: "proj_main",
      repo_path: work,
      repo_root: work,
      settings_project_id: "proj_main",
      target_action: "push",
      target_branch: "main",
      branch: "main",
      head_sha: newSha,
      published_sha: newSha,
      remote_base_sha: null,
      kb_note: null,
    } as never;
    const res = await runPostPublish(deps, row, "release.published");

    assert.equal(res.done, true);
    assert.ok(res.selfReload, `нет selfReload: ${res.summary ?? "no summary"}`);
    // §48.3 п.2: pp.selfReloading убран из итога postPublish.
    assert.doesNotMatch(res.summary ?? "", /перезагружается автоматизацией/);
    // §48.3 п.1: running source=check блокирует самоперезагрузку (selfReloadBlockers непуст).
    const blockers = selfReloadBlockers(deps);
    assert.equal(blockers.blocked, true);
    assert.ok(blockers.labels.includes("PLUG-C"), `expected PLUG-C in blockers: ${blockers.formatted}`);
    assert.equal(
      store.commandRunByKey(`${relCheck.id}:check:1`)!.status,
      "running",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    cleanup();
  }
});

test("PLUG-443 26: --no-docs переводит конвейер в docs-trailer со свежим stage_at и пишет трейлер", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 4_000_000;
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: ["echo ok"] },
      },
    }),
    now: () => nowMs,
  });

  try {
    const transitions: { stage: string; at: number | undefined }[] = [];
    const origTransition = store.transitionReleaseStage.bind(store);
    store.transitionReleaseStage = ((id, stage, detail, at) => {
      const res = origTransition(id, stage, detail, at);
      if (res.ok) transitions.push({ stage, at });
      return res;
    }) as typeof store.transitionReleaseStage;
    deps.spawn = (spec) => {
      nowMs += 31 * 60_000;
      return defaultSpawner(spec);
    };

    const res = await runRelease(
      { taskKey: "PLUG-443", caller: COORD, noDocs: "только конфиг" },
      deps,
    );
    assert.equal(res.ok, true);

    const checkStage = transitions.find((x) => x.stage === "checks")!;
    const trailerStage = transitions.find((x) => x.stage === "docs-trailer")!;
    assert.ok(trailerStage.at! > checkStage.at!);
    assert.equal(trailerStage.at, nowMs);
    const subject = execFileSync(
      "git",
      ["-C", repo, "log", "-1", "--format=%B"],
      { encoding: "utf8" },
    );
    assert.match(subject, /^Docs-not-needed:\s*только конфиг/m);
  } finally {
    cleanup();
  }
});

test("PLUG-443 27: отказ сторожа держит повтор закрытым через окно SIGTERM→SIGKILL", async () => {
  const { repo, cleanup } = makeRepo();
  let nowMs = 5_000_000;
  const { deps, store, sent } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
    }),
    now: () => nowMs,
    killGraceMs: 250,
  });

  try {
    const check =
      "node -e 'process.on(\"SIGTERM\",()=>{});setInterval(()=>{},1000)' & exit 0";
    const child = defaultSpawner({
      argv: ["/bin/sh", "-c", check],
      cwd: repo,
      env: {},
      resolveOnExit: true,
      closeOutputDelayMs: 20,
    });
    const leaderStart = procStartTime(child.pid);
    for (let i = 0; i < 100 && procStartTime(child.pid) !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(procStartTime(child.pid), null, "лидер не вышел");

    const rel = insertTestRelease(store, repo, {
      taskKey: "PLUG-WD",
      now: nowMs,
    });
    const { row } = addRunningCheck(store, rel.id, repo, nowMs);
    store.attachCheckProcess(
      rel.id,
      store.getRelease(rel.id)!.stage_version!,
      row.id,
      child.pid,
      child.pgid,
      leaderStart,
    );

    let termSeenResolve!: () => void;
    const termSeen = new Promise<void>((resolve) => {
      termSeenResolve = resolve;
    });
    deps.killGroup = (target, signal) => {
      if (signal === "SIGTERM") termSeenResolve();
      killGroupOf(target, signal);
    };

    nowMs += 16 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 1);
    const failed = store.getRelease(rel.id)!;
    assert.equal(failed.status, "failed");
    assert.match(failed.error!, /проверка проекта 1\/1: npm test/);
    assert.equal(store.commandRunByKey(row.run_key)!.status, "running");

    await termSeen;
    assert.equal(store.commandRunByKey(row.run_key)!.status, "running");
    assert.notEqual(store.getRelease(rel.id)!.worktree_path, null);
    assert.throws(
      () => insertTestRelease(store, repo, { taskKey: "PLUG-R3" }),
      (e: any) => {
        assert.match(e.message, /ещё завершаются проверки выкладки/);
        return true;
      },
    );
    assert.equal(
      store.hasRunningCheckForCwd(repo, await canonicalizeFuturePath(repo)),
      true,
    );

    const deadline = Date.now() + 3000;
    while (
      store.commandRunByKey(row.run_key)!.status === "running" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
    assert.equal(groupAlive(child.pgid), false);
    assert.equal(store.getRelease(rel.id)!.worktree_path, null);

    const retry = insertTestRelease(store, repo, { taskKey: "PLUG-R3" });
    assert.ok(retry.id > 0);
    assert.equal(
      sent.filter((m) => /остановлена до раздачи аудита/.test(m)).length,
      1,
    );
  } finally {
    cleanup();
  }
});

test("PLUG-443 28: потомок сменил cwd после exit 0 — группа всё равно остановлена до аудита", async () => {
  const { repo, cleanup } = makeRepo();
  const check = "node -e 'process.chdir(\"/tmp\");setInterval(()=>{},1000)' & exit 0";
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: [check] },
      },
    }),
    killGraceMs: 80,
  });

  let pgid = -1;
  deps.spawn = (spec) => {
    const child = defaultSpawner({ ...spec, closeOutputDelayMs: 40 });
    pgid = child.pgid;
    return child;
  };

  try {
    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    assert.equal(res.ok, true);
    assert.ok(pgid > 0);
    assert.equal(groupAlive(pgid), false);
    const runRow = store.commandRunByKey(`${res.releaseId}:check:1`)!;
    assert.equal(runRow.status, "ok");
  } finally {
    if (pgid > 0) killGroupOf(pgid, "SIGKILL");
    cleanup();
  }
});

test("PLUG-443 29: отклонённый повтор при running check не меняет ветку копии", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    execFileSync("git", ["-C", repo, "checkout", "-b", "other"]);
    const beforeHead = execFileSync(
      "git",
      ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();

    const rel = insertTestRelease(store, repo, { taskKey: "PLUG-BL" });
    addRunningCheck(store, rel.id, repo);
    store.failReleaseIfAuditing(rel.id, "primary failure");
    assert.equal(store.getRelease(rel.id)!.status, "failed");
    assert.notEqual(store.getRelease(rel.id)!.worktree_path, null);

    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      /ещё завершаются проверки выкладки/,
    );

    const branchAfter = execFileSync(
      "git",
      ["-C", repo, "branch", "--show-current"],
      { encoding: "utf8" },
    ).trim();
    const headAfter = execFileSync(
      "git",
      ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    const porcelain = execFileSync(
      "git",
      ["-C", repo, "status", "--porcelain"],
      { encoding: "utf8" },
    );
    assert.equal(branchAfter, "other");
    assert.equal(headAfter, beforeHead);
    assert.equal(porcelain, "");
  } finally {
    cleanup();
  }
});

test("PLUG-443 30: pumpReleases повторно подтверждает остановку и освобождает копию", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    const rel = insertTestRelease(store, repo, { taskKey: "PLUG-OR" });
    const { trans, row } = addRunningCheck(store, rel.id, repo);
    store.attachCheckProcess(rel.id, trans.stageVersion, row.id, 9999, 4242, "start");
    store.failReleaseIfAuditing(rel.id, "primary failure");

    let alive = true;
    const signals: string[] = [];
    deps.alive = () => alive;
    deps.killGroup = (_pgid, signal) => {
      signals.push(signal);
    };
    deps.groupBelongsToCwd = async () => true;
    deps.sleep = async () => {};

    await pumpReleases(deps);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.commandRunByKey(row.run_key)!.status, "running");
    assert.notEqual(store.getRelease(rel.id)!.worktree_path, null);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

    alive = false;
    await pumpReleases(deps);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
    assert.equal(store.getRelease(rel.id)!.worktree_path, null);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

    const retry = insertTestRelease(store, repo, { taskKey: "PLUG-RT" });
    assert.ok(retry.id > 0);
  } finally {
    cleanup();
  }
});

test("PLUG-443 31: exit 0 до таймаута не становится timeout из-за фона, держащего stdout", async () => {
  const { repo, cleanup } = makeRepo();
  const check = "node -e 'setInterval(()=>{},1000)' & exit 0";
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: [check] },
      },
    }),
    killGraceMs: 60,
  });

  let pgid = -1;
  deps.checkTimeoutMs = 150;
  deps.spawn = (spec) => {
    const child = defaultSpawner({ ...spec, closeOutputDelayMs: 500 });
    pgid = child.pgid;
    return child;
  };

  try {
    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    assert.equal(res.ok, true);
    const runRow = store.commandRunByKey(`${res.releaseId}:check:1`)!;
    assert.equal(runRow.status, "ok");
    assert.ok(pgid > 0);
    assert.equal(groupAlive(pgid), false);
  } finally {
    if (pgid > 0) killGroupOf(pgid, "SIGKILL");
    cleanup();
  }
});

test("PLUG-443 32: частичные строки stdout и stderr не склеиваются в last_output_line", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: {
        proj_main: { checks: ["echo ok"] },
      },
    }),
  });

  deps.spawn = (spec) => {
    queueMicrotask(() => {
      spec.onOutput?.(Buffer.from("building "), "stdout");
      spec.onOutput?.(Buffer.from("stderr marker\n"), "stderr");
    });
    return {
      pid: 0,
      pgid: 0,
      done: Promise.resolve({
        code: 1,
        signal: null,
        output: "building stderr marker\n",
        stdout: "building ",
        stderr: "stderr marker\n",
      }),
      killGroup: () => {},
    };
  };

  try {
    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      /проверка проекта упала|упала с кодом/,
    );
    const rel = store.releasesByStatuses(["failed"])[0]!;
    assert.equal(rel.last_output_line, "stderr marker");
    assert.doesNotMatch(rel.last_output_line ?? "", /building stderr marker/);
  } finally {
    cleanup();
  }
});

test("PLUG-443 33: recover confirms PGID reuse before either signal, even in the same cwd", async () => {
  for (const reusedBeforeTerm of [true, false]) {
    let reused = reusedBeforeTerm;
    const killed: string[] = [];
    const stopped = await confirmGroupStopped(
      12345,
      12345,
      "old-start",
      "/target/cwd",
      {
        alive: () => true,
        killGroup: (_pgid, signal) => killed.push(signal),
        procStart: () => reused ? "new-start" : "old-start",
        groupBelongsToCwd: () => true,
        sleep: async () => { reused = true; },
        killGraceMs: 1,
        sameProcess: false,
      },
    );
    assert.equal(stopped, true);
    assert.deepEqual(killed, reusedBeforeTerm ? [] : ["SIGTERM"]);
  }
});

test("unreadable check group remains pending without signals", async () => {
  const killed: [number, string][] = [];
  const stopped = await confirmGroupStopped(
    12345,
    12345,
    "old-start",
    "/target/cwd",
    {
      alive: () => true,
      killGroup: (pgid, sig) => killed.push([pgid, sig]),
      procStart: () => null,
      groupBelongsToCwd: () => null,
      sleep: async () => {},
      killGraceMs: 1,
      sameProcess: false,
    },
  );
  assert.equal(stopped, false);
  assert.equal(killed.length, 0);
});

for (const method of ["stopAll", "recover"] as const) {
  test(`PLUG-443 34: ${method} releases a reused check PGID and restores the copy`, async () => {
    const { repo, cleanup } = makeRepo();
    const { store, deps, db } = setupHarness(repo);
    try {
      const readHead = () => execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const head = readHead();
      execFileSync("git", ["-C", repo, "switch", "-c", "work"]);
      execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "work tip"]);
      const lockPath = join(repo, ".git", MERGE_LOCK_NAME);
      const owner = "release:test";
      const rel = insertTestRelease(store, repo, {
        taskKey: "PLUG-SA",
        copyRestore: { branch: "feat-x", head, lockPath, owner },
      });
      writeFileSync(lockPath, `${process.pid}\nfixture\nfeat-x\n${head}\n${owner}\nreserved\n`);
      const { trans, row } = addRunningCheck(store, rel.id, repo);
      assert.equal(
        store.attachCheckProcess(rel.id, trans.stageVersion, row.id, 4321, 4321, "old-start"),
        true,
      );
      const signals: string[] = [];
      const runner = createCommandRunner({
        store,
        alive: () => true,
        procStart: () => "new-start",
        groupBelongsToCwd: () => true,
        killGroup: (_pgid, signal) => signals.push(signal),
        maxConcurrent: () => 1,
      });

      await runner[method]();
      assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
      await pumpReleases(deps);

      assert.deepEqual(signals, []);
      assert.equal(store.getRelease(rel.id)!.worktree_path, null);
      assert.equal(store.getRelease(rel.id)!.restore_owner, null);
      assert.equal(existsSync(lockPath), false);
      assert.equal(readHead(), head);
      assert.equal(
        execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
        "feat-x",
      );
      assert.ok(insertTestRelease(store, repo, { taskKey: "PLUG-NX" }));
    } finally {
      db.close();
      cleanup();
    }
  });
}

test("recover releases a check group containing only a zombie", {
  skip: process.platform !== "linux",
  timeout: 10_000,
}, async () => {
  const { repo, cleanup } = makeRepo();
  const { store, db } = setupHarness(repo);
  // Keep the parent outside the check group and stop it before the child
  // exits, so it cannot reap the zombie until the assertion is complete.
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const child = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    child.on("exit", () => process.disconnect());
    process.send(child.pid, () => process.kill(process.pid, "SIGSTOP"));
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = once(parent, "close");
  let pgid: number | undefined;
  const waitForState = async (pid: number, state: string) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 1).trim().startsWith(`${state} `)) return;
      await delay(10);
    }
    assert.fail(`fixture process ${pid} did not reach state ${state}`);
  };
  try {
    const [pid] = await Promise.race([
      once(parent, "message"),
      closed.then(() => assert.fail("fixture exited before reporting its child")),
      delay(3000, undefined, { ref: false }).then(() => assert.fail("fixture did not report its child")),
    ]);
    assert.equal(typeof pid, "number");
    pgid = pid as number;
    await waitForState(parent.pid!, "T");
    const start = procStartTime(pgid, pgid);
    assert.ok(start);
    process.kill(pgid, "SIGTERM");
    await waitForState(pgid, "Z");
    assert.equal(groupAlive(pgid), true, "kill(-pgid, 0) sees the zombie");

    const rel = insertTestRelease(store, repo);
    const { trans, row } = addRunningCheck(store, rel.id, repo);
    assert.equal(store.attachCheckProcess(rel.id, trans.stageVersion, row.id, pgid, pgid, start), true);
    const signals: string[] = [];
    const runner = createCommandRunner({
      store,
      killGroup: (_pgid, signal) => signals.push(signal),
      sleep: async () => {},
      maxConcurrent: () => 1,
    });

    await runner.recover();

    assert.deepEqual(signals, []);
    assert.equal(store.commandRunByKey(row.run_key)!.status, "interrupted");
    assert.equal(store.getRelease(rel.id)!.worktree_path, null);
    assert.equal(groupAlive(pgid), true, "the parent has not reaped the zombie yet");
  } finally {
    if (pgid !== undefined) {
      killGroupOf(pgid, "SIGKILL");
      parent.kill("SIGCONT");
    } else {
      parent.kill("SIGKILL");
    }
    await closed;
    db.close();
    cleanup();
  }
});

test("recover and stopAll signal only ordinary command groups with current ownership proof", async () => {
  for (const method of ["recover", "stopAll"] as const) {
    const db = new Database(":memory:");
    try {
      for (const migration of MIGRATIONS) db.exec(migration);
      const store = new DelegationStore(db);
      const cwd = "/target/cwd";
      const foreign = store.enqueueCommandRun({
        source: "postPublish", runKey: "1:deploy", name: "deploy", argv: ["true"], cwd,
      }, 1);
      const moved = store.enqueueCommandRun({
        source: "hook", runKey: "2:hook", name: "hook", argv: ["true"], cwd,
      }, 1);
      store.claimCommandRun(foreign.id, 2);
      store.claimCommandRun(moved.id, 2);
      store.attachCommandProcess(foreign.id, 401, 401, "old");
      store.attachCommandProcess(moved.id, 402, 402, "old");
      const signals: Array<[number, string]> = [];
      let groupMatchesCwd = true;
      const runner = createCommandRunner({
        store,
        procStart: () => null,
        alive: () => true,
        groupBelongsToCwd: (pgid, target) =>
          pgid === 402 && target === cwd && groupMatchesCwd,
        killGroup: (pgid, signal) => signals.push([pgid, signal]),
        sleep: async () => { groupMatchesCwd = false; },
        killGraceMs: 1,
        maxConcurrent: () => 1,
      });

      await runner[method]();
      assert.deepEqual(signals, [[402, "SIGTERM"]], method);
      assert.equal(store.commandRunByKey(foreign.run_key)?.status, "running");
    } finally {
      db.close();
    }
  }
});

test("PLUG-443 35: конфликт атомарной вставки резерва отклоняется до смены ветки копии", async () => {
  const { repo, cleanup } = makeRepo();
  const { deps, store } = setupHarness(repo);
  try {
    execFileSync("git", ["-C", repo, "checkout", "-b", "other"]);
    const beforeHead = execFileSync(
      "git",
      ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    const insertOriginal = store.insertRelease.bind(store);
    let injected = false;
    (store as any).insertRelease = (input: any, tr?: any) => {
      if (!injected && input.taskKey === "PLUG-443") {
        injected = true;
        // Гонка двух копий без ожидания таймингов: победивший резерв
        // появляется между precheck и атомарной вставкой проигравшего.
        insertOriginal({
          taskKey: "PLUG-RC",
          projectId: "proj_main",
          coordinatorThreadId: "thr_coord",
          repoPath: repo,
          branch: "feat-x",
          targetAction: "push",
          targetBranch: "main",
          settingsProjectId: "proj_main",
          repoRoot: repo,
          worktreePath: repo,
        } as never);
      }
      return insertOriginal(input, tr);
    };

    await assert.rejects(
      runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
      /уже идёт выкладка/,
    );

    assert.equal(injected, true);
    assert.equal(
      execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
      "other",
    );
    assert.equal(
      execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      beforeHead,
    );
    assert.equal(
      execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }),
      "",
    );
  } finally {
    cleanup();
  }
});

for (const variant of ["same instance", "reload", "reload with a retry"] as const) {
  test(`deferred copy restore after the check stops (${variant})`, async () => {
    const { repo, cleanup } = makeRepo();
    const tip = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "branch", "work", tip]);
    execFileSync("git", ["-C", repo, "checkout", "-b", "orig"]);
    const lockPath = join(repo, ".git", MERGE_LOCK_NAME);
    const check = sigtermProofCheck(repo);
    const killGraceMs = 120;
    const closeOutputDelayMs = 120;
    const { deps, store, db, exec } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: [check] } },
      }),
      killGraceMs,
    });
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "original tip"]);
    const originalHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    store.setMerged(exec.id, { into: "work", sha: tip });
    deps.packetDir = () => join(repo, "..", "packets");
    deps.hooksDir = () => join(repo, "..", "hooks");
    deps.instanceId = "before-reload";

    let pgid = -1;
    let suppressKill = true;
    const signals: string[] = [];
    deps.spawn = (spec) => {
      const child = defaultSpawner({ ...spec, closeOutputDelayMs });
      pgid = child.pgid;
      return child;
    };
    deps.killGroup = (pg, signal) => {
      signals.push(signal);
      if (signal === "SIGKILL" && suppressKill) return;
      killGroupOf(pg, signal);
    };

    try {
      let releaseError: unknown = null;
      try {
        await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      } catch (e) {
        releaseError = e;
      }
      assert.ok(
        releaseError,
        `ожидался отказ выкладки; signals=${signals.join(",")}`,
      );
      const rel = store.releasesByStatuses(["failed"])[0];
      assert.ok(rel, String(releaseError));
      const runRow = store.commandRunByKey(`${rel.id}:check:1`)!;
      assert.equal(runRow.status, "running");
      assert.ok(groupAlive(pgid));
      assert.notEqual(rel.worktree_path, null);
      const lockContents = readFileSync(lockPath, "utf8");
      assert.ok(rel.restore_owner?.includes("before-reload"));
      assert.equal(lockContents.split("\n")[4], rel.restore_owner);
      assert.equal(
        execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
        "work",
      );

      const newStore = variant === "same instance" ? store : new DelegationStore(db);
      const newDeps = { ...deps, store: newStore, instanceId: "after-reload" };
      suppressKill = false;
      if (variant === "reload with a retry") {
        const runner = createCommandRunner({ store: newStore, maxConcurrent: () => 1, killGraceMs });
        await runner.recover();
        assert.equal(newStore.commandRunByKey(runRow.run_key)!.status, "interrupted");

        const run = deps.cmd.run;
        newDeps.cmd = {
          run: async (file, args, opts) =>
            file === "git" && args[2] === "switch" && args[3] === "--detach" && args[4] === rel.restore_head
              ? { exitCode: 1, stdout: "", stderr: "temporary switch failure" }
              : run(file, args, opts),
        };
        const warnings: string[] = [];
        newDeps.log = { warn: (line) => warnings.push(line) };
        await pumpReleases(newDeps);
        assert.ok(warnings.some((warning) => warning.includes("temporary switch failure")));
        assert.equal(newStore.getRelease(rel.id)!.worktree_path, repo);
        assert.equal(readFileSync(lockPath, "utf8"), lockContents);
        await assert.rejects(acquireCopyLock(
          async () => { throw new Error("lock contender must not touch the copy"); },
          repo,
          lockPath,
          { owner: "after-reload" },
        ), /a merge is already running/);
        assert.equal(
          execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
          "work",
        );
        newDeps.cmd = deps.cmd;
      }
      const pollStart = Date.now();
      await pumpReleases(newDeps);
      // Bounded poll for both interrupted check status and cleared copy restore,
      // sized from fixture timing plus margin for /proc scans and git commands.
      const procAndGitMarginMs = 30_000;
      const pollBudgetMs = killGraceMs + closeOutputDelayMs + procAndGitMarginMs;
      const deadline = Date.now() + pollBudgetMs;
      while (
        (newStore.commandRunByKey(runRow.run_key)!.status !== "interrupted" ||
          newStore.getRelease(rel.id)!.worktree_path !== null) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pollElapsedMs = Date.now() - pollStart;

      assert.equal(
        newStore.commandRunByKey(runRow.run_key)!.status,
        "interrupted",
        `after ${pollElapsedMs}ms (budget ${pollBudgetMs}ms): groupAlive=${groupAlive(pgid)}, worktree_path=${newStore.getRelease(rel.id)!.worktree_path}, signals=${signals.join(",")}`,
      );
      assert.equal(newStore.getRelease(rel.id)!.worktree_path, null);
      assert.equal(newStore.getRelease(rel.id)!.restore_owner, null);
      assert.equal(existsSync(lockPath), false);
      assert.equal(
        execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
        "orig",
      );
      assert.equal(
        execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        originalHead,
      );
      assert.equal(
        execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }),
        "",
      );
    } finally {
      suppressKill = false;
      if (pgid > 0) killGroupOf(pgid, "SIGKILL");
      cleanup();
    }
  });
}

test("PLUG-443 37: SIGTERM уходит сразу по exit лидера параллельно с добором stdout", async () => {
  const { repo, cleanup } = makeRepo();
  const check = sigtermProofCheck(repo);
  const killGraceMs = 300;
  const closeOutputDelayMs = 12_000;
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: {
        target: { action: "push", branch: "main" },
        timing: { prepareMinutes: 20, checksMinutes: 10 },
      },
      projects: { proj_main: { checks: [check] } },
    }),
    killGraceMs,
  });

  let pgid = -1;
  let exitAt = 0;
  let termAt = 0;
  let outputClosedAt = 0;
  let checkDoneAt = 0;
  const events: string[] = [];
  const finishOriginal = store.finishCheckCommandRun.bind(store) as (...args: any[]) => unknown;
  (store as any).finishCheckCommandRun = (...args: any[]) => {
    const out = finishOriginal(...args);
    checkDoneAt = Date.now();
    events.push("checkDone");
    return out;
  };
  deps.spawn = (spec) => {
    const child = defaultSpawner({
      ...spec,
      closeOutputDelayMs,
      onExit: () => {
        exitAt = Date.now();
        events.push("exit");
        spec.onExit?.();
      },
    });
    void child.done.then(() => {
      outputClosedAt = Date.now();
      events.push("outputClosed");
    });
    pgid = child.pgid;
    return child;
  };
  deps.killGroup = (pg, signal) => {
    if (signal === "SIGTERM" && termAt === 0) {
      termAt = Date.now();
      events.push("SIGTERM");
    }
    killGroupOf(pg, signal);
  };

  try {
    const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
    const checkElapsed = checkDoneAt - exitAt;
    assert.equal(res.ok, true);
    assert.ok(exitAt > 0);
    assert.ok(termAt > 0);
    assert.ok(outputClosedAt > 0);
    assert.ok(checkDoneAt > 0);
    assert.deepEqual(
      events,
      ["exit", "SIGTERM", "outputClosed", "checkDone"],
      `unexpected event order: ${events.join(" -> ")}`,
    );
    assert.ok(
      checkElapsed < closeOutputDelayMs,
      `check waited for closeOutputDelayMs (${closeOutputDelayMs}ms) after exit: ${checkElapsed}ms (killGraceMs=${killGraceMs}ms)`,
    );
    assert.equal(groupAlive(pgid), false);
  } finally {
    if (pgid > 0) killGroupOf(pgid, "SIGKILL");
    cleanup();
  }
});

// ── PLUG-483 (r11.22, ADR-0064): CPU starvation guards in release checks ──

function makeProcStat(pid: number, pgid: number, startTime: string, state = "S"): string {
  // Fields 1..22: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
  return `${pid} (node) ${state} 1 ${pgid} ${pgid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 0 0`;
}

test("PLUG-483: checksLockEnv, isChecksQueueBusy, niceCheckArgv — чистые контракты", () => {
  assert.deepEqual(checksLockEnv(25), {
    env: { BB_CHECK_LOCK_TIMEOUT_SEC: "750" },
    unsetEnv: ["BB_CHECK_LOCK_HELD"],
  });
  assert.deepEqual(checksLockEnv(1440), {
    env: { BB_CHECK_LOCK_TIMEOUT_SEC: "7200" },
    unsetEnv: ["BB_CHECK_LOCK_HELD"],
  });

  // stderr takes precedence over combined output
  assert.equal(
    isChecksQueueBusy({
      stderr: "some line\ncheck-changed-plugins: run queue busy — another checkout holds lock (waited 12s); retry\n\n",
      output: "check-changed-plugins: run queue busy\nlate stdout line\n",
    }),
    true,
  );
  // fallback to output only when stderr is empty/absent
  assert.equal(
    isChecksQueueBusy({
      stderr: "",
      output: "==> a\ncheck-changed-plugins: run queue busy — waited 5s; retry\n",
    }),
    true,
  );
  assert.equal(
    isChecksQueueBusy({
      output: "check-changed-plugins: run queue busy — waited 5s; retry\n",
    }),
    true,
  );
  // busy line earlier in stderr or only in stdout when stderr is non-empty -> false
  assert.equal(
    isChecksQueueBusy({
      stderr: "check-changed-plugins: run queue busy — waited 5s; retry\nother error\n",
      output: "check-changed-plugins: run queue busy\n",
    }),
    false,
  );
  assert.equal(
    isChecksQueueBusy({
      stderr: "normal stderr error\n",
      output: "check-changed-plugins: run queue busy — waited 5s; retry\n",
    }),
    false,
  );

  // niceCheckArgv
  assert.deepEqual(
    niceCheckArgv(["/bin/sh", "-c", "echo ok"], "nice", -5, 19),
    ["nice", "-n", "24", "/bin/sh", "-c", "echo ok"],
  );
  assert.deepEqual(
    niceCheckArgv(["/bin/sh", "-c", "echo ok"], "nice", 19, 19),
    ["/bin/sh", "-c", "echo ok"],
  );
  assert.deepEqual(
    niceCheckArgv(["/bin/sh", "-c", "echo ok"], null, 0),
    ["/bin/sh", "-c", "echo ok"],
  );
});

test("PLUG-483: detectChecksCgroup — включение и все причины выключения", async () => {
  const okDeps: CheckIsolationDeps = {
    platform: "linux",
    cgroupRoot: "/sys/fs/cgroup",
    readFile: async (p) => {
      if (p === "/proc/self/cgroup") return "0::/x/server\n";
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    access: async () => {},
  };
  assert.deepEqual(await detectChecksCgroup(okDeps), {
    enabled: true,
    serverGroupPath: "/x/server",
    agentsProcsPath: "/sys/fs/cgroup/x/agents/cgroup.procs",
  });

  // 1. not-linux
  assert.deepEqual(
    await detectChecksCgroup({ ...okDeps, platform: "darwin" }),
    { enabled: false, reason: "not-linux" },
  );

  // 2. no-cgroup-v2: missing file, hybrid/v1, missing cgroup.controllers
  assert.deepEqual(
    await detectChecksCgroup({
      ...okDeps,
      readFile: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    }),
    { enabled: false, reason: "no-cgroup-v2" },
  );
  assert.deepEqual(
    await detectChecksCgroup({
      ...okDeps,
      readFile: async () => "12:memory:/x/server\n0::/x/server\n",
    }),
    { enabled: false, reason: "no-cgroup-v2" },
  );
  assert.deepEqual(
    await detectChecksCgroup({
      ...okDeps,
      access: async (p) => {
        if (p.endsWith("/cgroup.controllers")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      },
    }),
    { enabled: false, reason: "no-cgroup-v2" },
  );

  // 3. not-server-group: wrong tail, "..", relative, control chars
  for (const badPath of [
    "0::/x/worker\n",
    "0::/x/../server\n",
    "0::x/server\n",
    "0::/x/ser\x07ver\n",
  ]) {
    assert.deepEqual(
      await detectChecksCgroup({
        ...okDeps,
        readFile: async () => badPath,
      }),
      { enabled: false, reason: "not-server-group" },
      `expected not-server-group for ${JSON.stringify(badPath)}`,
    );
  }

  // 4. agents-group-missing vs agents-group-not-writable
  assert.deepEqual(
    await detectChecksCgroup({
      ...okDeps,
      access: async (p) => {
        if (p.endsWith("/agents/cgroup.procs")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      },
    }),
    { enabled: false, reason: "agents-group-missing" },
  );
  assert.deepEqual(
    await detectChecksCgroup({
      ...okDeps,
      access: async (p) => {
        if (p.endsWith("/agents/cgroup.procs")) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
      },
    }),
    { enabled: false, reason: "agents-group-not-writable" },
  );
});

test("PLUG-483: moveToChecksCgroup — сверка pgid+starttime при перечитывании, пропуск чужих и ESRCH", async () => {
  const writes: string[] = [];
  const statReads = new Map<string, number>();

  const res = await moveToChecksCgroup(
    {
      pid: 100,
      pgid: 100,
      leaderProcStart: "1000",
      serverGroupPath: "/x/server",
      agentsProcsPath: "/sys/fs/cgroup/x/agents/cgroup.procs",
    },
    {
      listGroupPids: async () => ({
        pids: ["100", "101", "102", "103", "104", "105"],
        complete: true,
      }),
      readFile: async (p) => {
        if (p === "/proc/100/stat") return makeProcStat(100, 100, "1000");
        if (p === "/proc/100/cgroup") return "0::/x/agents\n";
        // 101: valid member in server group
        if (p === "/proc/101/cgroup") return "0::/x/server\n";
        if (p === "/proc/101/stat") return makeProcStat(101, 100, "1010");
        // 102: already in agents group -> untouched
        if (p === "/proc/102/cgroup") return "0::/x/agents\n";
        if (p === "/proc/102/stat") return makeProcStat(102, 100, "1020");
        // 103: pgid changes on re-read -> skipped without error
        if (p === "/proc/103/cgroup") return "0::/x/server\n";
        if (p === "/proc/103/stat") {
          const n = (statReads.get(p) ?? 0) + 1;
          statReads.set(p, n);
          return n === 1
            ? makeProcStat(103, 100, "1030")
            : makeProcStat(103, 999, "1030");
        }
        // 104: startTime changes on re-read (pid reused) -> skipped without error
        if (p === "/proc/104/cgroup") return "0::/x/server\n";
        if (p === "/proc/104/stat") {
          const n = (statReads.get(p) ?? 0) + 1;
          statReads.set(p, n);
          return makeProcStat(104, 100, String(1040 + n));
        }
        // 105: ESRCH on write -> ignored, no degradation
        if (p === "/proc/105/cgroup") return "0::/x/server\n";
        if (p === "/proc/105/stat") return makeProcStat(105, 100, "1050");
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      writeProcs: async (_p, content) => {
        if (content === "105\n") {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
        writes.push(content.trim());
      },
    },
  );

  assert.equal(res.degradedError, null);
  assert.deepEqual(writes, ["100", "101"]);
  assert.deepEqual(res.movedPids, [100, 101]);
});

test("PLUG-483: окружение checks (бюджет 750/7200, перекрытие process.env, unsetEnv BB_CHECK_LOCK_HELD)", async () => {
  const prevTimeout = process.env.BB_CHECK_LOCK_TIMEOUT_SEC;
  process.env.BB_CHECK_LOCK_TIMEOUT_SEC = "9999";
  try {
    for (const [checksMinutes, expectedSec] of [
      [25, "750"],
      [1440, "7200"],
    ] as const) {
      const { repo, cleanup } = makeRepo();
      const captured: {
        env: Record<string, string>;
        unsetEnv?: readonly string[];
      }[] = [];
      const { deps } = setupHarness(repo, {
        releaseText: JSON.stringify({
          defaults: {
            target: { action: "push", branch: "main" },
            timing: { prepareMinutes: 30, checksMinutes },
          },
          projects: { proj_main: { checks: ["echo ok"] } },
        }),
        spawn: (spec: any) => {
          captured.push({ env: spec.env, unsetEnv: spec.unsetEnv });
          return {
            pid: 7001,
            pgid: 7001,
            killGroup: () => {},
            done: Promise.resolve({
              code: 0,
              signal: null,
              output: "ok\n",
              stdout: "ok\n",
              stderr: "",
            }),
          };
        },
      });
      deps.alive = () => false;
      deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
      try {
        const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
        assert.equal(res.ok, true);
        assert.equal(captured.length, 1);
        assert.equal(captured[0].env.BB_CHECK_LOCK_TIMEOUT_SEC, expectedSec);
        assert.deepEqual(captured[0].unsetEnv, ["BB_CHECK_LOCK_HELD"]);
      } finally {
        cleanup();
      }
    }
  } finally {
    if (prevTimeout === undefined) delete process.env.BB_CHECK_LOCK_TIMEOUT_SEC;
    else process.env.BB_CHECK_LOCK_TIMEOUT_SEC = prevTimeout;
  }
});

test("PLUG-483: отказ rel.checksQueueBusy по stderr (даже при позднем stdout), fallback на output, и обычный отказ иначе", async () => {
  // Case 1: stderr ends with run queue busy, stdout arrives later -> rel.checksQueueBusy with budget 750 (RU & EN)
  for (const [lang, t, expectedPhrase] of [
    ["ru", T_RU, "очередь проверок занята другой выкладкой"],
    ["en", createT("en"), "checks queue is busy with another release"],
  ] as const) {
    const { repo, cleanup } = makeRepo();
    let seenStage: string | null = null;
    let seenDetail: string | null = null;
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 30, checksMinutes: 25 },
        },
        projects: { proj_main: { checks: ["scripts/check-changed-plugins.sh"] } },
      }),
      spawn: (spec: any) => {
        const rel = store.activeReleaseByTask("PLUG-443");
        seenStage = rel?.stage ?? null;
        seenDetail = rel?.stage_detail ?? null;
        spec.onOutput?.(
          Buffer.from(
            "check-changed-plugins: run queue busy — another checkout holds lock (waited 12s); retry\n",
          ),
          "stderr",
        );
        spec.onOutput?.(Buffer.from("late stdout line\n"), "stdout");
        return {
          pid: 7010,
          pgid: 7010,
          killGroup: () => {},
          done: Promise.resolve({
            code: 1,
            signal: null,
            output:
              "check-changed-plugins: run queue busy — another checkout holds lock (waited 12s); retry\nlate stdout line\n",
            stdout: "late stdout line\n",
            stderr:
              "check-changed-plugins: run queue busy — another checkout holds lock (waited 12s); retry\n",
          }),
        };
      },
    });
    deps.t = t;
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    try {
      await assert.rejects(
        () => runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
        (err: unknown) => {
          assert.ok(err instanceof OrchestratorError);
          assert.ok(
            err.message.includes(expectedPhrase),
            `[${lang}] expected queue busy message, got: ${err.message}`,
          );
          assert.ok(err.message.includes("750"), `[${lang}] expected budget 750 in: ${err.message}`);
          assert.ok(
            err.message.includes("run queue busy"),
            `[${lang}] expected output tail in: ${err.message}`,
          );
          return true;
        },
      );
      assert.equal(seenStage, "checks");
      assert.equal(seenDetail, "1/1 scripts/check-changed-plugins.sh");
      const rel = store.latestReleaseByTask("PLUG-443");
      assert.ok(rel?.error?.includes(expectedPhrase));
      assert.ok(rel?.error?.includes("750"));
    } finally {
      cleanup();
    }
  }

  // Case 2: empty stderr, run queue busy last in output -> rel.checksQueueBusy
  {
    const { repo, cleanup } = makeRepo();
    const { deps } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 30, checksMinutes: 25 },
        },
        projects: { proj_main: { checks: ["scripts/check-changed-plugins.sh"] } },
      }),
      spawn: () => ({
        pid: 7011,
        pgid: 7011,
        killGroup: () => {},
        done: Promise.resolve({
          code: 1,
          signal: null,
          output: "==> a\ncheck-changed-plugins: run queue busy — waited 750s; retry\n",
        }),
      }),
    });
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    try {
      await assert.rejects(
        () => runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
        (err: unknown) =>
          err instanceof OrchestratorError &&
          err.message.includes("очередь проверок занята другой выкладкой") &&
          err.message.includes("750"),
      );
    } finally {
      cleanup();
    }
  }

  // Case 3: run queue busy NOT last in stderr (or only in stdout with non-empty stderr) -> ordinary failure
  for (const resPayload of [
    {
      code: 1,
      signal: null,
      output: "check-changed-plugins: run queue busy\nreal error\n",
      stdout: "",
      stderr: "check-changed-plugins: run queue busy\nreal error\n",
    },
    {
      code: 1,
      signal: null,
      output: "real stderr\ncheck-changed-plugins: run queue busy\n",
      stdout: "check-changed-plugins: run queue busy\n",
      stderr: "real stderr\n",
    },
  ]) {
    const { repo, cleanup } = makeRepo();
    const { deps } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 30, checksMinutes: 25 },
        },
        projects: { proj_main: { checks: ["scripts/check-changed-plugins.sh"] } },
      }),
      spawn: () => ({
        pid: 7012,
        pgid: 7012,
        killGroup: () => {},
        done: Promise.resolve(resPayload),
      }),
    });
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    try {
      await assert.rejects(
        () => runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
        (err: unknown) =>
          err instanceof OrchestratorError &&
          err.message.includes("проверка проекта упала") &&
          !err.message.includes("очередь проверок занята другой выкладкой"),
      );
    } finally {
      cleanup();
    }
  }
});

test("PLUG-483: отложенная запись last_output_line по заднему фронту (ожидание замка, 3-я строка, передний фронт, выход, false→SIGTERM)", async (t) => {
  // Subcase 1: line 1 immediately, line 2 after 100ms -> written at 5000ms; line 3 inside window updates latest without rescheduling
  {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    const { repo, cleanup } = makeRepo();
    const writes: { at: number; line: string }[] = [];
    let emitOut!: (chunk: Buffer, stream: "stdout" | "stderr") => void;
    let resolveDone!: (r: any) => void;
    let markSpawned!: () => void;
    const spawnerReady = new Promise<void>((r) => {
      markSpawned = r;
    });
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo test"] } },
      }),
      now: () => Date.now(),
      spawn: (spec: any) => {
        emitOut = spec.onOutput;
        markSpawned();
        return {
          pid: 7020,
          pgid: 7020,
          killGroup: () => {},
          done: new Promise((r) => {
            resolveDone = r;
          }),
        };
      },
    });
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    const origUpdate = store.updateReleaseOutputLine.bind(store);
    (store as any).updateReleaseOutputLine = (
      id: number,
      line: string,
      ver: number,
    ) => {
      writes.push({ at: Date.now(), line });
      return origUpdate(id, line, ver);
    };

    try {
      const releasePromise = runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      await spawnerReady;
      assert.ok(emitOut, "spawner did not start");

      // t = 100_000: leading edge writes line 1 immediately
      emitOut(Buffer.from("==> bb-plugin-orchestrator\n"), "stdout");
      assert.deepEqual(writes, [
        { at: 100_000, line: "==> bb-plugin-orchestrator" },
      ]);

      // t = 100_100: line 2 arrives inside 5s window -> deferred for 4900ms
      t.mock.timers.tick(100);
      emitOut(
        Buffer.from("    waiting for run lock (another checkout is running checks, up to 300s)\n"),
        "stdout",
      );
      assert.equal(writes.length, 1);

      // t = 104_999: still not fired
      t.mock.timers.tick(4_899);
      assert.equal(writes.length, 1);

      // t = 105_000: trailing timer fires with waiting line
      t.mock.timers.tick(1);
      assert.equal(writes.length, 2);
      assert.equal(writes[1].at, 105_000);
      assert.match(writes[1].line, /waiting for run lock/);
      assert.match(
        store.activeReleaseByTask("PLUG-443")?.last_output_line ?? "",
        /waiting for run lock/,
      );

      // Window 2: line at t=105_100 schedules timer for 110_000; 3rd line at t=106_000 must NOT reschedule and writes latest at 110_000
      t.mock.timers.tick(100);
      emitOut(Buffer.from("line 2 inside window\n"), "stdout");
      t.mock.timers.tick(900);
      emitOut(Buffer.from("line 3 latest inside window\n"), "stdout");
      assert.equal(writes.length, 2);
      t.mock.timers.tick(3_999);
      assert.equal(writes.length, 2);
      t.mock.timers.tick(1);
      assert.equal(writes.length, 3);
      assert.equal(writes[2].at, 110_000);
      assert.equal(writes[2].line, "line 3 latest inside window");

      // Window 3: leading-edge write after window clears any pending timer (no extra write)
      t.mock.timers.tick(200);
      emitOut(Buffer.from("pending before jump\n"), "stdout");
      assert.equal(writes.length, 3);
      // Advance clock directly via mock date/tick? Wait: tick(4799) leaves 1ms; emit at t=115_000 via fake now jump:
      // Instead test leading-edge after window via Date jump while timer sits at 4800ms:
      t.mock.timers.setTime(115_000);
      emitOut(Buffer.from("leading-edge clears timer\n"), "stdout");
      assert.equal(writes.length, 4);
      assert.equal(writes[3].line, "leading-edge clears timer");
      // Advancing timers past original 115_000 slot must NOT produce an extra write
      t.mock.timers.tick(6_000);
      assert.equal(writes.length, 4);

      resolveDone({ code: 0, signal: null, output: "done\n", stdout: "done\n", stderr: "" });
      const res = await releasePromise;
      assert.equal(res.ok, true);
    } finally {
      t.mock.timers.reset();
      cleanup();
    }
  }

  // Subcase 2: command exits before trailing timer fires -> no delayed write after exit
  {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 200_000 });
    const { repo, cleanup } = makeRepo();
    const writes: { at: number; line: string }[] = [];
    let emitOut!: (chunk: Buffer, stream: "stdout" | "stderr") => void;
    let emitExit!: () => void;
    let resolveDone!: (r: any) => void;
    let markSpawned!: () => void;
    const spawnerReady = new Promise<void>((r) => {
      markSpawned = r;
    });
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo quick"] } },
      }),
      now: () => Date.now(),
      spawn: (spec: any) => {
        emitOut = spec.onOutput;
        emitExit = spec.onExit;
        markSpawned();
        return {
          pid: 7021,
          pgid: 7021,
          killGroup: () => {},
          done: new Promise((r) => {
            resolveDone = r;
          }),
        };
      },
    });
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    const origUpdate = store.updateReleaseOutputLine.bind(store);
    (store as any).updateReleaseOutputLine = (
      id: number,
      line: string,
      ver: number,
    ) => {
      writes.push({ at: Date.now(), line });
      return origUpdate(id, line, ver);
    };

    try {
      const releasePromise = runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      await spawnerReady;

      emitOut(Buffer.from("==> p1\n"), "stdout");
      t.mock.timers.tick(100);
      emitOut(Buffer.from("waiting for run lock\n"), "stdout");
      assert.equal(writes.length, 1);

      // Leader exits before timer fires
      t.mock.timers.tick(400);
      emitExit();
      // Even before active.done settles, advancing past 5000ms must NOT trigger delayed write
      t.mock.timers.tick(6_000);
      assert.equal(writes.length, 1);

      resolveDone({ code: 0, signal: null, output: "done\n", stdout: "done\n", stderr: "" });
      const res = await releasePromise;
      assert.equal(res.ok, true);
      const writesAfterDone = writes.length;
      t.mock.timers.tick(10_000);
      assert.equal(writes.length, writesAfterDone);
    } finally {
      t.mock.timers.reset();
      cleanup();
    }
  }

  // Subcase 3: updateReleaseOutputLine returns false during delayed write -> SIGTERM sent to group
  {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 300_000 });
    const { repo, cleanup } = makeRepo();
    const signals: string[] = [];
    let emitOut!: (chunk: Buffer, stream: "stdout" | "stderr") => void;
    let resolveDone!: (r: any) => void;
    let markSpawned!: () => void;
    const spawnerReady = new Promise<void>((r) => {
      markSpawned = r;
    });
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo slow"] } },
      }),
      now: () => Date.now(),
      spawn: (spec: any) => {
        emitOut = spec.onOutput;
        markSpawned();
        return {
          pid: 7022,
          pgid: 7022,
          killGroup: (sig: string) => {
            signals.push(sig);
          },
          done: new Promise((r) => {
            resolveDone = r;
          }),
        };
      },
    });
    deps.alive = () => false;
    deps.checkIsolation = { platform: "darwin", findNice: () => null, getPriority: () => 19 };
    let callCount = 0;
    const origUpdate = store.updateReleaseOutputLine.bind(store);
    (store as any).updateReleaseOutputLine = (
      id: number,
      line: string,
      ver: number,
    ) => {
      callCount += 1;
      if (callCount === 2) return false;
      return origUpdate(id, line, ver);
    };

    try {
      const releasePromise = runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      await spawnerReady;

      emitOut(Buffer.from("==> p1\n"), "stdout");
      t.mock.timers.tick(100);
      emitOut(Buffer.from("waiting for run lock\n"), "stdout");
      assert.deepEqual(signals, []);

      t.mock.timers.tick(4_900);
      assert.deepEqual(signals, ["SIGTERM"]);

      resolveDone({ code: 1, signal: "SIGTERM", output: "", stdout: "", stderr: "" });
      await assert.rejects(() => releasePromise);
    } finally {
      t.mock.timers.reset();
      cleanup();
    }
  }
});

test("PLUG-483: изоляция проверок в release — cgroup перенос, EACCES деградация, ESRCH без warn, nice -n, setPriority, чистые command_runs/stage_detail", async () => {
  // 1. Happy path: linux, 0::/x/server, writable agents -> leader + server member moved, info log without paths, getPriority=-5 -> nice -n 24, command_runs without nice prefix
  {
    const { repo, cleanup } = makeRepo();
    const infos: string[] = [];
    const warns: string[] = [];
    const writtenPids: string[] = [];
    const spawnedArgvs: string[][] = [];
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo step1"], checksNice: 19 } },
      }),
      spawn: (spec: any) => {
        spawnedArgvs.push(spec.argv);
        return {
          pid: 8001,
          pgid: 8001,
          killGroup: () => {},
          done: Promise.resolve({ code: 0, signal: null, output: "ok\n", stdout: "ok\n", stderr: "" }),
        };
      },
    });
    deps.alive = () => false;
    deps.procStart = (pid) => (pid === 8001 ? "5555" : null);
    deps.log = {
      info: (m) => infos.push(m),
      warn: (m) => warns.push(m),
    };
    deps.checkIsolation = {
      platform: "linux",
      cgroupRoot: "/sys/fs/cgroup",
      readFile: async (p) => {
        if (p === "/proc/self/cgroup") return "0::/x/server\n";
        if (p === "/proc/8001/stat") return makeProcStat(8001, 8001, "5555");
        if (p === "/proc/8001/cgroup") return "0::/x/agents\n";
        if (p === "/proc/8002/stat") return makeProcStat(8002, 8001, "5556");
        if (p === "/proc/8002/cgroup") return "0::/x/server\n";
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      access: async () => {},
      listGroupPids: async () => ({ pids: ["8001", "8002"], complete: true }),
      writeProcs: async (_p, content) => {
        writtenPids.push(content.trim());
      },
      findNice: () => "nice",
      getPriority: () => -5,
    };

    try {
      const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      assert.equal(res.ok, true);
      assert.deepEqual(writtenPids, ["8001", "8002"]);
      assert.deepEqual(spawnedArgvs[0], ["nice", "-n", "24", "/bin/sh", "-c", "echo step1"]);
      assert.ok(
        infos.some((m) => m === "orchestrator: release checks isolation: cgroup=agents, nice=19"),
        `unexpected infos: ${JSON.stringify(infos)}`,
      );
      assert.equal(warns.length, 0);
      // Paths must never leak into logs
      assert.ok(infos.every((m) => !m.includes("/sys/fs/cgroup") && !m.includes("/x/server")));
      // command_runs keeps command without nice prefix
      const rel = store.latestReleaseByTask("PLUG-443")!;
      const run = store.commandRunByKey(`${rel.id}:check:1`)!;
      assert.deepEqual(JSON.parse(run.argv!), ["/bin/sh", "-c", "echo step1"]);
    } finally {
      cleanup();
    }
  }

  // 2. EACCES on first command -> single warn, second command does not attempt write; check still succeeds
  {
    const { repo, cleanup } = makeRepo();
    const warns: string[] = [];
    let writeCalls = 0;
    let nextPid = 8100;
    const { deps } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo c1", "echo c2"] } },
      }),
      spawn: () => {
        const pid = ++nextPid;
        return {
          pid,
          pgid: pid,
          killGroup: () => {},
          done: Promise.resolve({ code: 0, signal: null, output: "ok\n", stdout: "ok\n", stderr: "" }),
        };
      },
    });
    deps.alive = () => false;
    deps.procStart = (pid) => String(pid * 10);
    deps.log = { warn: (m) => warns.push(m) };
    deps.checkIsolation = {
      platform: "linux",
      cgroupRoot: "/sys/fs/cgroup",
      readFile: async (p) => {
        if (p === "/proc/self/cgroup") return "0::/x/server\n";
        const m = p.match(/^\/proc\/(\d+)\/stat$/);
        if (m) return makeProcStat(Number(m[1]), Number(m[1]), String(Number(m[1]) * 10));
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      access: async () => {},
      listGroupPids: async () => ({ pids: [], complete: true }),
      writeProcs: async () => {
        writeCalls += 1;
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
      findNice: () => "nice",
      getPriority: () => 19,
    };

    try {
      const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      assert.equal(res.ok, true);
      assert.equal(writeCalls, 1, "second command must not retry cgroup write after degradation");
      assert.equal(warns.length, 1);
      assert.equal(
        warns[0],
        "orchestrator: release checks isolation: cgroup degraded for PLUG-443: EACCES",
      );
    } finally {
      cleanup();
    }
  }

  // 3. ESRCH on write -> no warn, not degraded; nice not found -> setPriority(pid, 19)
  {
    const { repo, cleanup } = makeRepo();
    const infos: string[] = [];
    const warns: string[] = [];
    const setPrioCalls: [number, number][] = [];
    const spawnedArgvs: string[][] = [];
    let writeCalls = 0;
    let nextPid = 8200;
    const { deps } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: { proj_main: { checks: ["echo c1", "echo c2"], checksNice: 19 } },
      }),
      spawn: (spec: any) => {
        spawnedArgvs.push(spec.argv);
        const pid = ++nextPid;
        return {
          pid,
          pgid: pid,
          killGroup: () => {},
          done: Promise.resolve({ code: 0, signal: null, output: "ok\n", stdout: "ok\n", stderr: "" }),
        };
      },
    });
    deps.alive = () => false;
    deps.procStart = (pid) => String(pid * 10);
    deps.log = {
      info: (m) => infos.push(m),
      warn: (m) => warns.push(m),
    };
    deps.checkIsolation = {
      platform: "linux",
      cgroupRoot: "/sys/fs/cgroup",
      readFile: async (p) => {
        if (p === "/proc/self/cgroup") return "0::/x/server\n";
        const m = p.match(/^\/proc\/(\d+)\/stat$/);
        if (m) return makeProcStat(Number(m[1]), Number(m[1]), String(Number(m[1]) * 10));
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      access: async () => {},
      listGroupPids: async () => ({ pids: [], complete: true }),
      writeProcs: async () => {
        writeCalls += 1;
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      },
      findNice: () => null,
      getPriority: () => 0,
      setPriority: (pid, prio) => setPrioCalls.push([pid, prio]),
    };

    try {
      const res = await runRelease({ taskKey: "PLUG-443", caller: COORD }, deps);
      assert.equal(res.ok, true);
      assert.equal(warns.length, 0);
      assert.equal(writeCalls, 2, "ESRCH must not degrade cgroup for subsequent commands");
      assert.deepEqual(setPrioCalls, [
        [8201, 19],
        [8202, 19],
      ]);
      assert.deepEqual(spawnedArgvs[0], ["/bin/sh", "-c", "echo c1"]);
      assert.ok(
        infos.includes("orchestrator: release checks isolation: cgroup=agents, nice=setPriority"),
      );
    } finally {
      cleanup();
    }
  }
});

test(
  "PLUG-483: реальный процесс на Linux через nice — niceness 19, pid+proc_start совпадают с command_runs, уборка по таймауту",
  { skip: process.platform !== "linux" ? "Linux-only real nice/proc test" : false },
  async () => {
    const { repo, cleanup } = makeRepo();
    const { deps, store } = setupHarness(repo, {
      releaseText: JSON.stringify({
        defaults: {
          target: { action: "push", branch: "main" },
          timing: { prepareMinutes: 20, checksMinutes: 10 },
        },
        projects: {
          proj_main: {
            checksNice: 19,
            checks: ["node -e 'setInterval(()=>{}, 1000)'"],
          },
        },
      }),
      killGraceMs: 250,
    });
    deps.checkTimeoutMs = 600;

    let observedPid = -1;
    let observedPgid = -1;
    let observedNice: number | null = null;
    let observedStart: string | null = null;

    deps.spawn = (spec) => {
      const child = defaultSpawner(spec);
      observedPid = child.pid;
      observedPgid = child.pgid;
      // Poll briefly for exec into sh/node and read niceness + proc_start
      setTimeout(() => {
        try {
          if (observedPid > 0) {
            observedNice = getPriority(observedPid);
            observedStart = procStartTime(observedPid, observedPgid);
          }
        } catch {}
      }, 100);
      return child;
    };

    try {
      await assert.rejects(
        () => runRelease({ taskKey: "PLUG-443", caller: COORD }, deps),
        (err: unknown) =>
          err instanceof OrchestratorError &&
          err.message.includes("не уложилась в 10 мин"),
      );
      assert.ok(observedPid > 0);
      assert.equal(observedNice, 19, `expected niceness 19, got ${observedNice}`);
      const rel = store.latestReleaseByTask("PLUG-443")!;
      const run = store.commandRunByKey(`${rel.id}:check:1`)!;
      assert.equal(run.status, "timeout");
      assert.equal(run.pid, observedPid);
      assert.equal(run.proc_start, observedStart);
      assert.deepEqual(JSON.parse(run.argv!), [
        "/bin/sh",
        "-c",
        "node -e 'setInterval(()=>{}, 1000)'",
      ]);
      assert.equal(groupAlive(observedPgid), false);
    } finally {
      if (observedPgid > 0) killGroupOf(observedPgid, "SIGKILL");
      cleanup();
    }
  },
);

test("PLUG-555 §44.3: дефолт prepareMinutes без предупреждения и контексты rel.prepareFloor", async () => {
  // 1) Без prepareMinutes, checksMinutes: 25 -> эффективно 30, предупреждений нет
  {
    const loaded = parseReleaseConfig(
      JSON.stringify({
        defaults: { timing: { checksMinutes: 25 } },
      }),
    );
    assert.equal(loaded.errors.length, 0);
    assert.equal(loaded.warnings.length, 0);
    const resolved = resolveProject(loaded.config!, "proj-a");
    assert.equal(resolved.timing.checksMinutes, 25);
    assert.equal(resolved.timing.prepareMinutes, 30);
  }

  // 2) Без prepareMinutes и без checksMinutes -> эффективно 20, предупреждений нет
  {
    const loaded = parseReleaseConfig(JSON.stringify({ defaults: {} }));
    assert.equal(loaded.warnings.length, 0);
    const resolved = resolveProject(loaded.config!, "proj-a");
    assert.equal(resolved.timing.prepareMinutes, 20);
    assert.equal(resolved.timing.checksMinutes, 10);
  }

  // 3) Без prepareMinutes, checksMinutes: 1440 -> эффективно 1445, без предупреждений
  {
    const loaded = parseReleaseConfig(
      JSON.stringify({ defaults: { timing: { checksMinutes: 1440 } } }),
    );
    assert.equal(loaded.warnings.length, 0);
    assert.equal(resolveProject(loaded.config!, "proj-a").timing.prepareMinutes, 1445);
  }

  // 4) Явное prepareMinutes: 20 только в defaults (+ checksMinutes: 25) и два проекта без своих timing -> ровно одно предупреждение
  {
    const loaded = parseReleaseConfig(
      JSON.stringify({
        defaults: { timing: { prepareMinutes: 20, checksMinutes: 25 } },
        projects: {
          proj_a: { checks: ["npm test"] },
          proj_b: { target: { action: "pr", branch: "dev" } },
        },
      }),
    );
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.warnings[0]!.path, "defaults.timing.prepareMinutes");
    assert.equal(resolveProject(loaded.config!, "proj_a").timing.prepareMinutes, 20);
  }

  // 5) Проект со своим checksMinutes: 25 при явном defaults.timing.prepareMinutes: 20 (defaults без checksMinutes) -> путь projects.<id>.timing.checksMinutes
  {
    const loaded = parseReleaseConfig(
      JSON.stringify({
        defaults: { timing: { prepareMinutes: 20 } },
        projects: {
          proj_c: { timing: { checksMinutes: 25 } },
        },
      }),
    );
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.warnings[0]!.path, "projects.proj_c.timing.checksMinutes");
    assert.match(loaded.warnings[0]!.message, /20.*25.*30/);
    assert.equal(resolveProject(loaded.config!, "proj_c").timing.prepareMinutes, 20);
  }

  // 6) Проект со своим prepareMinutes: 20 -> путь projects.<id>.timing.prepareMinutes
  {
    const loaded = parseReleaseConfig(
      JSON.stringify({
        defaults: { timing: { checksMinutes: 25 } },
        projects: {
          proj_d: { timing: { prepareMinutes: 20 } },
        },
      }),
    );
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.warnings[0]!.path, "projects.proj_d.timing.prepareMinutes");
    assert.equal(resolveProject(loaded.config!, "proj_d").timing.prepareMinutes, 20);
  }

  // 7) Сторож выкладок считает известный шаг от вычисленного дефолта 30 мин (checksMinutes: 25 без prepareMinutes)
  const { repo, cleanup } = makeRepo();
  let nowMs = 5_000_000;
  const { deps, store } = setupHarness(repo, {
    releaseText: JSON.stringify({
      defaults: { timing: { checksMinutes: 25 } },
    }),
    now: () => nowMs,
  });
  try {
    const rel = insertTestRelease(store, repo, {
      taskKey: "DEMO-1",
      now: nowMs,
    });
    store.transitionReleaseStage(rel.id, "scan", null, nowMs);

    nowMs += 29 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 0);
    assert.equal(store.getRelease(rel.id)!.status, "auditing");

    nowMs += 2 * 60_000;
    assert.equal((await pumpReleases(deps)).failed, 1);
    assert.equal(store.getRelease(rel.id)!.status, "failed");
    assert.match(store.getRelease(rel.id)!.error!, /без движения 31 мин/);
  } finally {
    cleanup();
  }
});

test("PLUG-556: checks failure claims its notice before the CLI or pump can deliver it", async (ctx) => {
  for (const cliState of ["connected", "aborted", "detached"] as const) {
    await ctx.test(cliState, async () => {
      const { repo, cleanup } = makeRepo();
      const { deps, store, sent } = setupHarness(repo);
      const controller = new AbortController();
      let comments = 0;
      let observedClaim: ReturnType<typeof store.getRelease>;
      let sendsDuringComment = -1;
      const run = deps.bbCli.run.bind(deps.bbCli);
      deps.bbCli.run = async (args) => {
        if (args[0] === "tasks" && args[1] === "comment" &&
            args.join(" ").includes("выкладка остановлена на проверках проекта")) {
          comments++;
          if (cliState === "connected") {
            observedClaim = store.latestReleaseByTask("PLUG-443");
            await pumpReleases(deps);
            sendsDuringComment = sent.length;
          }
        }
        return run(args);
      };
      deps.spawn = () => {
        if (cliState !== "connected") controller.abort();
        if (cliState === "detached") store.setThreadRole(COORD.threadId, "none", "owner");
        throw new Error("check failed");
      };
      try {
        await assert.rejects(() => runRelease({ taskKey: "PLUG-443", caller: COORD, signal: controller.signal }, deps), /check failed/);
        const row = store.latestReleaseByTask("PLUG-443")!;
        assert.equal(row.status, "failed");
        if (cliState === "connected") {
          assert.equal(observedClaim?.status, "failed");
          assert.equal(observedClaim?.notice_kind, "checks-failed");
          assert.ok(observedClaim?.notified_at && observedClaim.notified_at < 0);
          assert.match(observedClaim.notice_text!, /check failed/);
          assert.equal(sendsDuringComment, 0);
        }
        if (cliState === "detached") {
          // orchestrator §47.7 п.2: a withdrawn coordinator gets the notice
          // as a task comment immediately and once; notified_at waits for
          // the successor's delivery after the rebind.
          assert.equal(comments, 1);
          assert.equal(sent.length, 0);
          assert.equal(row.notice_kind, "checks-failed");
          assert.equal(row.notified_at, null);
          store.rebindCoordinator(COORD.threadId, "thr_successor");
          await pumpReleases(deps);
        }
        assert.equal(comments, 1);
        assert.equal(sent.length, cliState === "connected" ? 0 : 1);
        assert.ok(store.getRelease(row.id)!.notified_at! > 0);
        await pumpReleases(deps);
        assert.equal(comments, 1);
      } finally {
        cleanup();
      }
    });
  }
});

test("PLUG-556: checksNice validation and priority inheritance", () => {
  const withOverride = parseReleaseConfig(JSON.stringify({
    defaults: { checksNice: 5 },
    projects: { proj_main: { checksNice: 19 }, proj_zero: { checksNice: 0 } },
  }));
  assert.deepEqual(withOverride.warnings, []);
  assert.equal(resolveProject(withOverride.config!, "proj_main").checksNice, 19);
  assert.equal(resolveProject(withOverride.config!, "proj_other").checksNice, 5);
  assert.equal(resolveProject(withOverride.config!, "proj_zero").checksNice, 0);
  assert.deepEqual(niceCheckArgv(["/bin/sh"], "nice", 0), ["nice", "-n", "10", "/bin/sh"]);
  assert.deepEqual(niceCheckArgv(["/bin/sh"], "nice", 0, 0), ["/bin/sh"]);
  assert.deepEqual(niceCheckArgv(["/bin/sh"], "nice", 15), ["/bin/sh"]);
  for (const checksNice of [20, -1, 7.5, "10"]) {
    const invalid = parseReleaseConfig(JSON.stringify({
      defaults: { checksNice: 5 }, projects: { proj_main: { checksNice } },
    }));
    assert.deepEqual(invalid.errors, []);
    assert.deepEqual(invalid.warnings.map((issue) => issue.path), ["projects.proj_main.checksNice"]);
    assert.equal(resolveProject(invalid.config!, "proj_main").checksNice, 10);
  }
});

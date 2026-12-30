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
  type OrchestratorInstanceState,
} from "../src/instance-state.js";
import {
  MERGE_LOCK_NAME,
  acquireCopyLock,
  parseLock,
  type MergeGit,
} from "../src/merge.js";
import { installHooks } from "../src/hooks.js";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withIsolatedHooksEnv(prefix: string): Promise<{
  hooksDir: string;
  gcfg: string;
  restore: () => void;
}> {
  const tmp = makeTempDir(prefix);
  const hooksDir = join(tmp, "git-hooks");
  const gcfg = join(tmp, "gitconfig");
  writeFileSync(gcfg, "");
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevHooks = process.env.ORCHESTRATOR_HOOKS_DIR;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  process.env.ORCHESTRATOR_HOOKS_DIR = hooksDir;
  try {
    await installHooks({ hooksDir });
    if (!existsSync(join(hooksDir, "projects.json"))) {
      writeFileSync(join(hooksDir, "projects.json"), "[]");
    }
  } catch (e) {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevHooks === undefined) delete process.env.ORCHESTRATOR_HOOKS_DIR;
    else process.env.ORCHESTRATOR_HOOKS_DIR = prevHooks;
    throw e;
  }
  return {
    hooksDir,
    gcfg,
    restore: () => {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevHooks === undefined) delete process.env.ORCHESTRATOR_HOOKS_DIR;
      else process.env.ORCHESTRATOR_HOOKS_DIR = prevHooks;
    },
  };
}

function seedExecutorAndReview(
  store: DelegationStore,
  taskKey: string,
  projectId: string,
  coordinatorThreadId: string,
  sha: string,
  branch: string,
  opts: { execThreadId?: string; revThreadId?: string; envId?: string } = {},
) {
  const del = store.insert({
    taskKey,
    projectId,
    coordinatorThreadId,
    level: "medium",
    route: "r1",
    preset: "p1",
    provider: "codex",
  });
  store.setThreadInfo(del.id, opts.execThreadId ?? `thr_exec_${taskKey}`);
  store.setRoundResult(del.id, {
    branch,
    sha,
    commits: 1,
    dirty: false,
    envId: opts.envId ?? "env_1",
  });
  store.setStatus(del.id, "done");
  const rev = store.insert({
    taskKey,
    projectId,
    coordinatorThreadId,
    level: "review",
    route: "r1",
    preset: "p1",
    provider: "codex",
    continueFrom: sha,
  });
  store.setThreadInfo(rev.id, opts.revThreadId ?? `thr_rev_${taskKey}`);
  store.setStatus(rev.id, "done");
  return del;
}

function makeRealReleaseDeps(
  repo: string,
  store: DelegationStore,
  inst: OrchestratorInstanceState,
  checks: string[],
  sent: string[],
  warns: string[],
  opts: {
    projectId?: string;
    revThreadId?: string;
    killGraceMs?: number;
  } = {},
): ReleaseDeps {
  const projectId = opts.projectId ?? "proj_main";
  const revThreadId = opts.revThreadId ?? "thr_rev";
  const hooksDir = makeTempDir("orch-real-hooks-");
  const packetDir = makeTempDir("orch-real-packet-");
  const releaseText = JSON.stringify({
    commitIdentity: "Test <test@example.com>",
    defaults: {
      target: { action: "push", branch: "main" },
      sync: "merge",
      checks,
      leaks: { public: false },
    },
    projects: {
      [projectId]: {
        target: { action: "push", branch: "main" },
        sync: "merge",
        checks,
      },
    },
  });
  const bbCli = {
    run: async (args: string[]) => {
      if (args[0] === "project" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: projectId,
              name: "Main",
              sources: [
                {
                  type: "local_path",
                  hostId: "h1",
                  path: realpathSync(repo),
                  isDefault: true,
                },
              ],
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            presets: [
              {
                id: "p1",
                name: "p1",
                providerId: "codex",
                permissionMode: "full_access",
                environmentKind: "worktree",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
        const pname = args[3] ?? "p1";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            preset: {
              id: pname,
              name: pname,
              providerId: "codex",
              permissionMode: "full_access",
              environmentKind: "worktree",
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task: { key: args[2], title: "Task", status: "in_review" },
            project: { id: "trk_1", linkedBbProjectId: projectId },
            comments: [
              {
                id: "c1",
                kind: "agent",
                threadId: revThreadId,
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
  return {
    store,
    bbCli,
    cmd: REAL_CMD,
    localHostId: () => "h1",
    instanceId: inst.instanceId,
    instanceState: inst,
    now: Date.now,
    killGraceMs: opts.killGraceMs ?? 300,
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        environmentPath: repo,
        environmentBranchName: gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
        projectId,
      }),
      send: async ({ input }: { input: Array<{ text?: string }> }) => {
        sent.push(input[0]?.text ?? "");
      },
      output: async () => ({ output: '{"verdict":"OK","blockers":0}' }),
      events: { list: async () => [] },
    },
    stepsDeps: {
      store,
      bbCli,
      cmd: REAL_CMD,
      primaryHostId: async () => "h1",
      localHostId: async () => "h1",
      serverCapabilities: async () => ({
        atomicThreadSpawnMetadata: true,
        immutablePluginMetadata: true,
        version: "0.52.0",
      }),
      policy: () => parsePolicy(BASE_POLICY).policy!,
      threads: {
        spawn: async () => ({ id: "thr_audit" }),
        stop: async () => {},
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
        send: async () => {},
        list: async () => [],
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: async () => {},
      },
      log: { warn: (m: string) => warns.push(m) },
    } as never,
    loadPolicy: async () => parsePolicy(BASE_POLICY),
    loadReleaseConfig: () => parseReleaseConfig(releaseText),
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => "orchestrator",
    } as never,
    hooksDir: () => hooksDir,
    packetDir: () => packetDir,
    enqueue: (fn: () => unknown) => fn(),
    log: { warn: (m: string) => warns.push(m), info: () => {}, error: (m: string) => warns.push(m) },
    t: T_RU,
  } as unknown as ReleaseDeps;
}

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
      cmd: REAL_CMD,
      primaryHostId: async () => "h1",
      localHostId: async () => "h1",
      serverCapabilities: async () => ({
        atomicThreadSpawnMetadata: true,
        immutablePluginMetadata: true,
        version: "0.52.0",
      }),
      policy: () => parsePolicy(BASE_POLICY).policy!,
      threads: {
        spawn: async () => ({ id: "thr_audit" }),
        stop: async () => {},
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
        send: async () => {},
        list: async () => [],
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: async () => {},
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

test("§48.6 п.1 & п.14: исходный инцидент дословно (createPlugin + настоящий runRelease Б + SDK reload + CLI claim/finish) + SQL §48.7 п.3", async () => {
  const uncaught: unknown[] = [];
  const onU = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onU);
  process.on("unhandledRejection", onU);

  const { root, repo: repoA, seed: seedA } = makeRepoWithSeed("orch-inc-1-a-");
  const { repo: repoB } = makeRepoWithSeed("orch-inc-1-b-");
  // Коммит А в плагине уже выложен в remoteA (до установки pre-push хука)
  gitSync(repoA, ["checkout", "-q", "-B", "feat-a"]);
  writeFileSync(
    join(repoA, "plugins", "bb-plugin-orchestrator", "src", "PLUG-101.ts"),
    'export const k = "PLUG-101";\n',
  );
  gitSync(repoA, ["add", "."]);
  gitSync(repoA, ["commit", "-q", "-m", "feat: PLUG-101"]);
  gitSync(repoA, ["push", "-q", "origin", "feat-a:refs/heads/main"]);
  const shaA = gitSync(repoA, ["rev-parse", "HEAD"]);

  gitSync(repoB, ["checkout", "-q", "-b", "feat-b"]);
  writeFileSync(join(repoB, "b.ts"), "export const b = 1;\n");
  gitSync(repoB, ["add", "b.ts"]);
  gitSync(repoB, ["commit", "-q", "-m", "feat: PLUG-102"]);
  const featBSha = gitSync(repoB, ["rev-parse", "HEAD"]);

  const hooksEnv = await withIsolatedHooksEnv("orch-inc-1-hooks-");

  const checkStarted = join(root, "b-check-started");
  const checkRelease = join(root, "b-check-release");
  const bCheckCmd = `touch "${checkStarted}"; while [ ! -f "${checkRelease}" ]; do sleep 0.05; done; exit 0`;

  const hostSends: Array<{ threadId: string; text: string }> = [];
  const automationCreates: string[][] = [];
  const releaseCfg = {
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
          checkout: seedA,
          branch: "main",
          reloadPlugins: true,
        },
      },
      proj_other: {
        target: { action: "push", branch: "main" },
        checks: [bCheckCmd],
      },
    },
  };

  const sdk = {
    system: {
      version: async () => ({ currentVersion: "0.52.0" }),
      config: async () => ({
        hostId: "h1",
        primaryHostId: "h1",
        serverCapabilities: {
          atomicThreadSpawnMetadata: true,
          immutablePluginMetadata: true,
        },
      }),
    },
    threads: {
      send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
        hostSends.push({ threadId: a.threadId, text: a.input?.[0]?.text ?? "" });
        return {} as never;
      },
      spawn: async () => ({ id: "thr_audit_B" }) as never,
      stop: async () => ({}) as never,
      update: async () => ({}) as never,
      updatePluginMetadata: async () => ({}) as never,
      getPluginMetadata: async () => ({}) as never,
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "thr_exec_PLUG-102" || threadId === "thr_coord_B") {
          return { id: threadId, status: "idle", environmentId: "env_b", projectId: "proj_other" } as never;
        }
        if (threadId === "thr_audit_B") {
          return { id: threadId, status: "idle", projectId: "proj_other" } as never;
        }
        return { id: threadId, status: "idle", projectId: "proj_main" } as never;
      },
      output: async ({ threadId }: { threadId: string }) => {
        if (threadId === "thr_audit_B") {
          return { output: '{"verdict":"APPROVE","findings":[]}' } as never;
        }
        return { output: '{"verdict":"OK","blockers":0}' } as never;
      },
      events: {
        list: async (a: { threadId: string; afterSeq?: string; order?: string }) => {
          if (a.threadId === "thr_audit_B") {
            const nowIso = new Date().toISOString();
            const all = [
              { seq: 1, type: "turn/started", createdAt: nowIso },
              { seq: 2, type: "turn/completed", createdAt: nowIso },
            ];
            const after = a.afterSeq ? Number(a.afterSeq) : 0;
            const filtered = all.filter((e) => e.seq > after);
            return (a.order === "desc" ? [...filtered].reverse() : filtered) as never;
          }
          return [] as never;
        },
      },
      list: async () => [] as never,
      queuedMessages: { list: async () => [] as never, delete: async () => ({}) as never },
    },
  };

  const bbCli = {
    run: async (args: string[]) => {
      if (args[0] === "automation" && args[1] === "create") {
        automationCreates.push([...args]);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      if (args[0] === "plugin" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "orchestrator",
              rootDir: join(seedA, "plugins", "bb-plugin-orchestrator"),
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
              sources: [{ type: "local_path", hostId: "h1", path: realpathSync(repoA), isDefault: true }],
            },
            {
              id: "proj_other",
              name: "Other",
              sources: [{ type: "local_path", hostId: "h1", path: realpathSync(repoB), isDefault: true }],
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "environment" && args[1] === "show" && args[2] === "env_b") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "env_b",
            path: repoB,
            branchName: gitSync(repoB, ["rev-parse", "--abbrev-ref", "HEAD"]),
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            presets: [
              {
                id: "p1",
                name: "p1",
                providerId: "codex",
                permissionMode: "full_access",
                environmentKind: "worktree",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
        const pname = args[3] ?? "p1";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            preset: {
              id: pname,
              name: pname,
              providerId: "codex",
              permissionMode: "full_access",
              environmentKind: "worktree",
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            task: { key: args[2], title: "Task", status: "in_review" },
            project: { id: "trk_1", linkedBbProjectId: "proj_other" },
            comments: [
              {
                id: "c1",
                kind: "agent",
                threadId: "thr_rev_PLUG-102",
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

  const dataDir = makeTempDir("orch-inc-1-host-");
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: {
      language: "ru",
      policy: BASE_POLICY,
      release: JSON.stringify(releaseCfg),
      kb: JSON.stringify({ enabled: false, requireCleanOnRelease: false }),
    },
    sdk: sdk as never,
  });
  let active = harness;

  try {
    const tStart = Date.now();
    const inst1 = await createPlugin(bb, { bbCli });
    harness.runService("orchestrator-watchdog");
    await sleep(60);

    // Координатор Б и задача Б с принятым коммитом
    inst1.store.setThreadRole("thr_coord_B", "orchestrator", "owner");
    seedExecutorAndReview(inst1.store, "PLUG-102", "proj_other", "thr_coord_B", featBSha, "feat-b", {
      envId: "env_b",
    });

    // Запускаем НАСТОЯЩИЙ runRelease для Б (через CLI плагина, с живым процессом проверки)
    const relBPromise = harness.runCli(["release", "PLUG-102"], {
      threadId: "thr_coord_B",
      projectId: "proj_other",
    });

    // Ждём старта живого процесса проверки Б
    let checkRow: { id: number; pid: number | null; pgid: number | null; run_key: string } | undefined;
    let relBEarly: { exitCode: number; stdout: string; stderr: string } | undefined;
    void relBPromise.then((r) => {
      relBEarly = r;
    });
    for (let i = 0; i < 300 && !checkRow && !relBEarly; i += 1) {
      await sleep(50);
      if (existsSync(checkStarted)) {
        const r = inst1.store.runningCommandRuns().find((x) => x.source === "check");
        if (r && r.pid) checkRow = { id: r.id, pid: r.pid, pgid: r.pgid, run_key: r.run_key };
      }
    }
    assert.ok(
      checkRow && checkRow.pid,
      `живой процесс проверки Б должен стартовать; early=${JSON.stringify(relBEarly)}`,
    );

    // Выкладка А (сам плагин) опубликована и доходит до postPublish → ждёт окончания проверок Б
    const relA = inst1.store.insertRelease({
      taskKey: "PLUG-101",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord_A",
      repoPath: repoA,
      branch: "feat-a",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: realpathSync(repoA),
    });
    inst1.store.updateRelease(relA.id, { status: "published", headSha: shaA, publishedSha: shaA });
    const relAId = relA.id;

    // Ждём, пока насос inst1 доведёт А до объявления rel.selfReloadDeferred (такты по 5 с)
    for (let i = 0; i < 120; i += 1) {
      if (hostSends.some((m) => m.threadId === "thr_coord_A" && /перезагрузится сам/.test(m.text))) {
        break;
      }
      await sleep(200);
    }
    const deferredMsg = hostSends.find(
      (m) => m.threadId === "thr_coord_A" && /перезагрузится сам/.test(m.text),
    );
    assert.ok(deferredMsg, `А должна получить объявление ожидания: ${JSON.stringify(hostSends)}`);
    assert.match(deferredMsg!.text, /PLUG-102/);
    assert.equal(automationCreates.length, 0, "при идущих проверках Б автоматизация не создаётся");

    // Пока перезагрузка отложена — процесс проверки Б жив!
    let checkAlive = false;
    try {
      process.kill(checkRow!.pid!, 0);
      checkAlive = true;
    } catch {}
    assert.equal(checkAlive, true, "процесс проверки Б должен оставаться живым при отложенной перезагрузке");
    assert.equal(inst1.store.commandRunByKey(checkRow!.run_key)?.status, "running");

    // CLI status показывает ожидание перезагрузки с PLUG-102
    const statusRes = await harness.runCli(["status"], {});
    assert.equal(statusRes.exitCode, 0);
    assert.match(statusRes.stdout, /ждёт перезагрузки/);
    assert.match(statusRes.stdout, /PLUG-102/);

    // Отпускаем проверку Б → Б проходит аудит и доходит до итога КОДОМ ПЛАГИНА (без ручных записей в БД)
    writeFileSync(checkRelease, "go\n");
    const relBRes = await relBPromise;
    assert.equal(relBRes.exitCode, 0, `release Б должен пройти: ${relBRes.stderr}`);

    // Аудитор Б стартует и завершает ход штатными событиями thread.active → thread.idle → сторож и насос публикуют PLUG-102
    await harness.emitThreadEvent("thread.active", {
      thread: { id: "thr_audit_B", status: "active", projectId: "proj_other" } as never,
    });
    await harness.emitThreadEvent("thread.idle", {
      thread: { id: "thr_audit_B", status: "idle", projectId: "proj_other" } as never,
      lastAssistantText: '{"verdict":"APPROVE","findings":[]}',
    });
    for (let i = 0; i < 120; i += 1) {
      if (hostSends.some((m) => m.threadId === "thr_coord_B" && /выложено PLUG-102/.test(m.text))) {
        break;
      }
      await sleep(200);
    }
    assert.equal(inst1.store.latestReleaseByTask("PLUG-102")?.status, "published");
    assert.ok(
      hostSends.some((m) => m.threadId === "thr_coord_B" && /выложено PLUG-102/.test(m.text)),
      `Б должна получить итог от насоса: ${JSON.stringify(hostSends)}`,
    );

    // На следующем такте создаётся ровно одна автоматизация
    for (let i = 0; i < 80 && automationCreates.length === 0; i += 1) {
      await sleep(200);
    }
    assert.equal(automationCreates.length, 1, "создана ровно одна автоматизация");
    const run = JSON.parse(inst1.store.metaGet(SELF_RELOAD_RUN_KEY)!);
    assert.ok(typeof run.runId === "string" && run.runId.length >= 16);

    // claim — через CLI экземпляра
    const claimRes = await harness.runCli(["self-reload", "claim", run.runId], {});
    assert.equal(claimRes.exitCode, 0, `claim failed: ${claimRes.stderr}`);
    assert.deepEqual(claimRes.stdout.trim().split("\n"), ["claimed", "thr_coord_A"]);

    // Настоящая перезагрузка через SDK harness.lifecycle.reload!
    let inst2!: Awaited<ReturnType<typeof createPlugin>>;
    const replacement = await harness.lifecycle.reload(async (api) => {
      inst2 = await createPlugin(api, { bbCli });
    });
    active = replacement.harness;
    assert.equal(isLiveInstance(inst1.instanceId), false);
    assert.equal(isLiveInstance(inst2.instanceId), true);
    replacement.harness.runService("orchestrator-watchdog");

    // finish — через CLI нового экземпляра → done
    const finishRes = await replacement.harness.runCli(["self-reload", "finish", run.runId, "0"], {});
    assert.equal(finishRes.exitCode, 0, `finish failed: ${finishRes.stderr}`);
    assert.equal(finishRes.stdout.trim(), "done");

    // Ждём, пока насос нового экземпляра отправит А rel.selfReloadLate + rel.selfReloadOk
    for (let i = 0; i < 80; i += 1) {
      if (
        hostSends.some(
          (m) =>
            m.threadId === "thr_coord_A" &&
            /PLUG-101: отложенная перезагрузка orchestrator; перезагружено: orchestrator/.test(m.text),
        )
      ) {
        break;
      }
      await sleep(200);
    }
    const aFinal = hostSends.filter(
      (m) => m.threadId === "thr_coord_A" && /перезагружено: orchestrator/.test(m.text),
    );
    const bFinal = hostSends.filter(
      (m) => m.threadId === "thr_coord_B" && /PLUG-102/.test(m.text),
    );
    assert.equal(aFinal.length, 1, `у А должна быть ровно одна итоговая строка: ${JSON.stringify(aFinal)}`);
    assert.match(aFinal[0]!.text, /PLUG-101: отложенная перезагрузка orchestrator; перезагружено: orchestrator/);
    assert.equal(bFinal.length, 1, `у Б должна быть ровно одна итоговая строка: ${JSON.stringify(bFinal)}`);
    assert.equal(inst2.store.metaGet(SELF_RELOAD_PENDING_PREFIX + relAId), undefined);
    assert.equal(inst2.store.metaGet(SELF_RELOAD_RUN_KEY), undefined);

    // §48.6 п.14: прогоняем точные SQL-запросы §48.7 п.3 на read-only БД плагина
    const relInt = inst2.store.insertRelease({
      taskKey: "PLUG-INT",
      projectId: "proj_other",
      coordinatorThreadId: "thr_coord_C",
      repoPath: repoB,
      branch: "feat-int",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: join(root, "int-repo"),
      now: Date.now(),
    });
    inst2.store.updateRelease(relInt.id, {
      status: "failed",
      error: "выкладка остановлена до аудита: прервана перезапуском плагина",
    });

    const dbFile = (inst2.store as unknown as { db: { name: string } }).db.name;
    const roDb = new Database(dbFile, { readonly: true });
    try {
      const since = tStart - 5_000;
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
    assert.equal(uncaught.length, 0, `unexpected uncaught: ${uncaught.map(String).join("; ")}`);
  } finally {
    writeFileSync(checkRelease, "cleanup\n");
    await active.lifecycle.dispose().catch(() => {});
    hooksEnv.restore();
    process.off("uncaughtException", onU);
    process.off("unhandledRejection", onU);
  }
});

// ────────────────────────────────────────────────────────────────────────
// Тест 1а: Чужое завершение выкладки (все 6 подпунктов а–е)
// ────────────────────────────────────────────────────────────────────────

test("§48.6 п.1а: чужое завершение выкладки — (а) долгая уборка merged-upstream, (б) 26.12 PR merging + потолок, (в) 2 команды postPublish, (г) падающее завершение, (д) закрытые ворота, (е) две выкладки плагина", async () => {
  // (а) Б — merged-upstream с долгой уборкой после итога (release r11.39); А заказала перезагрузку → отложена с «уборка копий PLUG-B»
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

      // Такт на уборке Б не стоит: итог Б доставлен, А в том же такте ставит selfreload_pending.
      await pumpReleases(deps);
      await enteredPromise;
      const outcomeB = sent.filter((m) => m.threadId === "thr_coord_B");
      assert.equal(outcomeB.length, 1, "итог Б приходит до конца уборки");
      assert.doesNotMatch(outcomeB[0]!.text, /очистка задачи/);

      // Пока уборка Б идёт: selfReloadBlockers видит «уборка копий PLUG-B»
      const blockers = selfReloadBlockers(deps);
      assert.equal(blockers.blocked, true);
      assert.ok(blockers.labels.includes("уборка копий PLUG-B"), `got: ${blockers.formatted}`);

      // Следующие такты: уборка Б второй раз не начата, А получает объявление ожидания.
      await pumpReleases(deps);
      await pumpReleases(deps);
      assert.equal(cleanupCalls, 1, "уборка Б не начата второй раз");
      assert.equal(automationCreates.length, 0);
      assert.ok(
        sent.some(
          (m) =>
            m.threadId === "thr_coord_A" &&
            /уборка копий PLUG-B/.test(m.text),
        ),
        `ожидалось объявление с «уборка копий PLUG-B»: ${JSON.stringify(sent)}`,
      );

      // Уборка Б завершается чисто → второй строки нет, А создаёт автоматизацию
      releaseCleanup();
      for (let i = 0; i < 200 && inst.cleaningReleases.size > 0; i += 1) await sleep(5);
      await pumpReleases(deps);
      assert.equal(sent.filter((m) => m.threadId === "thr_coord_B").length, 1);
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
      // Собственная уборка А перезагрузку тоже держит — дождаться её конца.
      for (let i = 0; i < 200 && inst.cleaningReleases.size > 0; i += 1) await sleep(5);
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

      await pumpReleases(deps);
      await enteredPromise;
      const outcomePr = sent.filter(
        (m) => m.threadId === "thr_coord_PR" && /PR влит PLUG-PR/.test(m.text),
      );
      assert.equal(outcomePr.length, 1, "итог влития приходит до конца уборки");
      assert.doesNotMatch(outcomePr[0]!.text, /очистка задачи/);

      // claim отвечает busy, defer возвращает заход в ожидание без потери попытки
      assert.equal(handleSelfReloadClaim(deps, run.runId).status, "busy");
      assert.equal(handleSelfReloadDefer(deps, run.runId).status, "deferred");
      const deferredRun = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!);
      assert.equal(deferredRun.attempts, 0);
      assert.equal(deferredRun.runId, null);

      // Пока идёт уборка, выходит потолок (45 мин) → checkSelfReloadCeiling шлёт предупреждение!
      at += 46 * 60_000;
      await checkSelfReloadCeiling(deps);
      assert.ok(
        sent.some(
          (m) =>
            m.threadId === "thr_coord_A" &&
            /orchestrator не перезагружен уже/.test(m.text) &&
            /уборка копий PLUG-PR/.test(m.text),
        ),
        `ожидалось предупреждение о потолке: ${JSON.stringify(sent)}`,
      );

      // Уборка закончилась → перезагрузка создала новый заход
      releaseCleanup();
      for (let i = 0; i < 200 && inst.cleaningReleases.size > 0; i += 1) await sleep(5);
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

const CALLER_MAIN = {
  threadId: "thr_coord",
  projectId: "proj_main",
  parentThreadId: null,
  title: "Coord",
  originPluginId: null,
};

for (const variant of ["plain", "trap-term", "coord"] as const) {
  test(`§48.6 п.2(а): принудительная SDK reload во время настоящей проверки [${variant}]`, async () => {
    const uncaught: unknown[] = [];
    const onU = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onU);
    process.on("unhandledRejection", onU);

    const hostSends: string[] = [];
    const sdk = {
      threads: {
        send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
          hostSends.push(`${a.threadId}: ${a.input?.[0]?.text ?? ""}`);
          return {} as never;
        },
        get: async ({ threadId }: { threadId: string }) =>
          ({ id: threadId, status: "idle", projectId: "proj_main" }) as never,
        list: async () => [] as never,
      },
    };
    const { repo } = makeRepoWithSeed(`orch-2a-${variant}-`);
    gitSync(repo, ["checkout", "-q", "-b", "feat"]);
    writeFileSync(join(repo, "feat.ts"), "export const x = 1;\n");
    gitSync(repo, ["add", "feat.ts"]);
    gitSync(repo, ["commit", "-q", "-m", "feat"]);
    const featSha = gitSync(repo, ["rev-parse", "HEAD"]);
    let mergedSha = "";
    let workSha = "";
    if (variant === "coord") {
      gitSync(repo, ["checkout", "-q", "-b", "integ", "main"]);
      gitSync(repo, ["merge", "-q", "--no-ff", "-m", "merge PLUG-702 r1", "feat"]);
      mergedSha = gitSync(repo, ["rev-parse", "HEAD"]);
      gitSync(repo, ["checkout", "-q", "-b", "work", "main"]);
      workSha = gitSync(repo, ["rev-parse", "HEAD"]);
    }
    const lockPath = join(gitSync(repo, ["rev-parse", "--absolute-git-dir"]), MERGE_LOCK_NAME);

    const dataDir = makeTempDir(`orch-host-2a-${variant}-`);
    const { bb, harness } = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir,
      settings: { language: "ru" },
      sdk: sdk as never,
    });
    let active = harness;
    const fakeBbCli = { run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) };

    try {
      const inst1 = await createPlugin(bb, { bbCli: fakeBbCli });
      harness.runService("orchestrator-watchdog");
      await sleep(50);

      const delRow = seedExecutorAndReview(inst1.store, "PLUG-702", "proj_main", "thr_coord", featSha, "feat", {
        execThreadId: "thr_exec",
        revThreadId: "thr_rev",
      });
      if (variant === "coord") {
        inst1.store.setMerged(delRow.id, { into: "integ", sha: mergedSha });
        const rev2 = inst1.store.insert({
          taskKey: "PLUG-702",
          projectId: "proj_main",
          coordinatorThreadId: "thr_coord",
          level: "review",
          route: "r1",
          preset: "p1",
          provider: "codex",
          continueFrom: mergedSha,
        });
        inst1.store.setThreadInfo(rev2.id, "thr_rev2");
        inst1.store.setStatus(rev2.id, "done");
      }

      const sent1: string[] = [];
      const warns1: string[] = [];
      const check = variant === "trap-term" ? "trap '' TERM; sleep 30" : "sleep 30";
      const deps1 = makeRealReleaseDeps(repo, inst1.store, inst1.instanceState, [check], sent1, warns1, {
        revThreadId: variant === "coord" ? "thr_rev2" : "thr_rev",
      });
      const inFlight = runRelease({ taskKey: "PLUG-702", caller: CALLER_MAIN } as never, deps1).then(
        (v) => ({ ok: v as unknown }),
        (e) => ({ err: e as unknown }),
      );

      let running: { id: number; pgid: number | null } | undefined;
      for (let i = 0; i < 400 && !running; i += 1) {
        await sleep(50);
        const r = inst1.store.runningCommandRuns().find((x) => x.source === "check");
        if (r) running = { id: r.id, pgid: r.pgid };
      }
      assert.ok(running, `проверка должна стартовать (${variant}); warns=${warns1.join(" | ")}`);
      await sleep(250);

      const lockBefore = parseLock(readFileSync(lockPath, "utf8"));
      assert.ok(lockBefore?.owner?.includes(inst1.instanceId), "замок принадлежит inst1");
      const relBefore = inst1.store.latestReleaseByTask("PLUG-702")!;
      assert.equal(relBefore.status, "auditing");

      // Настоящая перезагрузка через SDK во время идущей проверки!
      let inst2!: Awaited<ReturnType<typeof createPlugin>>;
      const tReload = Date.now();
      const replacement = await harness.lifecycle.reload(async (api) => {
        inst2 = await createPlugin(api, { bbCli: fakeBbCli });
      });
      active = replacement.harness;
      assert.equal(isLiveInstance(inst1.instanceId), false);
      assert.equal(isLiveInstance(inst2.instanceId), true);
      replacement.harness.runService("orchestrator-watchdog");

      const settled = await Promise.race([
        inFlight,
        sleep(25_000).then(() => ({ timeout: true })),
      ]);
      assert.ok(!("timeout" in settled), "прерванный runRelease обязан завершиться без зависания");

      // Насос нового экземпляра доводит итог failed и отправляет ровно одну строку
      let rel = inst2.store.getRelease(relBefore.id)!;
      for (let i = 0; i < 80; i += 1) {
        rel = inst2.store.getRelease(relBefore.id)!;
        if (rel.status === "failed" && rel.notified_at !== null && rel.notified_at > 0) break;
        await sleep(250);
      }
      assert.equal(rel.status, "failed");
      assert.match(rel.error ?? "", /прервана перезапуском плагина/);
      assert.ok(rel.notified_at !== null && rel.notified_at > 0);

      const lines = [...sent1, ...hostSends].filter((x) => /PLUG-702/.test(x));
      assert.equal(lines.length, 1, `ровно одна строка координатору, получили: ${JSON.stringify(lines)}`);
      assert.match(lines[0]!, /прервана перезапуском плагина/);

      for (let i = 0; i < 60; i += 1) {
        if (!inst2.store.runningCommandRuns().some((x) => x.id === running!.id)) break;
        await sleep(250);
      }
      let groupAlive = false;
      try {
        process.kill(-(running!.pgid ?? 0), 0);
        groupAlive = true;
      } catch {}
      assert.equal(groupAlive, false, "группа процессов проверки должна быть завершена");
      assert.equal(
        inst2.store.runningCommandRuns().some((x) => x.id === running!.id),
        false,
      );

      if (variant === "coord") {
        for (let i = 0; i < 120; i += 1) {
          if (!existsSync(lockPath) && gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]) === "work") {
            break;
          }
          await sleep(250);
        }
        assert.equal(existsSync(lockPath), false, "reserved-замок снят после восстановления");
        assert.equal(gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "work");
        assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), workSha);
        assert.equal(gitSync(repo, ["status", "--porcelain"]), "");
        assert.equal(inst2.store.getRelease(relBefore.id)!.restore_owner, null);
      } else {
        assert.equal(gitSync(repo, ["rev-parse", "HEAD"]), featSha);
        assert.equal(gitSync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "feat");
      }

      // Следующий НАСТОЯЩИЙ runRelease той же копии проходит гейт замка <= 30 с от старта inst2
      const sent2: string[] = [];
      const warns2: string[] = [];
      const deps2 = makeRealReleaseDeps(repo, inst2.store, inst2.instanceState, ["true"], sent2, warns2, {
        revThreadId: variant === "coord" ? "thr_rev2" : "thr_rev",
      });
      const second = await runRelease({ taskKey: "PLUG-702", caller: CALLER_MAIN } as never, deps2);
      const elapsedFromReloadMs = Date.now() - tReload;
      assert.equal(second.status, "auditing", "повторный release прошёл гейт замка и ушёл в аудит");
      assert.ok(elapsedFromReloadMs <= 30_000, `повторный release занял ${elapsedFromReloadMs} мс (>30 с)`);

      if (existsSync(lockPath)) {
        const afterLock = parseLock(readFileSync(lockPath, "utf8"));
        assert.ok(
          afterLock?.owner?.includes(inst2.instanceId),
          `не должно остаться замка с протухшим владельцем: ${afterLock?.owner}`,
        );
      }
      assert.equal(uncaught.length, 0, `unexpected uncaught: ${uncaught.map(String).join("; ")}`);
      assert.equal(
        [...warns1, ...warns2].filter((w) => /database connection is not open/i.test(w)).length,
        0,
      );
    } finally {
      await active.lifecycle.dispose().catch(() => {});
      process.off("uncaughtException", onU);
      process.off("unhandledRejection", onU);
    }
  });
}

test("§48.6 п.2(б): принудительная SDK reload во время реального git push в publishing", async () => {
  const uncaught: unknown[] = [];
  const onU = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onU);
  process.on("unhandledRejection", onU);

  const { root, remote, repo } = makeRepoWithSeed("orch-2b-");
  gitSync(repo, ["checkout", "-q", "-b", "feat-2b"]);
  writeFileSync(join(repo, "f2b.ts"), "export const v = 1;\n");
  gitSync(repo, ["add", "f2b.ts"]);
  gitSync(repo, ["commit", "-q", "-m", "feat: PLUG-2B"]);
  const sha1 = gitSync(repo, ["rev-parse", "HEAD"]);
  const lockPath = join(gitSync(repo, ["rev-parse", "--absolute-git-dir"]), MERGE_LOCK_NAME);
  const hooksEnv = await withIsolatedHooksEnv("orch-2b-hooks-");

  // Реальный pre-receive хук в bare remote держит git push до сигнала; строка в
  // push-started — один вызов хука, то есть одна дошедшая отправка
  const pushStarted = join(root, "push-started");
  const pushRelease = join(root, "push-release");
  const preReceive = join(remote, "hooks", "pre-receive");
  writeFileSync(
    preReceive,
    `#!/bin/sh
echo push >> "${pushStarted}"
while [ ! -f "${pushRelease}" ]; do sleep 0.05; done
exit 0
`,
  );
  chmodSync(preReceive, 0o755);
  const hookCalls = () => readFileSync(pushStarted, "utf8").trim().split("\n").length;

  const hostSends: string[] = [];
  const releaseCfg = {
    commitIdentity: "Test <test@example.com>",
    defaults: { target: { action: "push", branch: "main" }, checks: [], leaks: { public: false } },
    projects: { proj_main: { target: { action: "push", branch: "main" }, checks: [] } },
  };
  const sdk = {
    system: {
      version: async () => ({ currentVersion: "0.52.0" }),
      config: async () => ({
        hostId: "h1",
        primaryHostId: "h1",
        serverCapabilities: {
          atomicThreadSpawnMetadata: true,
          immutablePluginMetadata: true,
        },
      }),
    },
    threads: {
      send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
        hostSends.push(`${a.threadId}: ${a.input?.[0]?.text ?? ""}`);
        return {} as never;
      },
      get: async ({ threadId }: { threadId: string }) =>
        ({ id: threadId, status: "idle", projectId: "proj_main" }) as never,
      list: async () => [] as never,
    },
  };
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
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };

  const dataDir = makeTempDir("orch-host-2b-");
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: { language: "ru", policy: BASE_POLICY, release: JSON.stringify(releaseCfg) },
    sdk: sdk as never,
  });
  let active = harness;

  try {
    const inst1 = await createPlugin(bb, { bbCli });
    const rel = inst1.store.insertRelease({
      taskKey: "PLUG-2B",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: repo,
      branch: "feat-2b",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: realpathSync(repo),
    });
    inst1.store.updateRelease(rel.id, { status: "publishing", headSha: sha1 });
    harness.runService("orchestrator-watchdog");

    // Ждём, пока реальный git push войдёт в pre-receive
    for (let i = 0; i < 300 && !existsSync(pushStarted); i += 1) {
      await sleep(50);
    }
    assert.ok(existsSync(pushStarted), "реальный git push в publishing должен стартовать");

    // Настоящая перезагрузка через SDK во время идущего git push!
    let inst2!: Awaited<ReturnType<typeof createPlugin>>;
    const tReload = Date.now();
    const replacement = await harness.lifecycle.reload(async (api) => {
      inst2 = await createPlugin(api, { bbCli });
    });
    active = replacement.harness;
    assert.equal(isLiveInstance(inst1.instanceId), false);
    assert.equal(isLiveInstance(inst2.instanceId), true);

    // release r11.40: служба нового экземпляра работает, пока старая отправка ещё
    // идёт, — насос её ждёт, а не дублирует. Выборка `merging` — шаг такта сразу
    // после обхода `publishing`: по ней считаем пройденные такты.
    let ticks = 0;
    const byPrState = inst2.store.releasesByPrState.bind(inst2.store);
    inst2.store.releasesByPrState = (state) => {
      if (state === "merging") ticks += 1;
      return byPrState(state);
    };
    const waiting = inst2.store.getRelease(rel.id)!;
    assert.equal(waiting.status, "publishing");
    replacement.harness.runService("orchestrator-watchdog");
    for (let i = 0; i < 400 && ticks < 2 && hookCalls() === 1; i += 1) {
      await sleep(50);
    }
    assert.equal(hookCalls(), 1, "насос нового экземпляра запустил вторую отправку");
    assert.ok(ticks >= 2, `тактов нового экземпляра: ${ticks}`);
    assert.deepEqual(inst2.store.getRelease(rel.id), waiting, "ожидание ничего не пишет");
    assert.equal(hostSends.filter((x) => /PLUG-2B/.test(x)).length, 0);
    assert.throws(
      () => inst1.store.updateRelease(rel.id, { status: "failed" }),
      isPluginDisposedError,
      "старый экземпляр в базу не пишет",
    );
    writeFileSync(pushRelease, "go\n");

    // Насос нового экземпляра доводит publishing → published и шлёт ровно одну строку
    let finalRel = inst2.store.getRelease(rel.id)!;
    for (let i = 0; i < 80; i += 1) {
      finalRel = inst2.store.getRelease(rel.id)!;
      if (finalRel.status === "published" && finalRel.notified_at !== null && finalRel.notified_at > 0) {
        break;
      }
      await sleep(250);
    }
    assert.equal(finalRel.status, "published");
    assert.equal(hookCalls(), 1, "коммит отправлен один раз");
    assert.equal(gitSync(remote, ["rev-parse", "refs/heads/main"]), sha1);
    const lines = hostSends.filter((x) => /PLUG-2B/.test(x));
    assert.equal(lines.length, 1, `ровно одна строка координатору: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /выложено PLUG-2B/);

    // Следующий принятый коммит в той же копии → настоящий runRelease проходит <= 30 с от старта inst2
    writeFileSync(join(repo, "f2b-next.ts"), "export const v = 2;\n");
    gitSync(repo, ["add", "f2b-next.ts"]);
    gitSync(repo, ["commit", "-q", "-m", "feat: PLUG-202"]);
    const sha2 = gitSync(repo, ["rev-parse", "HEAD"]);
    seedExecutorAndReview(inst2.store, "PLUG-202", "proj_main", "thr_coord", sha2, "feat-2b", {
      execThreadId: "thr_exec_next",
      revThreadId: "thr_rev_next",
    });
    const sent2: string[] = [];
    const warns2: string[] = [];
    const deps2 = makeRealReleaseDeps(repo, inst2.store, inst2.instanceState, ["true"], sent2, warns2, {
      revThreadId: "thr_rev_next",
    });
    const nextRes = await runRelease({ taskKey: "PLUG-202", caller: CALLER_MAIN } as never, deps2);
    const elapsedMs = Date.now() - tReload;
    assert.equal(nextRes.status, "auditing");
    assert.ok(elapsedMs <= 30_000, `следующий release занял ${elapsedMs} мс (>30 с)`);
    assert.ok(
      !existsSync(lockPath) || parseLock(readFileSync(lockPath, "utf8"))?.owner?.includes(inst2.instanceId),
      "не осталось замка с протухшим владельцем",
    );
    assert.equal(uncaught.length, 0, `unexpected uncaught: ${uncaught.map(String).join("; ")}`);
    assert.equal(warns2.filter((w) => /database connection is not open/i.test(w)).length, 0);
  } finally {
    writeFileSync(pushRelease, "cleanup\n");
    await active.lifecycle.dispose().catch(() => {});
    hooksEnv.restore();
    process.off("uncaughtException", onU);
    process.off("unhandledRejection", onU);
  }
});

test("§48.6 п.2(в): принудительная SDK reload во время реальной команды postPublish", async () => {
  const uncaught: unknown[] = [];
  const onU = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onU);
  process.on("unhandledRejection", onU);

  const { root, repo, seed } = makeRepoWithSeed("orch-2c-");
  gitSync(repo, ["checkout", "-q", "-b", "feat-2c"]);
  writeFileSync(join(repo, "f2c.ts"), "export const c = 1;\n");
  gitSync(repo, ["add", "f2c.ts"]);
  gitSync(repo, ["commit", "-q", "-m", "feat: PLUG-2C"]);
  gitSync(repo, ["push", "-q", "origin", "feat-2c:refs/heads/main"]);
  const sha1 = gitSync(repo, ["rev-parse", "HEAD"]);
  const seedLockPath = join(gitSync(seed, ["rev-parse", "--absolute-git-dir"]), MERGE_LOCK_NAME);
  const repoLockPath = join(gitSync(repo, ["rev-parse", "--absolute-git-dir"]), MERGE_LOCK_NAME);
  const ppStarted = join(root, "pp-started");
  const hooksEnv = await withIsolatedHooksEnv("orch-2c-hooks-");

  const hostSends: string[] = [];
  const releaseCfg = {
    commitIdentity: "Test <test@example.com>",
    defaults: { target: { action: "push", branch: "main" }, checks: [], leaks: { public: false } },
    projects: {
      proj_main: {
        target: { action: "push", branch: "main" },
        checks: [],
        postPublish: {
          checkout: seed,
          branch: "main",
          commands: [
            { name: "slow-pp", run: ["/bin/sh", "-c", `touch "${ppStarted}"; sleep 30`] },
          ],
        },
      },
    },
  };
  const sdk = {
    system: {
      version: async () => ({ currentVersion: "0.52.0" }),
      config: async () => ({
        hostId: "h1",
        primaryHostId: "h1",
        serverCapabilities: {
          atomicThreadSpawnMetadata: true,
          immutablePluginMetadata: true,
        },
      }),
    },
    threads: {
      send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
        hostSends.push(`${a.threadId}: ${a.input?.[0]?.text ?? ""}`);
        return {} as never;
      },
      get: async ({ threadId }: { threadId: string }) =>
        ({ id: threadId, status: "idle", projectId: "proj_main" }) as never,
      list: async () => [] as never,
    },
  };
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
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };

  const dataDir = makeTempDir("orch-host-2c-");
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: { language: "ru", policy: BASE_POLICY, release: JSON.stringify(releaseCfg) },
    sdk: sdk as never,
  });
  let active = harness;

  try {
    const inst1 = await createPlugin(bb, { bbCli });
    const rel = inst1.store.insertRelease({
      taskKey: "PLUG-2C",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: repo,
      branch: "feat-2c",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: realpathSync(repo),
    });
    inst1.store.updateRelease(rel.id, { status: "published", headSha: sha1, publishedSha: sha1 });
    harness.runService("orchestrator-watchdog");

    // Ждём запуска реальной команды postPublish
    let ppRow: { id: number; pgid: number | null; run_key: string } | undefined;
    for (let i = 0; i < 300 && !ppRow; i += 1) {
      await sleep(50);
      if (existsSync(ppStarted)) {
        const r = inst1.store.runningCommandRuns().find((x) => x.source === "postPublish");
        if (r) ppRow = { id: r.id, pgid: r.pgid, run_key: r.run_key };
      }
    }
    assert.ok(ppRow, "команда postPublish должна стартовать");
    assert.ok(
      existsSync(seedLockPath) && parseLock(readFileSync(seedLockPath, "utf8"))?.owner?.includes(inst1.instanceId),
      "замок копии postPublish принадлежит inst1",
    );

    // Настоящая перезагрузка через SDK во время идущей команды postPublish!
    let inst2!: Awaited<ReturnType<typeof createPlugin>>;
    const tReload = Date.now();
    const replacement = await harness.lifecycle.reload(async (api) => {
      inst2 = await createPlugin(api, { bbCli });
    });
    active = replacement.harness;
    assert.equal(isLiveInstance(inst1.instanceId), false);
    assert.equal(isLiveInstance(inst2.instanceId), true);
    replacement.harness.runService("orchestrator-watchdog");

    // Насос нового экземпляра доводит postPublish и доставляет ровно одну строку
    let finalRel = inst2.store.getRelease(rel.id)!;
    for (let i = 0; i < 80; i += 1) {
      finalRel = inst2.store.getRelease(rel.id)!;
      if (finalRel.status === "published" && finalRel.notified_at !== null && finalRel.notified_at > 0) {
        break;
      }
      await sleep(250);
    }
    assert.equal(finalRel.status, "published");
    assert.equal(inst2.store.commandRunByKey(ppRow!.run_key)?.status, "interrupted");
    let ppAlive = false;
    try {
      process.kill(-(ppRow!.pgid ?? 0), 0);
      ppAlive = true;
    } catch {}
    assert.equal(ppAlive, false, "группа процессов postPublish должна быть остановлена");

    const lines = hostSends.filter((x) => /PLUG-2C/.test(x));
    assert.equal(lines.length, 1, `ровно одна строка координатору: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /выложено PLUG-2C/);
    assert.equal(existsSync(seedLockPath), false, "замок копии postPublish снят");

    // Следующий принятый коммит в той же копии → настоящий runRelease проходит <= 30 с от старта inst2
    writeFileSync(join(repo, "f2c-next.ts"), "export const c = 2;\n");
    gitSync(repo, ["add", "f2c-next.ts"]);
    gitSync(repo, ["commit", "-q", "-m", "feat: PLUG-203"]);
    const sha2 = gitSync(repo, ["rev-parse", "HEAD"]);
    seedExecutorAndReview(inst2.store, "PLUG-203", "proj_main", "thr_coord", sha2, "feat-2c", {
      execThreadId: "thr_exec_2c_next",
      revThreadId: "thr_rev_2c_next",
    });
    const sent2: string[] = [];
    const warns2: string[] = [];
    const deps2 = makeRealReleaseDeps(repo, inst2.store, inst2.instanceState, ["true"], sent2, warns2, {
      revThreadId: "thr_rev_2c_next",
    });
    const nextRes = await runRelease({ taskKey: "PLUG-203", caller: CALLER_MAIN } as never, deps2);
    const elapsedMs = Date.now() - tReload;
    assert.equal(nextRes.status, "auditing");
    assert.ok(elapsedMs <= 30_000, `следующий release занял ${elapsedMs} мс (>30 с)`);
    assert.ok(
      !existsSync(repoLockPath) || parseLock(readFileSync(repoLockPath, "utf8"))?.owner?.includes(inst2.instanceId),
      "не осталось замка с протухшим владельцем",
    );
    assert.equal(uncaught.length, 0, `unexpected uncaught: ${uncaught.map(String).join("; ")}`);
    assert.equal(warns2.filter((w) => /database connection is not open/i.test(w)).length, 0);
  } finally {
    await active.lifecycle.dispose().catch(() => {});
    hooksEnv.restore();
    process.off("uncaughtException", onU);
    process.off("unhandledRejection", onU);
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

    // 8. Заметка архитектора №3: self-reload claim|defer|finish отказывают при вызове из треда агента (только ctx.threadId)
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
    // Без ctx.threadId (как сценарий автоматизации) — проходит!
    const okRes = await harness.runCli(["self-reload", "claim", "unknown-run"], {});
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.stdout.trim(), "stale");
    await harness.lifecycle.dispose();

    // 9. Проверка самого sh-сценария самоперезагрузки: busy x24 → defer (без reload), stale → тихий выход, error → без reload, claimed-ok → reload + finish
    {
      const { root: sRoot, repo: sRepo, seed: sSeed } = makeRepoWithSeed("orch-script-7-");
      const { db: sDb, store: sStore } = openMigratedDb();
      const sInst = createInstanceState(`orch-${process.pid}-7s`, Date.now() - 10_000);
      registerLiveInstance(sInst.instanceId);
      const { deps: sDeps, automationCreates: sAutos } = makeSelfReloadDeps(sRepo, sSeed, sStore, {
        instanceState: sInst,
      });
      try {
        seedOrchestratorCommitAndPublishedRelease(sRepo, sStore, "PLUG-7S", "thr_coord_7s", "feat-7s");
        await pumpReleases(sDeps);
        await pumpReleases(sDeps);
        assert.equal(sAutos.length, 1);
        const autoArgs = sAutos[0]!;
        const scriptBody = autoArgs[autoArgs.indexOf("--script") + 1]!;
        for (const mode of ["busy", "stale", "error", "claimed-ok"] as const) {
          const binDir = join(sRoot, `fake-bin-${mode}`);
          mkdirSync(binDir, { recursive: true });
          const logFile = join(sRoot, `bb-calls-${mode}.log`);
          writeFileSync(join(binDir, "sleep"), "#!/bin/sh\nexit 0\n");
          chmodSync(join(binDir, "sleep"), 0o755);
          const claimLine =
            mode === "busy"
              ? "printf 'busy\\n'; exit 0"
              : mode === "stale"
                ? "printf 'stale\\n'; exit 0"
                : mode === "error"
                  ? "exit 1"
                  : "printf 'claimed\\nthr_coord_7s\\n'; exit 0";
          writeFileSync(
            join(binDir, "bb"),
            `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
if [ "$1" = "orchestrator" ] && [ "$2" = "self-reload" ] && [ "$3" = "claim" ]; then
  ${claimLine}
fi
if [ "$1" = "orchestrator" ] && [ "$2" = "self-reload" ] && [ "$3" = "finish" ]; then
  printf 'done\\n'; exit 0
fi
exit 0
`,
          );
          chmodSync(join(binDir, "bb"), 0o755);
          const scriptFile = join(sRoot, `reload-${mode}.sh`);
          writeFileSync(scriptFile, scriptBody);
          let rc = 0;
          try {
            execFileSync("/bin/sh", [scriptFile], {
              env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
              timeout: 20_000,
            });
          } catch (e) {
            rc = (e as { status?: number }).status ?? -1;
          }
          const lines = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [];
          const claimCount = lines.filter((l) => l.startsWith("orchestrator self-reload claim")).length;
          const deferCount = lines.filter((l) => l.startsWith("orchestrator self-reload defer")).length;
          const reloadCount = lines.filter((l) => l.startsWith("plugin reload")).length;
          const finishCount = lines.filter((l) => l.startsWith("orchestrator self-reload finish")).length;
          const tellCount = lines.filter((l) => l.startsWith("thread tell")).length;
          if (mode === "busy") {
            assert.equal(rc, 0);
            assert.equal(claimCount, 24);
            assert.equal(deferCount, 1);
            assert.equal(reloadCount, 0);
            assert.equal(finishCount, 0);
            assert.equal(tellCount, 0);
          } else if (mode === "stale") {
            assert.equal(rc, 0);
            assert.equal(claimCount, 1);
            assert.equal(deferCount, 0);
            assert.equal(reloadCount, 0);
            assert.equal(finishCount, 0);
            assert.equal(tellCount, 0);
          } else if (mode === "error") {
            assert.equal(reloadCount, 0);
            assert.equal(finishCount, 0);
            assert.equal(tellCount, 0);
          } else {
            assert.equal(rc, 0);
            assert.equal(claimCount, 1);
            assert.equal(deferCount, 0);
            assert.equal(reloadCount, 1);
            assert.equal(finishCount, 1);
            assert.equal(tellCount, 0);
          }
        }
      } finally {
        unregisterLiveInstance(sInst.instanceId);
        sDb.close();
      }
    }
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

    // В старом экземпляре есть ждущая одобрения задача с interaction_id и живая проверка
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
    const rel9 = oldInst.store.insertRelease({
      taskKey: "PLUG-9-LIVE",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: "/tmp/orch-9-none",
      branch: "b",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: "/tmp/orch-9-none",
    });
    const childCheck = spawn("/bin/sh", ["-c", "exec tail -f /dev/null"], {
      detached: true,
      stdio: "ignore",
    });
    const cr9 = oldInst.store.enqueueCommandRun(
      {
        source: "check",
        runKey: `${rel9.id}:check:1`,
        groupKey: `check:${rel9.id}`,
        name: "long",
        argv: ["tail"],
        cwd: "/tmp",
      },
      Date.now(),
    );
    oldInst.store.claimCommandRun(cr9.id, Date.now());
    (oldInst.store as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
      .prepare("UPDATE command_runs SET pid = ?, pgid = ? WHERE id = ?")
      .run(childCheck.pid, childCheck.pid, cr9.id);

    let candidateInstId = "";
    try {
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
      await sleep(1500);
      // Экземпляра кандидата нет в реестре, старый экземпляр жив, interaction_id и живая проверка НЕ тронуты!
      assert.ok(candidateInstId);
      assert.equal(isLiveInstance(candidateInstId), false, "отброшенный кандидат убран из реестра");
      assert.equal(isLiveInstance(oldInst.instanceId), true, "старый экземпляр всё ещё в реестре");
      assert.equal(
        oldInst.store.getTask("PLUG-WAIT")?.interaction_id,
        "inter-keep-me",
        "отброшенный кандидат не сбросил interaction_id старого экземпляра",
      );
      let checkStillAlive = false;
      try {
        process.kill(childCheck.pid!, 0);
        checkStillAlive = true;
      } catch {}
      assert.equal(checkStillAlive, true, "проверка старого экземпляра должна остаться живой после неудачной загрузки кандидата");
      assert.equal(
        oldInst.store.commandRunByKey(`${rel9.id}:check:1`)?.status,
        "running",
        "строка command_runs старого экземпляра осталась running",
      );
      assert.equal(oldInst.store.getRelease(rel9.id)!.status, "auditing");
    } finally {
      try {
        process.kill(-childCheck.pid!, "SIGKILL");
      } catch {}
    }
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

test("PLUG-602 R5, R6: выкладка самого orchestrator — строка сразу, перезагрузка после уборки, одна", async () => {
  const { repo, seed } = makeRepoWithSeed("orch-602-r6-");
  const { db, store } = openMigratedDb();
  let at = Date.now();
  const inst = createInstanceState(`orch-${process.pid}-602r6`, at - 10_000);
  registerLiveInstance(inst.instanceId);
  const order: string[] = [];
  let finishCleanup!: () => void;
  const { deps, sent, automationCreates } = makeSelfReloadDeps(repo, seed, store, {
    instanceState: inst,
    now: () => at,
    cmd: {
      run: (file, args, o) => {
        if (args.includes("fetch") && args.includes(repo)) order.push("post-check");
        if (args.includes("fetch") && args.includes(seed)) order.push("postPublish");
        return REAL_CMD.run(file, args, o);
      },
    },
    taskCleanup: () => {
      order.push("cleanup");
      return new Promise((resolve) => {
        finishCleanup = () =>
          resolve({ envsRemoved: 1, branchesRemoved: 1, threadsArchived: 0, rescued: 0, kept: [] });
      });
    },
  });
  const setNotice = store.setReleaseNotice.bind(store);
  store.setReleaseNotice = (id, kind, text) => {
    order.push(`notice:${kind}`);
    setNotice(id, kind, text);
  };
  const mine = () => sent.filter((m) => m.threadId === "thr_demo_coord").map((m) => m.text);
  try {
    seedOrchestratorCommitAndPublishedRelease(repo, store, "PLUG-602", "thr_demo_coord", "feat-602");
    await pumpReleases(deps);
    for (let i = 0; i < 200 && !order.includes("cleanup"); i += 1) await sleep(5);
    const steps = order.filter((x, i) => order.indexOf(x) === i);
    assert.deepEqual(steps, ["postPublish", "post-check", "notice:self-reload-pending", "cleanup"]);

    await pumpReleases(deps);
    assert.equal(mine().length, 1);
    assert.match(
      mine()[0]!,
      /выложено PLUG-602[\s\S]*orchestrator перезагрузится сам, когда закончатся: уборка копий PLUG-602/,
    );
    store.metaSet(
      SELF_RELOAD_RUN_KEY,
      JSON.stringify({
        runId: "run-602", instanceId: inst.instanceId, startedAt: at, claimedAt: null,
        attempts: 0, nextAt: 0, failKind: null, lastError: null,
      }),
    );
    assert.equal(handleSelfReloadClaim(deps, "run-602").status, "busy");
    store.metaDelete(SELF_RELOAD_RUN_KEY);
    assert.equal(automationCreates.length, 0);

    finishCleanup();
    for (let i = 0; i < 200 && inst.cleaningReleases.size > 0; i += 1) await sleep(5);
    await pumpReleases(deps);
    await pumpReleases(deps);
    assert.equal(automationCreates.length, 1, "перезагрузка одна");
    assert.equal(mine().length, 1);

    // Новый экземпляр: выкладка доложена отложенной строкой, уборки больше нет.
    unregisterLiveInstance(inst.instanceId);
    at += 60_000;
    const next = createInstanceState(`orch-${process.pid}-602r6b`, at);
    registerLiveInstance(next.instanceId);
    try {
      await pumpReleases({ ...deps, instanceState: next, instanceId: next.instanceId });
      assert.equal(mine().length, 2);
      assert.match(mine()[1]!, /PLUG-602: отложенная перезагрузка orchestrator/);
      assert.equal(order.filter((x) => x === "cleanup").length, 1);
    } finally {
      unregisterLiveInstance(next.instanceId);
    }
  } finally {
    unregisterLiveInstance(inst.instanceId);
    db.close();
  }
});

/** Shared fixtures of the task-project suites (orchestrator.md §49 and §58):
 * a full plugin with a fake tracker, a watchdog over a real store, git repos. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../../server.js";
import type { BbCli, BbCliResult } from "../../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../../src/cmd.js";
import {
  dispatchToRoute,
  type DelegateThreads,
  type DispatchStepsDeps,
} from "../../src/delegate.js";
import { T_RU } from "../../src/i18n/index.js";
import { parsePolicy } from "../../src/policy.js";
import { compileRolePackFiles, installRolePackRevision } from "../../src/role-packs.js";
import { DelegationStore, MIGRATIONS } from "../../src/store.js";
import { createWatchdog } from "../../src/watchdog.js";
import { makeTempDir } from "./temp.js";

export const ok = (payload: unknown = {}): BbCliResult => ({
  exitCode: 0,
  stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
  stderr: "",
});

export const timeoutResult = (stderr = "timed out"): BbCliResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
  timedOut: true,
});

export const notFoundResult = (): BbCliResult => ({
  exitCode: 1,
  stdout: JSON.stringify({ error: { code: "task_not_found", message: "task not found" } }),
  stderr: "task_not_found",
});

export const confirmedShow = (
  key: string,
  linkedBbProjectId: string,
  extra: Record<string, unknown> = {},
): BbCliResult =>
  ok({
    task: {
      id: `ulid_${key}`,
      key,
      title: `Task ${key}`,
      description: "Synthetic task",
      status: "in_progress",
      projectId: "trk_proj_1",
      ...((extra.task as Record<string, unknown>) ?? {}),
    },
    project: {
      id: "trk_proj_1",
      name: "Project",
      linkedBbProjectId,
      ...((extra.project as Record<string, unknown>) ?? {}),
    },
    subtasks: [],
    attachments: [],
    comments: [],
  });

export const unlinkedShow = (
  key: string,
  trackerIds: { taskProjectId?: string; projectId?: string } = {},
): BbCliResult =>
  ok({
    task: {
      id: `ulid_${key}`,
      key,
      title: `Task ${key}`,
      description: "Unlinked task",
      status: "in_progress",
      ...(trackerIds.taskProjectId ? { projectId: trackerIds.taskProjectId } : {}),
    },
    project: {
      ...(trackerIds.projectId ? { id: trackerIds.projectId } : {}),
      name: "Tracker Only",
      linkedBbProjectId: null,
    },
    subtasks: [],
    attachments: [],
    comments: [],
  });

export function makeMemStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

/** §58.3 п.1: a release in `auditing` postpones the move, so the row's project
 * and the tracker's stay different — the mismatch these tests are about. */
export function holdMove(store: DelegationStore, taskKey: string): void {
  store.insertRelease({
    taskKey,
    projectId: "proj_hold",
    coordinatorThreadId: "thr_coord",
    repoPath: `/nonexistent/${taskKey}`,
    branch: "hold",
    targetAction: "push",
    targetBranch: "hold",
  });
}

export function makeFakeClock(initial = Date.now() + 60_000) {
  let t = initial;
  const sleeps: number[] = [];
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

export function makeGitRepo(prefix: string): { repo: string; remote: string; sha: string } {
  const root = makeTempDir(`${prefix}-`);
  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--bare", "-b", "main", remote);
  git("init", "-b", "main");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  git("add", "README.md");
  git("commit", "-m", "initial");
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  return { repo, remote, sha: git("rev-parse", "HEAD") };
}

export function installTestPack(
  store: DelegationStore,
  packId: string,
  scope = "*",
  overrides: { extends?: string; git?: string; defaultLevel?: string } = {},
) {
  const ext = overrides.extends ?? "auditor";
  const git = overrides.git ?? "none";
  const dl = overrides.defaultLevel ?? (ext === "auditor" ? "review" : "simple");
  const roleMd = [
    "---",
    `id: ${packId}`,
    `name: ${packId}`,
    `description: Fixture pack ${packId}`,
    `extends: ${ext}`,
    `defaultLevel: ${dl}`,
    `git: ${git}`,
    "---",
    "",
    `Body for ${packId}.`,
  ].join("\n");
  const compiled = compileRolePackFiles(
    [{ path: "ROLE.md", bytes: Buffer.from(roleMd, "utf8") }],
    { scope },
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  return installRolePackRevision(store, compiled.compiled, {
    scope,
    sourceKind: "test",
  });
}

export const TRUSTED_PRESET = {
  id: "p_trusted",
  name: "p_trusted",
  providerId: "claude-code",
  modelId: "claude-sonnet",
  reasoningLevel: "medium",
  permissionMode: "auto",
  environmentKind: "project-default",
  baseBranch: "main",
};

export const PUBLIC_PRESET = {
  id: "p_public",
  name: "p_public",
  providerId: "acp-opencode",
  modelId: "free-model",
  reasoningLevel: "medium",
  permissionMode: "auto",
  environmentKind: "project-default",
  baseBranch: "main",
};

export function basePolicy(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    publicProjects: ["proj_pub"],
    limits: { maxActive: 10 },
    levels: {
      simple: { chain: ["trusted"], autoFallback: true },
      review: { role: "auditor", chain: ["trusted"], autoFallback: true },
      pubonly: { chain: ["pub"], autoFallback: true },
      mixed: { chain: ["pub", "trusted"], autoFallback: true },
      ...((extra.levels as Record<string, unknown>) ?? {}),
    },
    routes: {
      trusted: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
      pub: { preset: "p_public", provider: "acp-opencode" },
      ...((extra.routes as Record<string, unknown>) ?? {}),
    },
    ...Object.fromEntries(
      Object.entries(extra).filter(([k]) => k !== "levels" && k !== "routes"),
    ),
  });
}

export async function createPluginHarness(opts: {
  policy?: string;
  workGraph?: string;
  workGraphProjects?: string;
  projectConfigs?: string;
  approvalMode?: "auto" | "manual";
  language?: "ru" | "en";
  coordinatorProject?: string;
  projects?: Array<{ id: string; path: string; remote?: string }>;
  threads?: Record<
    string,
    {
      id: string;
      projectId: string;
      environmentId?: string | null;
      parentThreadId?: string | null;
      environment?: Record<string, unknown>;
    }
  >;
  envs?: Record<string, { id: string; path: string; mergeBaseBranch?: string }>;
  trackerStatus?: string;
  onTasksShow: (arg: string, attemptIdx: number, timeoutMs?: number) => BbCliResult | Promise<BbCliResult>;
  cmd?: CmdRunner;
}) {
  const clock = makeFakeClock();
  const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
  const spawnCalls: Array<Record<string, unknown>> = [];
  const sentMessages: Array<{ threadId: string; text: string }> = [];
  const taskShowCounts = new Map<string, number>();
  const warnings: string[] = [];

  const coordId = "thr_coord";
  const coordProj = opts.coordinatorProject ?? "proj_coord";
  const threadsMap: Record<
    string,
    {
      id: string;
      projectId: string;
      environmentId?: string | null;
      parentThreadId?: string | null;
      environment?: Record<string, unknown>;
    }
  > = {
    [coordId]: { id: coordId, projectId: coordProj, environmentId: null, parentThreadId: null },
    ...(opts.threads ?? {}),
  };

  let nextSpawn = 1;
  const bbCli: BbCli = {
    run: async (args, runOpts) => {
      calls.push({ args, timeoutMs: runOpts?.timeoutMs });
      const [g, c, a] = args;
      if (g === "tasks" && c === "show") {
        const key = a ?? "";
        const idx = (taskShowCounts.get(key) ?? 0) + 1;
        taskShowCounts.set(key, idx);
        return opts.onTasksShow(key, idx, runOpts?.timeoutMs);
      }
      if (g === "tasks" && c === "preset" && a === "list") {
        return ok({ presets: [TRUSTED_PRESET, PUBLIC_PRESET] });
      }
      if (g === "tasks" && c === "preset" && a === "show") {
        const name = args[3];
        if (name === "p_trusted") return ok({ preset: TRUSTED_PRESET });
        if (name === "p_public") return ok({ preset: PUBLIC_PRESET });
        return { exitCode: 1, stdout: "", stderr: "preset not found" };
      }
      if (g === "project" && c === "show") {
        const p = (opts.projects ?? []).find((x) => x.id === a);
        return ok({ project: { id: a, gitRemoteUrl: p?.remote ?? null } });
      }
      if (g === "project" && c === "list") {
        return ok(
          (opts.projects ?? []).map((p) => ({
            id: p.id,
            name: p.id,
            sources: [{ type: "local_path", path: p.path, hostId: "host_1", isDefault: true }],
          })),
        );
      }
      if (g === "environment" && c === "show") {
        const env = opts.envs?.[a ?? ""];
        return env ? ok(env) : { exitCode: 1, stdout: "", stderr: "env not found" };
      }
      if (g === "thread" && c === "show") {
        return ok({
          thread: {
            id: a,
            parentThreadId: coordId,
            parentNotifications: "auto",
            visibility: "hidden",
          },
        });
      }
      return ok({});
    },
  };

  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("plug596-host-"),
    settings: {
      policy: opts.policy ?? basePolicy(),
      language: opts.language ?? "ru",
      workGraph: opts.workGraph ?? "off",
      ...(opts.workGraphProjects ? { workGraphProjects: opts.workGraphProjects } : {}),
      ...(opts.projectConfigs ? { projectConfigs: opts.projectConfigs } : {}),
      ...(opts.approvalMode ? { approvalMode: opts.approvalMode } : {}),
    },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const found = threadsMap[threadId];
          if (!found) throw new Error(`thread not found: ${threadId}`);
          return {
            status: "idle",
            originPluginId: null,
            archivedAt: null,
            deletedAt: null,
            ...found,
          };
        },
        spawn: async (args: Record<string, unknown>) => {
          const id = `thr_exec_${nextSpawn++}`;
          spawnCalls.push({ ...args, id });
          threadsMap[id] = {
            id,
            projectId: String(args.projectId ?? ""),
            parentThreadId: String(args.parentThreadId ?? coordId),
          };
          return { id };
        },
        send: async (args: { threadId: string; input?: Array<{ text?: string }> }) => {
          sentMessages.push({
            threadId: args.threadId,
            text: (args.input ?? []).map((x) => x.text ?? "").join(""),
          });
          return { ok: true };
        },
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: async () => ({}),
      },
      projects: {
        list: async () =>
          (opts.projects ?? []).map((p) => ({
            id: p.id,
            name: p.id,
            sources: [{ type: "local_path", path: p.path, hostId: "host_1", isDefault: true }],
          })),
      },
      system: {
        config: async () => ({ primaryHostId: "host_1" }),
      },
      ...(opts.trackerStatus
        ? {
            plugins: {
              callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
                if (pluginId === "tasks" && method === "getTaskByKey") {
                  return { task: { status: opts.trackerStatus } };
                }
                return {};
              },
            },
          }
        : {}),
    } as never,
  });

  const origWarn = host.bb.log.warn.bind(host.bb.log);
  host.bb.log.warn = (msg: string) => {
    warnings.push(msg);
    return origWarn(msg);
  };

  const cmdCalls: Array<{ file: string; args: string[]; cwd?: string }> = [];
  const defaultCmd: CmdRunner = {
    run: async (file, args, runOpts) => {
      cmdCalls.push({ file, args, cwd: runOpts?.cwd });
      return createCmd().run(file, args, runOpts);
    },
  };

  await createPlugin(host.bb, {
    bbCli,
    cmd: opts.cmd ?? defaultCmd,
    now: clock.now,
    sleep: clock.sleep,
  });

  const db = host.bb.storage.database();
  const store = new DelegationStore(db);
  store.setThreadRole(coordId, "orchestrator", "owner");

  return {
    host,
    db,
    store,
    bbCli,
    clock,
    calls,
    cmdCalls,
    spawnCalls,
    sentMessages,
    warnings,
    coordId,
    coordProj,
  };
}

export function makeWatchdogHarness(opts: {
  policyText?: string;
  policyByProject?: Record<string, string>;
  onTasksShow: (key: string, callIndex: number, timeoutMs?: number) => BbCliResult | Promise<BbCliResult>;
  workGraphMode?: (pid?: string | null) => string;
  projects?: Array<{ id: string; path: string }>;
  coordinatorProject?: string;
  threadStatus?: (threadId: string) => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const clock = makeFakeClock();
  const now = opts.now ?? clock.now;
  const sleep = opts.sleep ?? clock.sleep;
  const store = makeMemStore();
  const policyText = opts.policyText ?? basePolicy({
    publicProjects: ["proj_pub"],
    levels: {
      mixed: { chain: ["r0", "pub", "trusted"], autoFallback: true },
      pubonly: { chain: ["r0", "pub"], autoFallback: true },
      trustedonly: { chain: ["r0", "trusted"], autoFallback: true },
      noauto: { chain: ["r0", "trusted"], autoFallback: false },
    },
    routes: {
      r0: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
      pub: { preset: "p_public", provider: "acp-opencode" },
      trusted: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
    },
  });
  const policyLoad = parsePolicy(policyText, new Set(["p_trusted", "p_public"]));
  assert.ok(policyLoad.policy);
  const projectPolicyLoads = new Map<string, ReturnType<typeof parsePolicy>>();
  for (const [pid, raw] of Object.entries(opts.policyByProject ?? {})) {
    const parsed = parsePolicy(raw, new Set(["p_trusted", "p_public"]));
    assert.ok(parsed.policy, `invalid policy for ${pid}`);
    projectPolicyLoads.set(pid, parsed);
  }

  const taskShowCalls: string[] = [];
  const comments: Array<{ taskKey: string; body: string }> = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  const spawnCalls: Array<Record<string, unknown>> = [];
  const graphModeQueries: Array<string | null | undefined> = [];
  const dispatchCalls: Array<{ rowId: number; confirmedProject: unknown }> = [];
  const warnings: string[] = [];
  const log = {
    info: () => {},
    warn: (msg: string) => {
      warnings.push(msg);
    },
    error: () => {},
  };

  const bbCli: BbCli = {
    run: async (args, runOpts) => {
      const [g, c, a] = args;
      if (g === "tasks" && c === "show") {
        taskShowCalls.push(a ?? "");
        return opts.onTasksShow(a ?? "", taskShowCalls.length, runOpts?.timeoutMs);
      }
      if (g === "tasks" && c === "comment") {
        comments.push({ taskKey: a ?? "", body: args[4] ?? "" });
        return ok({});
      }
      if (g === "tasks" && c === "preset" && a === "show") {
        const name = args[3];
        return ok({ preset: name === "p_public" ? PUBLIC_PRESET : TRUSTED_PRESET });
      }
      if (g === "project" && c === "list" && opts.projects) {
        return ok(
          opts.projects.map((p) => ({
            id: p.id,
            sources: [{ type: "local_path", path: p.path, isDefault: true, hostId: "host_1" }],
          })),
        );
      }
      if (g === "thread" && c === "show") {
        return ok({
          thread: {
            id: a,
            parentThreadId: "thr_coord",
            parentNotifications: "auto",
            visibility: "hidden",
          },
        });
      }
      return ok({});
    },
  };

  const coordProj = opts.coordinatorProject ?? "proj_pub";
  const coordRepo = opts.projects?.find((p) => p.id === coordProj)?.path;
  let nextThr = 1;
  const threads = {
    get: async (a: { threadId: string }) => ({
      id: a.threadId,
      status: opts.threadStatus ? opts.threadStatus(a.threadId) : "error",
      projectId: coordProj,
      ...(coordRepo
        ? {
            environment: {
              projectId: coordProj,
              hostId: "host_1",
              path: coordRepo,
              isGitRepo: true,
              status: "ready",
            },
          }
        : {}),
    }),
    events: { list: async () => [] },
    queuedMessages: { list: async () => [] },
    send: async (a: { threadId: string; input?: Array<{ text?: string }> }) => {
      sent.push({
        threadId: a.threadId,
        text: (a.input ?? []).map((x) => x.text ?? "").join(""),
      });
      return {};
    },
    stop: async () => ({}),
    output: async () => null,
    update: async () => ({}),
    list: async () => [],
    getPluginMetadata: async () => null,
    spawn: async (args: Record<string, unknown>) => {
      const id = `thr_spawn_${nextThr++}`;
      spawnCalls.push({ ...args, id });
      return { id };
    },
  };

  const loadPolicyForProject = projectPolicyLoads.size
    ? async (pid: string | null | undefined) => {
        const found = pid ? projectPolicyLoads.get(pid) : undefined;
        return {
          ...(found ?? policyLoad),
          projectId: pid ?? null,
          source: found ? ("project" as const) : ("global" as const),
        };
      }
    : undefined;

  const stepsDeps: DispatchStepsDeps = {
    store,
    bbCli,
    threads: threads as unknown as DelegateThreads,
    primaryHostId: async () => "host_1",
    localHostId: async () => "host_1",
    policy: () => policyLoad.policy,
    ...(loadPolicyForProject
      ? {
          policyForProject: (pid: string | null | undefined) =>
            (pid ? projectPolicyLoads.get(pid)?.policy : undefined) ?? policyLoad.policy,
        }
      : {}),
    log,
    t: T_RU,
    now,
    sleep,
    unavailableRoutes: () => new Set(),
    workGraphMode: (pid?: string) => (opts.workGraphMode?.(pid) ?? "off") as any,
  };

  const wd = createWatchdog({
    store,
    bbCli,
    threads: threads as any,
    loadPolicy: async () => policyLoad,
    ...(loadPolicyForProject ? { loadPolicyForProject } : {}),
    dispatch: async (fresh, dOpts) => {
      dispatchCalls.push({ rowId: fresh.id, confirmedProject: dOpts?.confirmedProject });
      return dispatchToRoute(fresh, dOpts ?? {}, stepsDeps);
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
    log,
    t: T_RU,
    now,
    sleep,
    workGraphMode: (pid) => {
      graphModeQueries.push(pid);
      return opts.workGraphMode?.(pid) ?? "off";
    },
  });

  return {
    store,
    wd,
    clock,
    stepsDeps,
    taskShowCalls,
    comments,
    sent,
    spawnCalls,
    graphModeQueries,
    dispatchCalls,
    warnings,
  };
}

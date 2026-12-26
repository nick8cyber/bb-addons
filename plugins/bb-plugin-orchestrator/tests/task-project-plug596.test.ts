/**
 * PLUG-596 (orchestrator.md §49, acceptance/PLUG-596.md):
 * Authoritative task project confirmation (`confirmTaskProject`), retry budget,
 * refusal on tracker silence (`task-project-unavailable`) and missing task
 * (`task-not-found`), watchdog reissue/queue/unspawned handling, `enqueue`
 * repository isolation, and post-write history healing (`healTaskProject`).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  dispatchToRoute,
  runDelegate,
  type DelegateDeps,
  type DelegateThreads,
  type DispatchStepsDeps,
} from "../src/delegate.js";
import { OrchestratorError } from "../src/errors.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { parsePolicy } from "../src/policy.js";
import { compileRolePackFiles, installRolePackRevision } from "../src/role-packs.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  CONFIRM_ATTEMPT_TIMEOUT_MS,
  CONFIRM_RETRY_DELAY_MS,
  CONFIRM_TOTAL_BUDGET_MS,
  confirmTaskProject,
  storedTaskProjectId,
  taskQueueProjectId,
} from "../src/task-project.js";
import { createWatchdog } from "../src/watchdog.js";
import { runEnqueue } from "../src/workgraph.js";
import {
  setSandboxImplementedOverrideForTests,
  zeroLeakGate,
} from "../src/zero-leak-gate.js";
import type { ThreadFacts } from "../src/agent-config.js";
import { makeTempDir } from "./helpers/temp.js";

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
delete process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  setSandboxImplementedOverrideForTests(undefined);
  if (ORIGINAL_BB_THREAD_ID !== undefined) {
    process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
  } else {
    delete process.env.BB_THREAD_ID;
  }
});

const ok = (payload: unknown = {}): BbCliResult => ({
  exitCode: 0,
  stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
  stderr: "",
});

const timeoutResult = (stderr = "timed out"): BbCliResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
  timedOut: true,
});

const notFoundResult = (): BbCliResult => ({
  exitCode: 1,
  stdout: JSON.stringify({ error: { code: "task_not_found", message: "task not found" } }),
  stderr: "task_not_found",
});

const confirmedShow = (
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

const unlinkedShow = (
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

function makeMemStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

function makeFakeClock(initial = Date.now() + 60_000) {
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

function makeGitRepo(prefix: string): { repo: string; remote: string; sha: string } {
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

function installTestPack(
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

const TRUSTED_PRESET = {
  id: "p_trusted",
  name: "p_trusted",
  providerId: "claude-code",
  modelId: "claude-sonnet",
  reasoningLevel: "medium",
  permissionMode: "auto",
  environmentKind: "project-default",
  baseBranch: "main",
};

const PUBLIC_PRESET = {
  id: "p_public",
  name: "p_public",
  providerId: "acp-opencode",
  modelId: "free-model",
  reasoningLevel: "medium",
  permissionMode: "auto",
  environmentKind: "project-default",
  baseBranch: "main",
};

function basePolicy(extra: Record<string, unknown> = {}) {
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

async function createPluginHarness(opts: {
  policy?: string;
  workGraph?: string;
  workGraphProjects?: string;
  projectConfigs?: string;
  language?: "ru" | "en";
  coordinatorProject?: string;
  projects?: Array<{ id: string; path: string; remote?: string }>;
  threads?: Record<string, { id: string; projectId: string; environmentId?: string | null; parentThreadId?: string | null }>;
  envs?: Record<string, { id: string; path: string; mergeBaseBranch?: string }>;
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
    { id: string; projectId: string; environmentId?: string | null; parentThreadId?: string | null }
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
        return ok({
          projects: (opts.projects ?? []).map((p) => ({
            id: p.id,
            name: p.id,
            sources: [{ type: "local_path", path: p.path, hostId: "host_1", isDefault: true }],
          })),
        });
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

// ── §49.1 & §49.4 п.1: confirmTaskProject retry budget and outcomes ─────

test("§49.1 / §49.4 (1): confirmTaskProject pure timeouts run 2 attempts within 20 s; fast errors run 3 attempts", async () => {
  // Pure timeouts: 10 s + 1 s pause + 9 s = 20 s, 2 attempts
  {
    const clock = makeFakeClock();
    const timeoutsSeen: number[] = [];
    const cli: BbCli = {
      run: async (_args, opts) => {
        const t = opts?.timeoutMs ?? CONFIRM_ATTEMPT_TIMEOUT_MS;
        timeoutsSeen.push(t);
        clock.advance(t);
        return timeoutResult("slow tracker");
      },
    };
    const res = await confirmTaskProject(cli, "PLUG-5961", {
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(res.status, "unavailable");
    assert.equal(res.reason, "timeout");
    assert.equal(res.attempts, 2);
    assert.ok(res.elapsedMs <= CONFIRM_TOTAL_BUDGET_MS, `elapsed ${res.elapsedMs} <= 20000`);
    assert.deepEqual(timeoutsSeen, [10_000, 9_000]);
    assert.deepEqual(clock.sleeps, [CONFIRM_RETRY_DELAY_MS]);
  }

  // Fast CLI errors: 3 attempts
  {
    const clock = makeFakeClock();
    let calls = 0;
    const cli: BbCli = {
      run: async () => {
        calls++;
        clock.advance(50);
        return { exitCode: 1, stdout: "", stderr: "connection refused" };
      },
    };
    const res = await confirmTaskProject(cli, "PLUG-5962", {
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(res.status, "unavailable");
    assert.equal(res.reason, "cli");
    assert.equal(res.attempts, 3);
    assert.equal(calls, 3);
    assert.deepEqual(clock.sleeps, [1_000, 1_000]);
  }

  // Invalid responses (ULID without task.key, missing project object)
  {
    const clock = makeFakeClock();
    const cli: BbCli = {
      run: async () => {
        clock.advance(10);
        return ok({ task: { id: "01ULID" }, project: { linkedBbProjectId: "proj_a" } });
      },
    };
    const res = await confirmTaskProject(cli, "01JABCDEF00000000000000000", {
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(res.status, "unavailable");
    assert.equal(res.reason, "invalid-response");
    assert.equal(res.attempts, 3);
  }

  // task_not_found: 1 attempt, no retries
  {
    const clock = makeFakeClock();
    let calls = 0;
    const cli: BbCli = {
      run: async () => {
        calls++;
        return notFoundResult();
      },
    };
    const res = await confirmTaskProject(cli, "PLUG-404", {
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(res.status, "not-found");
    assert.equal(res.attempts, 1);
    assert.equal(calls, 1);
    assert.deepEqual(clock.sleeps, []);
  }
});

// ── §49.4 п.1: first delegation timeout (CLI/tool, with/without role, watchdog state) ──

test("§49.4 (1): timeout on first delegation refuses cleanly, logs one event, and leaves watchdog state untouched", async () => {
  const repo = makeGitRepo("plug596-t1");
  const h = await createPluginHarness({
    coordinatorProject: "proj_coord",
    projects: [{ id: "proj_coord", path: repo.repo, remote: repo.remote }],
    onTasksShow: (_arg, _idx, timeoutMs) => {
      h.clock.advance(timeoutMs ?? 10_000);
      return timeoutResult("tracker down");
    },
  });
  installTestPack(h.store, "spec-pack", "*", { extends: "auditor", git: "none", defaultLevel: "review" });

  // Seed existing coordinator_watchdog_state with nudge_count > 0 and last_nudge_at
  h.store.coordinatorWatchdogEnsure(h.coordId);
  h.db
    .prepare(
      `UPDATE coordinator_watchdog_state
       SET nudge_count = 3, last_nudge_at = 1234567, last_activity_at = 1111111
       WHERE coordinator_thread_id = ?`,
    )
    .run(h.coordId);
  const wdBefore = h.db
    .prepare("SELECT * FROM coordinator_watchdog_state WHERE coordinator_thread_id = ?")
    .get(h.coordId);

  // Also test a coordinator WITHOUT a watchdog row
  const coordNoRow = "thr_coord_norow";
  h.store.setThreadRole(coordNoRow, "orchestrator", "owner");
  // Register it in fake SDK via a second harness or inline check
  const hNoRow = await createPluginHarness({
    coordinatorProject: "proj_coord",
    projects: [{ id: "proj_coord", path: repo.repo, remote: repo.remote }],
    onTasksShow: (_arg, _idx, timeoutMs) => {
      hNoRow.clock.advance(timeoutMs ?? 10_000);
      return timeoutResult("tracker down");
    },
  });
  installTestPack(hNoRow.store, "spec-pack", "*", { extends: "auditor", git: "none", defaultLevel: "review" });
  assert.equal(hNoRow.store.coordinatorWatchdogGet(hNoRow.coordId), undefined);

  const cases: Array<{ label: string; run: (harness: typeof h) => Promise<any> }> = [
    {
      label: "cli without role",
      run: async (harness) => {
        const r = await harness.host.harness.runCli(
          ["delegate", "PLUG-5961", "--level", "simple", "--json"],
          { threadId: harness.coordId, projectId: harness.coordProj },
        );
        assert.equal(r.exitCode, 1);
        return JSON.parse(r.stdout);
      },
    },
    {
      label: "cli with role",
      run: async (harness) => {
        const r = await harness.host.harness.runCli(
          ["delegate", "PLUG-5961", "--role", "spec-pack", "--json"],
          { threadId: harness.coordId, projectId: harness.coordProj },
        );
        assert.equal(r.exitCode, 1);
        return JSON.parse(r.stdout);
      },
    },
    {
      label: "tool without role",
      run: async (harness) =>
        JSON.parse(
          String(
            await harness.host.harness.callAgentTool(
              "orchestrator_delegate",
              { taskKey: "PLUG-5961", level: "simple" },
              { threadId: harness.coordId },
            ),
          ),
        ),
    },
    {
      label: "tool with role",
      run: async (harness) =>
        JSON.parse(
          String(
            await harness.host.harness.callAgentTool(
              "orchestrator_delegate",
              { taskKey: "PLUG-5961", role: "spec-pack" },
              { threadId: harness.coordId },
            ),
          ),
        ),
    },
  ];

  for (const tc of cases) {
    const eventsBefore = h.store.listEvents("task-project.unavailable").length;
    const callsBefore = h.calls.length;
    const body = await tc.run(h);
    assert.equal(body.ok, false, tc.label);
    assert.equal(body.error.code, "task-project-unavailable", tc.label);
    assert.equal(body.error.details.reason, "timeout", tc.label);
    assert.equal(body.error.details.attempts, 2, tc.label);
    assert.ok(body.error.details.elapsedMs <= 20_000, tc.label);
    assert.match(body.error.message, /команда не выполнена/, tc.label);
    assert.match(body.error.hint, /повтори ту же команду через минуту/, tc.label);

    const newCalls = h.calls.slice(callsBefore);
    assert.ok(
      newCalls.every((c) => c.args[0] === "tasks" && c.args[1] === "show"),
      `${tc.label}: only tasks show should be called, got ${JSON.stringify(newCalls)}`,
    );
    assert.equal(h.store.list().length, 0, tc.label);
    assert.equal(h.store.getTask("PLUG-5961"), null, tc.label);
    assert.equal(h.store.listTransitions("PLUG-5961").length, 0, tc.label);
    assert.equal(h.spawnCalls.length, 0, tc.label);

    const unavailEvents = h.store.listEvents("task-project.unavailable");
    assert.equal(unavailEvents.length, eventsBefore + 1, tc.label);
    const evPayload = JSON.parse(unavailEvents[0]!.payload ?? "{}");
    assert.equal(evPayload.taskKey, "PLUG-5961");
    assert.equal(evPayload.reason, "timeout");
    assert.equal(evPayload.attempts, 2);
    assert.equal(evPayload.caller, "delegate");

    // Watchdog row byte-for-byte identical
    const wdAfter = h.db
      .prepare("SELECT * FROM coordinator_watchdog_state WHERE coordinator_thread_id = ?")
      .get(h.coordId);
    assert.deepEqual(wdAfter, wdBefore, `${tc.label}: coordinator_watchdog_state must not change`);

    // Coordinator without row still has no row
    const body2 = await tc.run(hNoRow);
    assert.equal(body2.error.code, "task-project-unavailable", tc.label);
    assert.equal(hNoRow.store.coordinatorWatchdogGet(hNoRow.coordId), undefined, tc.label);
  }

  // Control: confirmed project + later refusal (role-pack-not-found / graph-required) marks watchdog ONCE
  const hCtrl = await createPluginHarness({
    workGraph: "strict",
    onTasksShow: (k) => confirmedShow(k, "proj_task"),
  });
  assert.equal(hCtrl.store.coordinatorWatchdogGet(hCtrl.coordId), undefined);
  const rPack = await hCtrl.host.harness.runCli(
    ["delegate", "PLUG-CTRL1", "--role", "missing-pack", "--json"],
    { threadId: hCtrl.coordId },
  );
  assert.equal(JSON.parse(rPack.stdout).error.code, "role-pack-not-found");
  assert.ok(hCtrl.store.coordinatorWatchdogGet(hCtrl.coordId)?.last_activity_at);

  const hCtrl2 = await createPluginHarness({
    workGraph: "strict",
    onTasksShow: (k) => confirmedShow(k, "proj_task"),
  });
  assert.equal(hCtrl2.store.coordinatorWatchdogGet(hCtrl2.coordId), undefined);
  const rGraph = await hCtrl2.host.harness.runCli(
    ["delegate", "PLUG-CTRL2", "--level", "simple", "--json"],
    { threadId: hCtrl2.coordId },
  );
  assert.equal(JSON.parse(rGraph.stdout).error.code, "graph-required");
  assert.ok(hCtrl2.store.coordinatorWatchdogGet(hCtrl2.coordId)?.last_activity_at);
});

test("§49.4 (1): merge autofix on tracker timeout fails cleanly with mg.conflictFixFailed and merge-autofix", async () => {
  const base = makeGitRepo("plug596-merge");
  // Create a conflicting branch `work` and executor branch `bb/plug-m1`
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(base.repo, "checkout", "-b", "work");
  writeFileSync(join(base.repo, "README.md"), "# Coordinator change\n");
  git(base.repo, "add", "README.md");
  git(base.repo, "commit", "-m", "coord edit");

  const execWt = join(makeTempDir("plug596-merge-wt-"), "exec");
  git(base.repo, "worktree", "add", "-b", "bb/plug-m1", execWt, base.sha);
  writeFileSync(join(execWt, "README.md"), "# Executor conflicting change\n");
  git(execWt, "add", "README.md");
  git(execWt, "commit", "-m", "exec edit");
  const execSha = git(execWt, "rev-parse", "HEAD");

  const h = await createPluginHarness({
    coordinatorProject: "proj_coord",
    projects: [{ id: "proj_coord", path: base.repo, remote: base.remote }],
    threads: {
      thr_coord: { id: "thr_coord", projectId: "proj_coord", environmentId: "env_coord" },
      thr_exec_done: { id: "thr_exec_done", projectId: "proj_coord", environmentId: "env_exec" },
    },
    envs: {
      env_coord: { id: "env_coord", path: base.repo, mergeBaseBranch: "main" },
      env_exec: { id: "env_exec", path: execWt, mergeBaseBranch: "main" },
    },
    onTasksShow: (_arg, _idx, timeoutMs) => {
      h.clock.advance(timeoutMs ?? 10_000);
      return timeoutResult("tracker down");
    },
  });
  await h.host.harness.behavior.setSettings({ mergeAutofix: true });

  const doneRow = h.store.insert({
    taskKey: "PLUG-M1",
    projectId: "proj_coord",
    coordinatorThreadId: h.coordId,
    level: "simple",
    route: "trusted",
    preset: "p_trusted",
    provider: "claude-code",
    round: 1,
  });
  h.store.setThreadInfo(doneRow.id, "thr_exec_done");
  h.store.setStatus(doneRow.id, "done");
  h.store.setRoundResult(doneRow.id, {
    envId: "env_exec",
    branch: "bb/plug-m1",
    sha: execSha,
    commits: 1,
    dirty: false,
  });

  const mergeRes = await h.host.harness.runCli(["merge", "PLUG-M1", "--json"], {
    threadId: h.coordId,
    projectId: "proj_coord",
  });
  assert.equal(mergeRes.exitCode, 0, mergeRes.stdout + mergeRes.stderr);
  const body = JSON.parse(mergeRes.stdout);
  assert.equal(body.mergeStatus, "conflict");
  assert.equal(h.store.list().length, 1, "no new delegation row inserted on autofix timeout");
  const updated = h.store.get(doneRow.id)!;
  assert.ok(h.store.findSetupError(updated, "merge-autofix"));
  assert.equal(h.sentMessages.length, 1);
  assert.match(h.sentMessages[0]!.text, /конфликт; автозаход разбора не раздался/);
  const ev = h.store.listEvents("task-project.unavailable");
  assert.equal(ev.length, 1);
  assert.equal(JSON.parse(ev[0]!.payload ?? "{}").caller, "delegate");
});

// ── §49.4 п.2: success on second attempt ────────────────────────────────

test("§49.4 (2): success on attempt 2 dispatches in tracker project, writes shadow row, and records task-project.retried", async () => {
  const repo = makeGitRepo("plug596-t2");
  const h = await createPluginHarness({
    workGraph: "shadow",
    coordinatorProject: "proj_coord",
    projects: [{ id: "proj_tracker", path: repo.repo, remote: repo.remote }],
    onTasksShow: (key, idx) => {
      if (idx === 1) {
        h.clock.advance(200);
        return { exitCode: 1, stdout: "", stderr: "temporary glitch" };
      }
      return confirmedShow(key, "proj_tracker");
    },
  });

  const r = await h.host.harness.runCli(
    ["delegate", "PLUG-5962", "--level", "simple", "--no-code", "--json"],
    { threadId: h.coordId, projectId: "proj_coord" },
  );
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const res = JSON.parse(r.stdout);
  assert.equal(res.ok, true);
  assert.equal(h.store.get(res.delegationId)?.project_id, "proj_tracker");
  assert.equal(h.spawnCalls[0]?.projectId, "proj_tracker");
  assert.equal(h.store.getTask("PLUG-5962")?.project_id, "proj_tracker");

  const retried = h.store.listEvents("task-project.retried");
  assert.equal(retried.length, 1);
  const payload = JSON.parse(retried[0]!.payload ?? "{}");
  assert.equal(payload.taskKey, "PLUG-5962");
  assert.equal(payload.attempts, 2);
  assert.ok(payload.elapsedMs >= 1_200);
  assert.equal(h.store.listEvents("task-project.unavailable").length, 0);

  // Success on attempt 1 records NEITHER event
  const hFirst = await createPluginHarness({
    coordinatorProject: "proj_coord",
    projects: [{ id: "proj_tracker", path: repo.repo, remote: repo.remote }],
    onTasksShow: (key) => confirmedShow(key, "proj_tracker"),
  });
  const r1 = await hFirst.host.harness.runCli(
    ["delegate", "PLUG-5962B", "--level", "simple", "--no-code", "--json"],
    { threadId: hFirst.coordId, projectId: "proj_coord" },
  );
  assert.equal(r1.exitCode, 0, r1.stdout + r1.stderr);
  assert.equal(hFirst.store.listEvents("task-project.retried").length, 0);
  assert.equal(hFirst.store.listEvents("task-project.unavailable").length, 0);
});

// ── §49.4 п.3: unlinked vs silence vs not-found (CLI & tool, role & policy level pack) ──

test("§49.4 (3): unlinked vs silence vs task_not_found across CLI/tool and role/policy packs", async () => {
  const repo = makeGitRepo("plug596-t3");
  const policyWithLevelPack = basePolicy({
    levels: {
      simple: { chain: ["trusted"], autoFallback: true },
      review: { role: "auditor", chain: ["trusted"], autoFallback: true, rolePack: "lvl-pack" },
      pubonly: { role: "auditor", chain: ["pub"], autoFallback: true },
    },
  });

  // (a) unlinked: 1 attempt, spawns in coord project A, no task_queue row, public refused
  for (const surface of ["cli", "tool"] as const) {
    for (const via of ["flag-role", "policy-level"] as const) {
      const h = await createPluginHarness({
        policy: policyWithLevelPack,
        workGraph: "shadow",
        coordinatorProject: "proj_a",
        projects: [{ id: "proj_a", path: repo.repo, remote: repo.remote }],
        onTasksShow: (key) => unlinkedShow(key, { taskProjectId: "trk_1", projectId: "trk_2" }),
      });
      installTestPack(h.store, "flag-pack", "proj_a", { extends: "auditor", git: "none", defaultLevel: "review" });
      installTestPack(h.store, "lvl-pack", "proj_a", { extends: "auditor", git: "none", defaultLevel: "review" });

      const key = `PLUG-3A-${surface === "cli" ? "1" : "2"}`;
      const body =
        surface === "cli"
          ? JSON.parse(
              (
                await h.host.harness.runCli(
                  via === "flag-role"
                    ? ["delegate", key, "--role", "flag-pack", "--json"]
                    : ["delegate", key, "--level", "review", "--json"],
                  { threadId: h.coordId },
                )
              ).stdout,
            )
          : JSON.parse(
              String(
                await h.host.harness.callAgentTool(
                  "orchestrator_delegate",
                  via === "flag-role" ? { taskKey: key, role: "flag-pack" } : { taskKey: key, level: "review" },
                  { threadId: h.coordId },
                ),
              ),
            );
      assert.equal(body.ok, true, `${surface}/${via}: ${JSON.stringify(body)}`);
      assert.equal(h.store.get(body.delegationId)?.project_id, "proj_a");
      assert.equal(h.spawnCalls[0]?.projectId, "proj_a");
      assert.equal(h.store.getTask(key), null, "unlinked must not create a shadow task_queue row");
      assert.equal(h.store.listEvents("task-project.retried").length, 0);

      // public route refused with private-project
      const pubBody = JSON.parse(
        String(
          await h.host.harness.callAgentTool(
            "orchestrator_delegate",
            { taskKey: `${key}P`, level: "pubonly", role: "flag-pack" },
            { threadId: h.coordId },
          ),
        ),
      );
      assert.equal(pubBody.ok, false);
      assert.equal(pubBody.error.code, "sandbox-not-implemented");
      assert.deepEqual(pubBody.error.details.reasons, ["private-project"]);
    }
  }

  // (b) Same dispatch with silence -> task-project-unavailable, 0 rows, 0 spawns
  for (const via of ["flag-role", "policy-level"] as const) {
    const h = await createPluginHarness({
      policy: policyWithLevelPack,
      coordinatorProject: "proj_a",
      projects: [{ id: "proj_a", path: repo.repo, remote: repo.remote }],
      onTasksShow: (_k, _i, timeoutMs) => {
        h.clock.advance(timeoutMs ?? 10_000);
        return timeoutResult();
      },
    });
    installTestPack(h.store, "flag-pack", "proj_a", { extends: "auditor", git: "none", defaultLevel: "review" });
    installTestPack(h.store, "lvl-pack", "proj_a", { extends: "auditor", git: "none", defaultLevel: "review" });

    const body = JSON.parse(
      String(
        await h.host.harness.callAgentTool(
          "orchestrator_delegate",
          via === "flag-role" ? { taskKey: "PLUG-3B", role: "flag-pack" } : { taskKey: "PLUG-3B", level: "review" },
          { threadId: h.coordId },
        ),
      ),
    );
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "task-project-unavailable");
    assert.equal(h.store.list().length, 0);
    assert.equal(h.spawnCalls.length, 0);
  }

  // (c) unlinked without pack -> legacy dispatch-failed
  {
    const h = await createPluginHarness({
      coordinatorProject: "proj_a",
      projects: [{ id: "proj_a", path: repo.repo, remote: repo.remote }],
      onTasksShow: (key) => unlinkedShow(key),
    });
    const body = JSON.parse(
      String(
        await h.host.harness.callAgentTool(
          "orchestrator_delegate",
          { taskKey: "PLUG-3C", level: "simple" },
          { threadId: h.coordId },
        ),
      ),
    );
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "dispatch-failed");
    assert.match(body.error.message, /project is not linked to a bb project/);
  }

  // (d) task_not_found -> 1 attempt, task-not-found, 0 events, watchdog untouched
  {
    const h = await createPluginHarness({
      coordinatorProject: "proj_a",
      onTasksShow: () => notFoundResult(),
    });
    h.store.coordinatorWatchdogEnsure(h.coordId);
    h.db
      .prepare("UPDATE coordinator_watchdog_state SET nudge_count = 2, last_nudge_at = 999 WHERE coordinator_thread_id = ?")
      .run(h.coordId);
    const wdBefore = h.db
      .prepare("SELECT * FROM coordinator_watchdog_state WHERE coordinator_thread_id = ?")
      .get(h.coordId);

    const body = JSON.parse(
      String(
        await h.host.harness.callAgentTool(
          "orchestrator_delegate",
          { taskKey: "PLUG-3D", level: "simple" },
          { threadId: h.coordId },
        ),
      ),
    );
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "task-not-found");
    assert.equal(h.calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "show").length, 1);
    assert.equal(h.store.listEvents().length, 0);
    assert.deepEqual(
      h.db
        .prepare("SELECT * FROM coordinator_watchdog_state WHERE coordinator_thread_id = ?")
        .get(h.coordId),
      wdBefore,
    );
  }
});

// ── §49.4 п.4: Watchdog (a)-(g) under both states of ZERO_LEAK_SANDBOX_AVAILABLE ──

test("§49.3 п.3: zeroLeakGate treats empty projectId as unconfirmedRepository in both sandbox states", () => {
  const policy = parsePolicy(basePolicy({ publicProjects: ["proj_pub"] })).policy!;
  const pubRoute = policy.routes.pub!;
  for (const sandboxImplementedOverride of [false, true]) {
    const res = zeroLeakGate({
      route: pubRoute,
      routeName: "pub",
      projectId: "",
      policy,
      sandboxAvailable: true,
      sandboxImplementedOverride,
    });
    assert.equal(res.allowed, false, `sandbox=${sandboxImplementedOverride}`);
    assert.equal(res.error.code, "sandbox-not-implemented");
    assert.deepEqual(res.reasons, ["private-project"]);
  }
});

function makeWatchdogHarness(opts: {
  policyText?: string;
  onTasksShow: (key: string, callIndex: number, timeoutMs?: number) => BbCliResult | Promise<BbCliResult>;
  workGraphMode?: (pid?: string | null) => string;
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

  const taskShowCalls: string[] = [];
  const comments: Array<{ taskKey: string; body: string }> = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  const spawnCalls: Array<Record<string, unknown>> = [];
  const graphModeQueries: Array<string | null | undefined> = [];
  const dispatchCalls: Array<{ rowId: number; confirmedProject: unknown }> = [];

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

  let nextThr = 1;
  const threads = {
    get: async (a: { threadId: string }) => ({
      id: a.threadId,
      status: "error",
      projectId: "proj_pub",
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

  const stepsDeps: DispatchStepsDeps = {
    store,
    bbCli,
    threads: threads as unknown as DelegateThreads,
    primaryHostId: async () => "host_1",
    policy: () => policyLoad.policy,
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
    dispatch: async (fresh, dOpts) => {
      dispatchCalls.push({ rowId: fresh.id, confirmedProject: dOpts?.confirmedProject });
      return dispatchToRoute(fresh, dOpts ?? {}, stepsDeps);
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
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
  };
}

test("§49.4 (4a-4f): watchdog handles tracker silence and task_not_found across selection, reissue, queue retry, and unspawned reissue", async () => {
  for (const sandboxOn of [false, true]) {
    setSandboxImplementedOverrideForTests(sandboxOn);

    // (a) [pub, trusted], silent on selection -> skips pub, picks trusted; recovers on launch
    {
      let confirmCount = 0;
      const h = makeWatchdogHarness({
        onTasksShow: (key, _idx, timeoutMs) => {
          // First 2 attempts (selection) time out; next call (launch confirm) + final pre-spawn succeed
          confirmCount++;
          if (confirmCount <= 2) {
            h.clock.advance(timeoutMs ?? 10_000);
            return timeoutResult();
          }
          return confirmedShow(key, "proj_real");
        },
      });
      const r0 = h.store.insert({
        taskKey: "WD-4A",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "mixed",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h.store.setThreadInfo(r0.id, "thr_r0");
      h.store.setStatus(r0.id, "running");

      await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
      assert.equal(h.spawnCalls.length, 1, `sandbox=${sandboxOn}`);
      assert.equal(h.spawnCalls[0]?.projectId, "proj_real");
      assert.equal(h.store.listEvents("task-project.unavailable").length, 0);
      // 2 failed attempts (selection) + 1 confirm (launch) + 1 final pre-spawn card read = 4 tasks show calls
      // No third confirmTaskProject read for reissue row project!
      assert.equal(h.dispatchCalls.length, 1);
      assert.equal(h.dispatchCalls[0]?.confirmedProject, undefined);
      assert.equal(h.taskShowCalls.length, 4);
    }

    // (b) Silent at launch: (1) reissue, (2) queue retry, (3) unspawned reissue
    {
      // (b1) reissue (silent at selection & launch on trusted)
      const h1 = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          h1.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        },
      });
      const r0 = h1.store.insert({
        taskKey: "WD-4B1",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h1.store.setThreadInfo(r0.id, "thr_r0");
      h1.store.setStatus(r0.id, "running");
      await h1.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");

      const fresh = h1.store.delegationsByTask("WD-4B1").find((d) => d.reissue_of === r0.id)!;
      assert.ok(fresh);
      assert.equal(h1.spawnCalls.length, 0);
      assert.equal(fresh.status, "failed");
      assert.equal(fresh.retry_count, 0);
      assert.ok(h1.store.findSetupError(fresh, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h1.store.heldGroups(h1.clock.now()).size, 0);
      assert.equal(h1.sent.length, 1);
      assert.match(h1.sent[0]!.text, /task-project-unavailable/);
      assert.match(h1.sent[0]!.text, /delegate/);
      assert.equal(h1.store.listEvents("task-project.unavailable").length, 1);
      assert.equal(JSON.parse(h1.store.listEvents("task-project.unavailable")[0]!.payload ?? "{}").caller, "watchdog");

      // Next reconcile tick does nothing
      const sentCount = h1.sent.length;
      const rowsCount = h1.store.list().length;
      h1.clock.advance(10 * 60_000);
      await h1.wd.reconcile();
      assert.equal(h1.spawnCalls.length, 0);
      assert.equal(h1.sent.length, sentCount);
      assert.equal(h1.store.list().length, rowsCount);

      // (b2) queue retry
      const h2 = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          h2.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        },
      });
      const qRow = h2.store.insert({
        taskKey: "WD-4B2",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h2.store.setQueuedAt(qRow.id, h2.clock.now());
      await h2.wd.reconcile();
      const qAfter = h2.store.get(qRow.id)!;
      assert.equal(h2.spawnCalls.length, 0);
      assert.equal(qAfter.status, "failed");
      assert.equal(qAfter.retry_count, 0);
      assert.ok(h2.store.findSetupError(qAfter, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h2.sent.length, 1);
      assert.match(h2.sent[0]!.text, /task-project-unavailable/);
      assert.equal(h2.store.listEvents("task-project.unavailable").length, 1);
      await h2.wd.reconcile();
      assert.equal(h2.sent.length, 1);

      // (b3) unspawned reissue row without thread_id
      const h3 = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          h3.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        },
      });
      const oldRow = h3.store.insert({
        taskKey: "WD-4B3",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h3.store.setStatus(oldRow.id, "failed");
      const reissued = h3.store.reissue(oldRow.id, {
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        projectId: "proj_pub",
      })!;
      h3.clock.advance(10 * 60_000);
      await h3.wd.reconcile();
      const rAfter = h3.store.get(reissued.id)!;
      assert.equal(h3.spawnCalls.length, 0);
      assert.equal(rAfter.status, "failed");
      assert.equal(rAfter.retry_count, 0);
      assert.ok(h3.store.findSetupError(rAfter, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h3.sent.length, 1);
      assert.match(h3.sent[0]!.text, /task-project-unavailable/);
      assert.equal(h3.store.listEvents("task-project.unavailable").length, 1);
      await h3.wd.reconcile();
      assert.equal(h3.sent.length, 1);
    }

    // (c) [pub] only, tracker silent -> no reissue row, old row keeps outcome, closed with not-reissuable
    {
      const h = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          h.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        },
      });
      const r0 = h.store.insert({
        taskKey: "WD-4C",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "pubonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h.store.setThreadInfo(r0.id, "thr_r0");
      h.store.setStatus(r0.id, "running");
      await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");

      assert.equal(h.store.delegationsByTask("WD-4C").length, 1, "no reissue row created");
      const cur = h.store.get(r0.id)!;
      assert.equal(cur.status, "failed");
      assert.ok(h.store.findSetupError(cur, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0]!.text, /task-project-unavailable/);
      assert.doesNotMatch(h.sent[0]!.text, /private-project/);
      assert.equal(h.store.listEvents("task-project.unavailable").length, 1);
    }

    // (d) Role pack + unlinked vs silence vs tracker project ID in delegations.project_id
    {
      // pack + unlinked -> spawns in plan project
      const hOk = makeWatchdogHarness({
        onTasksShow: (k) => unlinkedShow(k, { taskProjectId: "trk_id" }),
      });
      const pack = installTestPack(hOk.store, "pack-4d", "*", { extends: "auditor", git: "none" });
      const r0 = hOk.store.insert({
        taskKey: "WD-4D1",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
        rolePack: { packId: "pack-4d", rev: pack.revId, baseSha: "a".repeat(40), targetUrl: null, targetBranch: null },
      });
      hOk.store.setThreadInfo(r0.id, "thr_r0");
      hOk.store.setStatus(r0.id, "running");
      await hOk.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
      assert.equal(hOk.spawnCalls.length, 1);
      assert.equal(hOk.spawnCalls[0]?.projectId, "proj_pub");

      // pack + silence -> spawn 0, failed, closed
      const hSil = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          hSil.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        },
      });
      const pack2 = installTestPack(hSil.store, "pack-4d", "*", { extends: "auditor", git: "none" });
      const rSil = hSil.store.insert({
        taskKey: "WD-4D2",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
        rolePack: { packId: "pack-4d", rev: pack2.revId, baseSha: "a".repeat(40), targetUrl: null, targetBranch: null },
      });
      hSil.store.setThreadInfo(rSil.id, "thr_rsil");
      hSil.store.setStatus(rSil.id, "running");
      await hSil.wd.onThreadFailed({ id: "thr_rsil", status: "error" }, "boom");
      assert.equal(hSil.spawnCalls.length, 0);
      const freshSil = hSil.store.delegationsByTask("WD-4D2").find((d) => d.reissue_of === rSil.id)!;
      assert.equal(freshSil.status, "failed");
      assert.ok(hSil.store.findSetupError(freshSil, "chain-exhausted")?.message.startsWith("not-reissuable@"));

      // pack + unlinked + delegations.project_id holds trackerProjectId -> spawn 0, dispatch-failed
      const hTrk = makeWatchdogHarness({
        onTasksShow: (k) => unlinkedShow(k, { taskProjectId: "trk_only_id" }),
      });
      const pack3 = installTestPack(hTrk.store, "pack-4d", "*", { extends: "auditor", git: "none" });
      const rTrk = hTrk.store.insert({
        taskKey: "WD-4D3",
        projectId: "trk_only_id",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
        rolePack: { packId: "pack-4d", rev: pack3.revId, baseSha: "a".repeat(40), targetUrl: null, targetBranch: null },
      });
      hTrk.store.setThreadInfo(rTrk.id, "thr_rtrk");
      hTrk.store.setStatus(rTrk.id, "running");
      await hTrk.wd.onThreadFailed({ id: "thr_rtrk", status: "error" }, "boom");
      assert.equal(hTrk.spawnCalls.length, 0);
      assert.equal(hTrk.sent.length, 1);
      assert.match(hTrk.sent[0]!.text, /project is not linked to a bb project/);
    }

    // (e) task_not_found at selection -> no reissue row even though trusted is available, no comment, no task-project.* events
    {
      const h = makeWatchdogHarness({ onTasksShow: () => notFoundResult() });
      const r0 = h.store.insert({
        taskKey: "WD-4E1",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "mixed",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h.store.setThreadInfo(r0.id, "thr_r0");
      h.store.setStatus(r0.id, "running");
      await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");

      assert.equal(h.store.delegationsByTask("WD-4E1").length, 1);
      const cur = h.store.get(r0.id)!;
      assert.equal(cur.status, "failed");
      assert.ok(h.store.findSetupError(cur, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h.spawnCalls.length, 0);
      assert.equal(h.sent.length, 1);
      assert.match(h.sent[0]!.text, /task-not-found/);
      assert.doesNotMatch(h.sent[0]!.text, /трекер не ответил/);
      assert.match(h.sent[0]!.text, /повторять `delegate` не нужно/);
      assert.equal(h.comments.length, 0, "must not comment on non-existent task");
      assert.equal(h.store.listEvents("task-project.unavailable").length, 0);
      assert.equal(h.store.listEvents("task-project.retried").length, 0);

      // With autoFallback off -> legacy reason auto-fallback-off
      const hOff = makeWatchdogHarness({ onTasksShow: () => notFoundResult() });
      const rOff = hOff.store.insert({
        taskKey: "WD-4E2",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "noauto",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      hOff.store.setThreadInfo(rOff.id, "thr_roff");
      hOff.store.setStatus(rOff.id, "running");
      await hOff.wd.onThreadFailed({ id: "thr_roff", status: "error" }, "boom");
      const curOff = hOff.store.get(rOff.id)!;
      assert.ok(hOff.store.findSetupError(curOff, "chain-exhausted")?.message.startsWith("auto-fallback-off@"));
    }

    // (f) task_not_found at launch: reissue (silent at selection, not-found at launch), queue retry, unspawned reissue
    {
      // (f1) reissue
      let c1 = 0;
      const h1 = makeWatchdogHarness({
        onTasksShow: (_k, _i, timeoutMs) => {
          c1++;
          if (c1 <= 2) {
            h1.clock.advance(timeoutMs ?? 10_000);
            return timeoutResult();
          }
          return notFoundResult();
        },
      });
      const r0 = h1.store.insert({
        taskKey: "WD-4F1",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h1.store.setThreadInfo(r0.id, "thr_r0");
      h1.store.setStatus(r0.id, "running");
      await h1.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
      const f1 = h1.store.delegationsByTask("WD-4F1").find((d) => d.reissue_of === r0.id)!;
      assert.equal(h1.spawnCalls.length, 0);
      assert.equal(f1.status, "failed");
      assert.equal(f1.retry_count, 0);
      assert.ok(h1.store.findSetupError(f1, "chain-exhausted")?.message.startsWith("not-reissuable@"));
      assert.equal(h1.comments.length, 0);
      assert.equal(h1.sent.length, 1);
      assert.match(h1.sent[0]!.text, /task-not-found/);
      assert.equal(h1.store.listEvents("task-project.unavailable").length, 0);
      h1.clock.advance(10 * 60_000);
      await h1.wd.reconcile();
      assert.equal(h1.sent.length, 1);

      // (f2) queue retry
      const h2 = makeWatchdogHarness({ onTasksShow: () => notFoundResult() });
      const q2 = h2.store.insert({
        taskKey: "WD-4F2",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h2.store.setQueuedAt(q2.id, h2.clock.now());
      await h2.wd.reconcile();
      assert.equal(h2.store.get(q2.id)!.status, "failed");
      assert.equal(h2.comments.length, 0);
      assert.equal(h2.sent.length, 1);
      assert.match(h2.sent[0]!.text, /task-not-found/);
      await h2.wd.reconcile();
      assert.equal(h2.sent.length, 1);

      // (f3) unspawned reissue
      const h3 = makeWatchdogHarness({ onTasksShow: () => notFoundResult() });
      const o3 = h3.store.insert({
        taskKey: "WD-4F3",
        projectId: "proj_pub",
        coordinatorThreadId: "thr_coord",
        level: "trustedonly",
        route: "r0",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
        noCode: true,
      });
      h3.store.setStatus(o3.id, "failed");
      const re3 = h3.store.reissue(o3.id, {
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        projectId: "proj_pub",
      })!;
      h3.clock.advance(10 * 60_000);
      await h3.wd.reconcile();
      assert.equal(h3.store.get(re3.id)!.status, "failed");
      assert.equal(h3.store.get(re3.id)!.retry_count, 0);
      assert.equal(h3.comments.length, 0);
      assert.equal(h3.sent.length, 1);
      assert.match(h3.sent[0]!.text, /task-not-found/);
      await h3.wd.reconcile();
      assert.equal(h3.sent.length, 1);
    }
  }
  setSandboxImplementedOverrideForTests(undefined);
});

// ── §49.4 п.4(ж) + design_check note #2: reissue row project, read count, heal count ──

test("§49.4 (4ж): reissue row project follows selection outcome, reads tracker once, and heals only when eligible", async (t) => {
  // Case 1: confirmed A, task_queue and completed row have B -> new row A, spawn A, graphMode(A), queue untouched (B), healTaskProject NOT called
  {
    const h = makeWatchdogHarness({
      onTasksShow: (k) => confirmedShow(k, "proj_A"),
    });
    const healSpy = t.mock.method(h.store, "healTaskProject");
    h.store.insertTask({
      taskKey: "WD-4G1",
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "simple",
      confirmationMode: "auto",
    });
    const r0 = h.store.insert({
      taskKey: "WD-4G1",
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      level: "trustedonly",
      route: "r0",
      preset: "p_trusted",
      provider: "claude-code",
      round: 1,
    });
    h.store.setThreadInfo(r0.id, "thr_r0");
    h.store.setStatus(r0.id, "running");

    await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
    const fresh = h.store.delegationsByTask("WD-4G1").find((d) => d.reissue_of === r0.id)!;
    assert.equal(fresh.project_id, "proj_A");
    assert.equal(h.spawnCalls[0]?.projectId, "proj_A");
    assert.ok(h.graphModeQueries.includes("proj_A"));
    assert.equal(h.store.getTask("WD-4G1")?.project_id, "proj_B");
    assert.equal(healSpy.mock.callCount(), 0);
    assert.equal((h.dispatchCalls[0]?.confirmedProject as any)?.status, "confirmed");
    // 1 confirm at selection + 1 pre-spawn card read = 2 total (0 extra confirm reads)
    assert.equal(h.taskShowCalls.length, 2);
  }

  // Case 2: confirmed A, NO task_queue row, history B -> new row A, completed rows healed to A (healTaskProject called once)
  {
    const h = makeWatchdogHarness({
      onTasksShow: (k) => confirmedShow(k, "proj_A"),
    });
    const healSpy = t.mock.method(h.store, "healTaskProject");
    const hist = h.store.insert({
      taskKey: "WD-4G2",
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      level: "trustedonly",
      route: "r0",
      preset: "p_trusted",
      provider: "claude-code",
      round: 1,
      noCode: true,
    });
    h.store.setStatus(hist.id, "done");
    const r0 = h.store.insert({
      taskKey: "WD-4G2",
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      level: "trustedonly",
      route: "r0",
      preset: "p_trusted",
      provider: "claude-code",
      round: 2,
      noCode: true,
    });
    h.store.setThreadInfo(r0.id, "thr_r0");
    h.store.setStatus(r0.id, "running");

    await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
    const fresh = h.store.delegationsByTask("WD-4G2").find((d) => d.reissue_of === r0.id)!;
    assert.equal(fresh.project_id, "proj_A");
    assert.equal(healSpy.mock.callCount(), 1);
    assert.equal(h.store.get(hist.id)?.project_id, "proj_A");
    assert.equal(h.store.get(r0.id)?.project_id, "proj_A");
    assert.equal(h.taskShowCalls.length, 2);
  }

  // Case 3: unlinked with pack, completed row A, no queue row (and separately queue row with trackerProjectId)
  for (const withTrackerIdInQueue of [false, true]) {
    const h = makeWatchdogHarness({
      onTasksShow: (k) => unlinkedShow(k, { taskProjectId: "trk_bad", projectId: "trk_bad_2" }),
    });
    const healSpy = t.mock.method(h.store, "healTaskProject");
    const pack = installTestPack(h.store, "pack-4g3", "*", { extends: "auditor", git: "none" });
    if (withTrackerIdInQueue) {
      h.store.insertTask({
        taskKey: "WD-4G3",
        projectId: "trk_bad",
        coordinatorThreadId: "thr_coord",
        route: "feature",
        level: "simple",
        confirmationMode: "auto",
      });
    }
    const r0 = h.store.insert({
      taskKey: "WD-4G3",
      projectId: "proj_A",
      coordinatorThreadId: "thr_coord",
      level: "trustedonly",
      route: "r0",
      preset: "p_trusted",
      provider: "claude-code",
      round: 1,
      noCode: true,
      rolePack: { packId: "pack-4g3", rev: pack.revId, baseSha: "a".repeat(40), targetUrl: null, targetBranch: null },
    });
    h.store.setThreadInfo(r0.id, "thr_r0");
    h.store.setStatus(r0.id, "running");

    await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
    const fresh = h.store.delegationsByTask("WD-4G3").find((d) => d.reissue_of === r0.id)!;
    assert.equal(fresh.project_id, "proj_A");
    assert.equal(h.spawnCalls[0]?.projectId, "proj_A");
    assert.equal(healSpy.mock.callCount(), 0);
    assert.equal((h.dispatchCalls[0]?.confirmedProject as any)?.status, "unlinked");
    assert.equal(h.taskShowCalls.length, 2);
  }

  // Case 4: unavailable at selection, task_queue has A, completed row has B -> new row A,
  // dispatch called WITHOUT confirmedProject, AND healTaskProject NOT called (design_check note #2!)
  {
    let n = 0;
    const h = makeWatchdogHarness({
      onTasksShow: (k, _i, timeoutMs) => {
        n++;
        if (n <= 2) {
          h.clock.advance(timeoutMs ?? 10_000);
          return timeoutResult();
        }
        return confirmedShow(k, "proj_A");
      },
    });
    const healSpy = t.mock.method(h.store, "healTaskProject");
    h.store.insertTask({
      taskKey: "WD-4G4",
      projectId: "proj_A",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "simple",
      confirmationMode: "auto",
    });
    const r0 = h.store.insert({
      taskKey: "WD-4G4",
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      level: "trustedonly",
      route: "r0",
      preset: "p_trusted",
      provider: "claude-code",
      round: 1,
      noCode: true,
    });
    h.store.setThreadInfo(r0.id, "thr_r0");
    h.store.setStatus(r0.id, "running");

    await h.wd.onThreadFailed({ id: "thr_r0", status: "error" }, "boom");
    const fresh = h.store.delegationsByTask("WD-4G4").find((d) => d.reissue_of === r0.id)!;
    assert.equal(fresh.project_id, "proj_A");
    assert.equal(h.dispatchCalls[0]?.confirmedProject, undefined);
    assert.equal(healSpy.mock.callCount(), 0, "design_check note #2: healTaskProject must not be called on unavailable selection");
  }
});

// ── §49.4 п.5: enqueue (timeout, success, ULID, foreign repo, tracker ID in prior row, direct runEnqueue) ──

test("§49.4 (5): enqueue timeout, ULID, foreign repo no-repo, tracker ID in prior row, and direct runEnqueue", async () => {
  const repoA = makeGitRepo("plug596-enqA");
  const repoB = makeGitRepo("plug596-enqB");

  // 1. Timeout -> task-project-unavailable, 0 rows, 1 event caller=enqueue, watchdog untouched
  {
    const h = await createPluginHarness({
      workGraph: "strict",
      projects: [{ id: "proj_A", path: repoA.repo }],
      onTasksShow: (_k, _i, timeoutMs) => {
        h.clock.advance(timeoutMs ?? 10_000);
        return timeoutResult();
      },
    });
    assert.equal(h.store.coordinatorWatchdogGet(h.coordId), undefined);
    const res = await h.host.harness.runCli(["enqueue", "ENQ-TO", "--json"], {
      cwd: repoA.repo,
      threadId: h.coordId,
      projectId: "proj_A",
    });
    assert.equal(res.exitCode, 1);
    assert.equal(JSON.parse(res.stdout).error.code, "task-project-unavailable");
    assert.equal(h.store.getTask("ENQ-TO"), null);
    const ev = h.store.listEvents("task-project.unavailable");
    assert.equal(ev.length, 1);
    assert.equal(JSON.parse(ev[0]!.payload ?? "{}").caller, "enqueue");
    assert.equal(h.store.coordinatorWatchdogGet(h.coordId), undefined);
  }

  // 2. ULID confirmed A, invoked from repo B while copy of A exists -> canonical key, branch in A, 0 git in B, 1 confirm call
  {
    const ulid = "01J596ENQ00000000000000001";
    const h = await createPluginHarness({
      workGraph: "strict",
      projects: [
        { id: "proj_A", path: repoA.repo },
        { id: "proj_B", path: repoB.repo },
      ],
      onTasksShow: (arg) => confirmedShow(arg === ulid ? "ENQ-ULID" : arg, "proj_A"),
    });
    const res = await h.host.harness.runCli(["enqueue", ulid, "--route", "feature", "--json"], {
      cwd: repoB.repo,
      projectId: "proj_B",
      threadId: h.coordId,
    });
    assert.equal(res.exitCode, 0, res.stdout + res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.task.task_key, "ENQ-ULID");
    assert.equal(body.task.project_id, "proj_A");
    assert.ok(h.store.coordinatorWatchdogGet(h.coordId)?.last_activity_at);
    // All git commands ran in repoA, 0 in repoB
    const gitCalls = h.cmdCalls.filter((c) => c.file === "git");
    assert.ok(gitCalls.length > 0);
    assert.equal(gitCalls.filter((c) => c.cwd === repoB.repo).length, 0);
    assert.ok(gitCalls.every((c) => c.cwd === repoA.repo));
    // Confirm read once for the ULID
    assert.equal(h.calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "show" && c.args[2] === ulid).length, 1);
  }

  // 3. Foreign repo (confirmed A, NO local copy of A, invoked from repo B / ctx.projectId=B / thread in B with env B) -> no-repo, 0 git calls
  {
    const h = await createPluginHarness({
      workGraph: "strict",
      projects: [{ id: "proj_B", path: repoB.repo }],
      threads: {
        thr_b: { id: "thr_b", projectId: "proj_B", environmentId: "env_b" },
      },
      envs: {
        env_b: { id: "env_b", path: repoB.repo, mergeBaseBranch: "main" },
      },
      onTasksShow: (k) => confirmedShow(k, "proj_A"),
    });
    // Also seed a completed row with existing branch to verify byte-for-byte preservation
    h.store.insertTask({
      taskKey: "ENQ-FOREIGN-DONE",
      projectId: "proj_A",
      coordinatorThreadId: "thr_b",
      route: "feature",
      level: "complex",
      branch: "bb/enq-foreign-done",
      confirmationMode: "auto",
    });
    h.store.transitionTask({
      taskKey: "ENQ-FOREIGN-DONE",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "release",
      toStatus: "done",
      actor: "test",
      reason: "done",
    });
    const doneBefore = h.store.getTask("ENQ-FOREIGN-DONE");

    for (const ctx of [
      { cwd: repoB.repo },
      { cwd: repoB.repo, projectId: "proj_B" },
      { cwd: repoB.repo, projectId: "proj_B", threadId: "thr_b" },
    ]) {
      const gitBefore = h.cmdCalls.filter((c) => c.file === "git").length;
      const r1 = await h.host.harness.runCli(["enqueue", "ENQ-FOREIGN-NEW", "--json"], ctx);
      assert.equal(r1.exitCode, 1);
      assert.equal(JSON.parse(r1.stdout).error.code, "no-repo");
      assert.equal(h.store.getTask("ENQ-FOREIGN-NEW"), null);

      const r2 = await h.host.harness.runCli(["enqueue", "ENQ-FOREIGN-DONE", "--json"], ctx);
      assert.equal(r2.exitCode, 1);
      assert.equal(JSON.parse(r2.stdout).error.code, "no-repo");
      assert.deepEqual(h.store.getTask("ENQ-FOREIGN-DONE"), doneBefore);
      assert.equal(h.cmdCalls.filter((c) => c.file === "git").length, gitBefore, "0 git calls on no-repo");
    }

    // Same for unlinked when prior row has project A (and no copy of A)
    const hUnl = await createPluginHarness({
      workGraph: "strict",
      projects: [{ id: "proj_B", path: repoB.repo }],
      onTasksShow: (k) => unlinkedShow(k),
    });
    hUnl.store.insertTask({
      taskKey: "ENQ-UNL-A",
      projectId: "proj_A",
      coordinatorThreadId: hUnl.coordId,
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    });
    hUnl.store.transitionTask({
      taskKey: "ENQ-UNL-A",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "release",
      toStatus: "done",
      actor: "test",
      reason: "done",
    });
    const rUnlA = await hUnl.host.harness.runCli(["enqueue", "ENQ-UNL-A", "--json"], {
      cwd: repoB.repo,
      projectId: "proj_B",
    });
    assert.equal(rUnlA.exitCode, 1);
    assert.equal(JSON.parse(rUnlA.stdout).error.code, "no-repo");
    assert.equal(hUnl.cmdCalls.filter((c) => c.file === "git").length, 0);
  }

  // 4. Tracker project ID in existing row (unlinked): re-enqueue succeeds with caller copy, project_id unchanged;
  //    delegate with --role uses caller project; unlinked without prior row uses cwd B
  {
    const h = await createPluginHarness({
      workGraph: "strict",
      coordinatorProject: "proj_B",
      projects: [{ id: "proj_B", path: repoB.repo, remote: repoB.remote }],
      onTasksShow: (k) => unlinkedShow(k, { taskProjectId: "trk_legacy_id" }),
    });
    installTestPack(h.store, "p596", "proj_B", { extends: "auditor", git: "none", defaultLevel: "review" });
    h.store.insertTask({
      taskKey: "ENQ-TRK-OLD",
      projectId: "trk_legacy_id",
      coordinatorThreadId: h.coordId,
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    });
    h.store.transitionTask({
      taskKey: "ENQ-TRK-OLD",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "release",
      toStatus: "done",
      actor: "test",
      reason: "done",
    });
    const rRe = await h.host.harness.runCli(["enqueue", "ENQ-TRK-OLD", "--route", "research", "--json"], {
      cwd: repoB.repo,
    });
    assert.equal(rRe.exitCode, 0, rRe.stdout + rRe.stderr);
    assert.equal(h.store.getTask("ENQ-TRK-OLD")?.project_id, "trk_legacy_id", "existing tracker project ID left untouched");

    // unlinked without prior row -> new row has empty project_id, uses cwd B
    const rNew = await h.host.harness.runCli(["enqueue", "ENQ-UNL-NEW", "--route", "feature", "--json"], {
      cwd: repoB.repo,
    });
    assert.equal(rNew.exitCode, 0, rNew.stdout + rNew.stderr);
    assert.equal(h.store.getTask("ENQ-UNL-NEW")?.project_id, "");

    // delegate with --role of task whose queue row has trk_legacy_id -> skips tracker ID, uses caller project proj_B
    const hDel = await createPluginHarness({
      workGraph: "off",
      coordinatorProject: "proj_B",
      projects: [{ id: "proj_B", path: repoB.repo, remote: repoB.remote }],
      onTasksShow: (k) => unlinkedShow(k, { taskProjectId: "trk_legacy_id" }),
    });
    installTestPack(hDel.store, "p596", "proj_B", { extends: "auditor", git: "none", defaultLevel: "review" });
    hDel.store.insertTask({
      taskKey: "ENQ-TRK-DEL",
      projectId: "trk_legacy_id",
      coordinatorThreadId: hDel.coordId,
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    });
    const rDel = await hDel.host.harness.runCli(["delegate", "ENQ-TRK-DEL", "--role", "p596", "--json"], {
      threadId: hDel.coordId,
    });
    assert.equal(rDel.exitCode, 0, rDel.stdout + rDel.stderr);
    const delBody = JSON.parse(rDel.stdout);
    assert.equal(hDel.store.get(delBody.delegationId)?.project_id, "proj_B");
  }

  // 5. Direct runEnqueue with confirmed project and NO repoRoot -> no-repo (never uses process.cwd())
  {
    const store = makeMemStore();
    await assert.rejects(
      runEnqueue(
        { taskKey: "DIRECT-NOREPO", route: "research" },
        {
          store,
          ctx: { cwd: repoB.repo } as any,
          workGraphMode: "strict",
          confirmedProject: {
            status: "confirmed",
            taskKey: "DIRECT-NOREPO",
            projectId: "proj_A",
            attempts: 1,
            elapsedMs: 1,
          },
        },
      ),
      (e: unknown) => (e as OrchestratorError).code === "no-repo",
    );
    assert.equal(store.getTask("DIRECT-NOREPO"), null);
  }
});

// ── §49.4 п.6: project strict, global off, timeout -> task-project-unavailable ──

test("§49.4 (6): strict project with global workGraph=off refuses task-project-unavailable on tracker timeout", async () => {
  const h = await createPluginHarness({
    workGraph: "off",
    workGraphProjects: JSON.stringify({ proj_strict: "strict" }),
    onTasksShow: (_k, _i, timeoutMs) => {
      h.clock.advance(timeoutMs ?? 10_000);
      return timeoutResult();
    },
  });
  const res = await h.host.harness.runCli(["delegate", "PLUG-STRICT-TO", "--level", "simple", "--json"], {
    threadId: h.coordId,
  });
  assert.equal(res.exitCode, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "task-project-unavailable");
  assert.equal(h.spawnCalls.length, 0);
});

// ── §49.4 п.7: Mismatch warning & healTaskProject call counts on success vs every refusal ──

test("§49.4 (7): open queue mismatch warns once and keeps queue row; history heals only after successful write", async (t) => {
  const repoA = makeGitRepo("plug596-t7");

  // 1. Open task_queue row has B, tracker confirms A -> dispatch in A, queue row stays B, 1 warning
  {
    const h = await createPluginHarness({
      workGraph: "off",
      coordinatorProject: "proj_B",
      projects: [{ id: "proj_A", path: repoA.repo, remote: repoA.remote }],
      onTasksShow: (k) => confirmedShow(k, "proj_A"),
    });
    h.store.insertTask({
      taskKey: "PLUG-MIS1",
      projectId: "proj_B",
      coordinatorThreadId: h.coordId,
      route: "feature",
      level: "simple",
      confirmationMode: "auto",
    });
    const res = await h.host.harness.runCli(
      ["delegate", "PLUG-MIS1", "--level", "simple", "--no-code", "--json"],
      { threadId: h.coordId },
    );
    assert.equal(res.exitCode, 0, res.stdout + res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(h.store.get(body.delegationId)?.project_id, "proj_A");
    assert.equal(h.store.getTask("PLUG-MIS1")?.project_id, "proj_B");
    const mismatchWarns = h.warnings.filter(
      (w) => w.includes("PLUG-MIS1") && w.includes("proj_B") && w.includes("proj_A"),
    );
    assert.equal(mismatchWarns.length, 1);
  }

  // Helper to seed a historical completed delegation in proj_B with no task_queue row
  const seedHistory = (store: DelegationStore, key: string) => {
    const old = store.insert({
      taskKey: key,
      projectId: "proj_B",
      coordinatorThreadId: "thr_coord",
      level: "simple",
      route: "trusted",
      preset: "p_trusted",
      provider: "claude-code",
      round: 1,
      noCode: true,
    });
    store.setStatus(old.id, "done");
    return old.id;
  };

  // 2. Successful delegate (CLI/tool, with/without role, running & queued) and enqueue -> healTaskProject called ONCE after write
  for (const mode of ["cli-plain", "tool-plain", "cli-role", "tool-role", "queued-busy"] as const) {
    const busyPolicy =
      mode === "queued-busy"
        ? basePolicy({
            routes: {
              trusted: {
                preset: "p_trusted",
                provider: "claude-code",
                trust: "trusted-cloud",
                maxActive: 1,
                routeBusyWaitSeconds: 600,
              },
            },
          })
        : basePolicy();
    const h = await createPluginHarness({
      policy: busyPolicy,
      coordinatorProject: "proj_B",
      projects: [{ id: "proj_A", path: repoA.repo, remote: repoA.remote }],
      onTasksShow: (k) => confirmedShow(k, "proj_A"),
    });
    installTestPack(h.store, "pack-7", "*", { extends: "auditor", git: "none", defaultLevel: "review" });
    if (mode === "queued-busy") {
      // Occupy the single slot on `trusted`
      const occ = h.store.insert({
        taskKey: "PLUG-OCC",
        projectId: "proj_A",
        coordinatorThreadId: h.coordId,
        level: "simple",
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        round: 1,
      });
      h.store.setThreadInfo(occ.id, "thr_occ");
      h.store.setStatus(occ.id, "running");
    }
    const oldId = seedHistory(h.store, "PLUG-HEAL");
    const order: string[] = [];
    const origInsert = h.store.insert.bind(h.store);
    const origHeal = h.store.healTaskProject.bind(h.store);
    let healCount = 0;
    // Spy via DelegationStore prototype? No, server holds its own store instance — inspect DB directly + verify post-write via runDelegate direct spy too!
    void origInsert;
    void origHeal;
    void order;
    void healCount;

    const body =
      mode === "cli-plain" || mode === "queued-busy"
        ? JSON.parse(
            (
              await h.host.harness.runCli(
                ["delegate", "PLUG-HEAL", "--level", "simple", "--no-code", "--json"],
                { threadId: h.coordId },
              )
            ).stdout,
          )
        : mode === "cli-role"
          ? JSON.parse(
              (
                await h.host.harness.runCli(
                  ["delegate", "PLUG-HEAL", "--role", "pack-7", "--json"],
                  { threadId: h.coordId },
                )
              ).stdout,
            )
          : mode === "tool-plain"
            ? JSON.parse(
                String(
                  await h.host.harness.callAgentTool(
                    "orchestrator_delegate",
                    { taskKey: "PLUG-HEAL", level: "simple", noCode: true },
                    { threadId: h.coordId },
                  ),
                ),
              )
            : JSON.parse(
                String(
                  await h.host.harness.callAgentTool(
                    "orchestrator_delegate",
                    { taskKey: "PLUG-HEAL", role: "pack-7" },
                    { threadId: h.coordId },
                  ),
                ),
              );
    assert.equal(body.ok, true, `${mode}: ${JSON.stringify(body)}`);
    if (mode === "queued-busy") assert.equal(body.status, "queued");
    assert.equal(h.store.get(oldId)?.project_id, "proj_A", `${mode}: historical row must be healed`);
  }

  // 3. Direct runDelegate & runEnqueue spy: exact call count = 1 after write on success, 0 on EVERY refusal & unlinked & merge-project-override
  const makeDirectDeps = (overrides: {
    cli?: BbCli;
    spawn?: DelegateThreads["spawn"];
    policyText?: string;
    workGraphMode?: "off" | "strict";
  } = {}) => {
    const store = makeMemStore();
    const clock = makeFakeClock();
    const load = parsePolicy(overrides.policyText ?? basePolicy(), new Set(["p_trusted", "p_public"]));
    const cli: BbCli = overrides.cli ?? {
      run: async (args) => {
        if (args[0] === "tasks" && args[1] === "show") return confirmedShow(args[2]!, "proj_A");
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
          return args[3] === "p_trusted"
            ? ok({ preset: TRUSTED_PRESET })
            : { exitCode: 1, stdout: "", stderr: "unknown preset" };
        }
        if (args[0] === "thread" && args[1] === "show") {
          return ok({ thread: { parentThreadId: "thr_coord", parentNotifications: "auto", visibility: "hidden" } });
        }
        return ok({});
      },
    };
    const deps: DelegateDeps = {
      store,
      bbCli: cli,
      threads: {
        spawn: overrides.spawn ?? (async () => ({ id: "thr_exec_1" })),
        list: async () => [],
        getPluginMetadata: async () => null,
        update: async () => ({}),
        stop: async () => ({}),
      },
      loadPolicy: async () => load,
      probes: {
        delegationByThreadId: (id) => store.byThreadId(id),
        hasFreshDispatching: () => false,
        roleByThreadId: (id) => store.threadRole(id)?.role,
      },
      primaryHostId: async () => "host_1",
      now: clock.now,
      sleep: clock.sleep,
      workGraphMode: overrides.workGraphMode ?? "off",
    };
    store.setThreadRole("thr_coord", "orchestrator", "owner");
    return { store, deps, clock };
  };

  const caller: ThreadFacts = {
    threadId: "thr_coord",
    parentThreadId: null,
    title: "coord",
    originPluginId: null,
    projectId: "proj_B",
  };

  // Success: healTaskProject called ONCE, strictly AFTER store.insert
  {
    const { store, deps } = makeDirectDeps();
    const oldId = seedHistory(store, "HEAL-OK");
    const events: string[] = [];
    const origInsert = store.insert.bind(store);
    t.mock.method(store, "insert", (...a: Parameters<typeof origInsert>) => {
      events.push("insert");
      return origInsert(...a);
    });
    const origHeal = store.healTaskProject.bind(store);
    const healSpy = t.mock.method(store, "healTaskProject", (k: string, p: string) => {
      events.push("heal");
      return origHeal(k, p);
    });
    const res = await runDelegate({ taskKey: "HEAL-OK", level: "simple", noCode: true, caller }, deps);
    assert.equal(res.ok, true);
    assert.equal(healSpy.mock.callCount(), 1);
    assert.deepEqual(events, ["insert", "heal"]);
    assert.equal(store.get(oldId)?.project_id, "proj_A");
  }

  // Refusals: 0 calls to healTaskProject, history remains proj_B
  const refusalCases: Array<{
    name: string;
    expectedCode: string;
    run: () => Promise<void>;
  }> = [
    {
      name: "no-role",
      expectedCode: "no-role",
      run: async () => {
        const { store, deps } = makeDirectDeps();
        const oldId = seedHistory(store, "REF-NOROLE");
        store.setThreadRole("thr_none", "none", "owner");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-NOROLE", level: "simple", caller: { ...caller, threadId: "thr_none" } }, deps),
          (e: any) => e.code === "no-role",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "task-project-unavailable",
      expectedCode: "task-project-unavailable",
      run: async () => {
        const { store, deps, clock } = makeDirectDeps({
          cli: {
            run: async (_a, o) => {
              clock.advance(o?.timeoutMs ?? 10_000);
              return timeoutResult();
            },
          },
        });
        const oldId = seedHistory(store, "REF-UNAVAIL");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-UNAVAIL", level: "simple", caller }, deps),
          (e: any) => e.code === "task-project-unavailable",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "task-not-found",
      expectedCode: "task-not-found",
      run: async () => {
        const { store, deps } = makeDirectDeps({
          cli: { run: async () => notFoundResult() },
        });
        const oldId = seedHistory(store, "REF-NF");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-NF", level: "simple", caller }, deps),
          (e: any) => e.code === "task-not-found",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "role-pack-not-found",
      expectedCode: "role-pack-not-found",
      run: async () => {
        const { store, deps } = makeDirectDeps();
        const oldId = seedHistory(store, "REF-RPNF");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-RPNF", role: "missing-pack", caller }, deps),
          (e: any) => e.code === "role-pack-not-found",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "unknown-preset",
      expectedCode: "unknown-preset",
      run: async () => {
        const { store, deps } = makeDirectDeps();
        const oldId = seedHistory(store, "REF-UP");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-UP", level: "simple", preset: "ghost", caller }, deps),
          (e: any) => e.code === "unknown-preset",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "dispatch-failed",
      expectedCode: "dispatch-failed",
      run: async () => {
        const { store, deps } = makeDirectDeps({
          spawn: async () => {
            const err: any = new Error("bad request");
            err.status = 400;
            err.code = "bad_request";
            throw err;
          },
        });
        const oldId = seedHistory(store, "REF-DF");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-DF", level: "simple", noCode: true, caller }, deps),
          (e: any) => e.code === "dispatch-failed",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "dispatch-unknown",
      expectedCode: "dispatch-unknown",
      run: async () => {
        const { store, deps } = makeDirectDeps({
          spawn: async () => {
            throw new Error("socket hang up");
          },
        });
        const oldId = seedHistory(store, "REF-DU");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-DU", level: "simple", noCode: true, caller }, deps),
          (e: any) => e.code === "dispatch-unknown",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "graph-required",
      expectedCode: "graph-required",
      run: async () => {
        const h = await createPluginHarness({
          workGraph: "strict",
          onTasksShow: (k) => confirmedShow(k, "proj_A"),
        });
        const oldId = seedHistory(h.store, "REF-GR");
        const r = await h.host.harness.runCli(
          ["delegate", "REF-GR", "--level", "simple", "--json"],
          { threadId: h.coordId },
        );
        assert.equal(JSON.parse(r.stdout).error.code, "graph-required");
        assert.equal(h.store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "cancelled during dispatch heals 0 times",
      expectedCode: "none",
      run: async () => {
        const { store, deps } = makeDirectDeps();
        const oldId = seedHistory(store, "REF-CANCEL");
        const spy = t.mock.method(store, "healTaskProject");
        const origSpawn = deps.threads.spawn;
        deps.threads.spawn = async (args) => {
          const active = store.activeByTaskKey("REF-CANCEL");
          if (active) store.setStatus(active.id, "cancelled");
          return origSpawn(args);
        };
        const res = await runDelegate(
          { taskKey: "REF-CANCEL", level: "simple", noCode: true, caller },
          deps,
        );
        assert.equal(res.status, "cancelled");
        assert.equal(spy.mock.callCount(), 0, "cancelled delegation must not heal history");
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "merge autofix with repo project != confirmed project",
      expectedCode: "none",
      run: async () => {
        const { store, deps } = makeDirectDeps();
        const oldId = seedHistory(store, "REF-MERGE-DIFF");
        const spy = t.mock.method(store, "healTaskProject");
        const res = await runDelegate(
          { taskKey: "REF-MERGE-DIFF", level: "simple", noCode: true, projectId: "proj_repo_other", caller },
          deps,
        );
        assert.equal(res.ok, true);
        assert.equal(spy.mock.callCount(), 0, "explicit repo project != confirmed project must not heal history");
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "unlinked",
      expectedCode: "none",
      run: async () => {
        const { store, deps } = makeDirectDeps({
          cli: {
            run: async (args) => {
              if (args[0] === "tasks" && args[1] === "show") return unlinkedShow(args[2]!);
              if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") return ok({ preset: TRUSTED_PRESET });
              if (args[0] === "thread" && args[1] === "show") {
                return ok({ thread: { parentThreadId: "thr_coord", parentNotifications: "auto", visibility: "hidden" } });
              }
              return ok({});
            },
          },
        });
        const oldId = seedHistory(store, "REF-UNL");
        const spy = t.mock.method(store, "healTaskProject");
        await assert.rejects(
          runDelegate({ taskKey: "REF-UNL", level: "simple", noCode: true, caller }, deps),
          (e: any) => e.code === "dispatch-failed",
        );
        assert.equal(spy.mock.callCount(), 0);
        assert.equal(store.get(oldId)?.project_id, "proj_B");
      },
    },
    {
      name: "enqueue success heals once; graph-disabled and no-repo heal 0 times",
      expectedCode: "none",
      run: async () => {
        // graph-disabled -> 0
        const s1 = makeMemStore();
        const old1 = seedHistory(s1, "ENQ-GD");
        const spy1 = t.mock.method(s1, "healTaskProject");
        await assert.rejects(
          runEnqueue(
            { taskKey: "ENQ-GD", route: "research" },
            {
              store: s1,
              ctx: {} as any,
              workGraphMode: "off",
              confirmedProject: { status: "confirmed", taskKey: "ENQ-GD", projectId: "proj_A", attempts: 1, elapsedMs: 1 },
              repoRoot: repoA.repo,
            },
          ),
          (e: any) => e.code === "graph-disabled",
        );
        assert.equal(spy1.mock.callCount(), 0);
        assert.equal(s1.get(old1)?.project_id, "proj_B");

        // no-repo -> 0
        const s2 = makeMemStore();
        const old2 = seedHistory(s2, "ENQ-NR");
        const spy2 = t.mock.method(s2, "healTaskProject");
        await assert.rejects(
          runEnqueue(
            { taskKey: "ENQ-NR", route: "research" },
            {
              store: s2,
              ctx: {} as any,
              workGraphMode: "strict",
              confirmedProject: { status: "confirmed", taskKey: "ENQ-NR", projectId: "proj_A", attempts: 1, elapsedMs: 1 },
            },
          ),
          (e: any) => e.code === "no-repo",
        );
        assert.equal(spy2.mock.callCount(), 0);
        assert.equal(s2.get(old2)?.project_id, "proj_B");

        // success -> 1 call strictly after insertTask
        const s3 = makeMemStore();
        const old3 = seedHistory(s3, "ENQ-OK");
        const order: string[] = [];
        const origInsertTask = s3.insertTask.bind(s3);
        t.mock.method(s3, "insertTask", (...a: Parameters<typeof origInsertTask>) => {
          order.push("insertTask");
          return origInsertTask(...a);
        });
        const origHeal3 = s3.healTaskProject.bind(s3);
        const spy3 = t.mock.method(s3, "healTaskProject", (k: string, p: string) => {
          order.push("heal");
          return origHeal3(k, p);
        });
        const r3 = await runEnqueue(
          { taskKey: "ENQ-OK", route: "research" },
          {
            store: s3,
            ctx: {} as any,
            workGraphMode: "strict",
            confirmedProject: { status: "confirmed", taskKey: "ENQ-OK", projectId: "proj_A", attempts: 1, elapsedMs: 1 },
            repoRoot: repoA.repo,
          },
        );
        assert.equal(r3.ok, true);
        assert.equal(spy3.mock.callCount(), 1);
        assert.deepEqual(order, ["insertTask", "heal"]);
        assert.equal(s3.get(old3)?.project_id, "proj_A");
      },
    },
  ];

  for (const rc of refusalCases) {
    await rc.run();
  }
});

// ── Shared storedTaskProjectId helper (design_check note #1) ────────────

test("storedTaskProjectId skips trackerProjectIds across task_queue, payload, and delegations", () => {
  const store = makeMemStore();
  store.insertTask({
    taskKey: "HELPER-1",
    projectId: "",
    coordinatorThreadId: "thr_c",
    route: "feature",
    level: "simple",
    payload: JSON.stringify({ project_id: "trk_1" }),
    confirmationMode: "auto",
  });
  assert.equal(taskQueueProjectId(store.getTask("HELPER-1"), ["trk_1"]), null);
  assert.equal(taskQueueProjectId(store.getTask("HELPER-1")), "trk_1");
  const d = store.insert({
    taskKey: "HELPER-1",
    projectId: "proj_real",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "trusted",
    preset: "p_trusted",
    provider: "claude-code",
    round: 1,
  });
  assert.equal(
    storedTaskProjectId(store, "HELPER-1", { skipIds: ["trk_1"], includeDelegations: true }),
    "proj_real",
  );
  assert.equal(
    storedTaskProjectId(store, "HELPER-1", { skipIds: ["trk_1"], fallbackRow: d }),
    "proj_real",
  );
});

test("i18n RU and EN texts for task-project-unavailable and watchdog task-not-found", () => {
  const ru = createT("ru");
  const en = createT("en");
  assert.match(
    ru("tp.unavailableCommand", { task: "PLUG-1", attempts: 2, seconds: 20 }),
    /трекер не ответил, проект задачи PLUG-1 не определён \(попыток: 2, 20 с\); команда не выполнена/,
  );
  assert.match(
    ru("tp.unavailableWatchdog", { task: "PLUG-1", attempts: 2, seconds: 20 }),
    /раздача закрыта, автоматического повтора не будет/,
  );
  assert.match(ru("tp.notFoundWatchdog", { task: "PLUG-1" }), /задачи PLUG-1 нет в трекере/);
  assert.doesNotMatch(ru("tp.notFoundWatchdog", { task: "PLUG-1" }), /трекер не ответил/);
  assert.match(en("tp.unavailableCommand", { task: "PLUG-1", attempts: 2, seconds: 20 }), /command was not executed/);
  assert.match(en("tp.notFoundWatchdog", { task: "PLUG-1" }), /not found in the tracker/);
});

/**
 * PLUG-532 (P3–P6): Runtime tests for fault isolation (`project-policy-invalid`),
 * dual-level limits & shared quotas, nested repository canonical project resolution,
 * and `loadPolicyForProject` propagation across delegate, helper, watchdog,
 * workgraph, merge, release (`verifyReleaseDocumentsGate`), and spec-gate.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  finishDispatchSteps,
  retrySetupSteps,
  runDelegate,
  type DelegateDeps,
  type DelegateThreads,
  type DispatchStepsDeps,
} from "../src/delegate.js";
import {
  createHelperWatchdog,
  runHelper,
  type HelperCallerFacts,
  type HelperDeps,
} from "../src/helper.js";
import { createT } from "../src/i18n/index.js";
import { runMerge, type MergeDeps } from "../src/merge.js";
import {
  getNodeTimeoutSeconds,
  parsePolicy,
  type Policy,
  type PolicyLoad,
} from "../src/policy.js";
import {
  delegationEffectiveProjectId,
  parseProjectConfigs,
  resolveProjectPolicyFromParsed,
  type ProjectPolicyLoad,
} from "../src/project-config.js";
import { parseReleaseConfig } from "../src/release-config.js";
import {
  resolveRepoProjectId,
  runRelease,
  settingsProjectId,
  type ReleaseDeps,
} from "../src/release.js";
import { decideRole } from "../src/roles.js";
import {
  isSpecBeforeCodeEnforced,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
} from "../src/spec-gate.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  createWatchdog,
  noteCoordinatorFailoverPolicy,
  type WatchdogThreadDto,
} from "../src/watchdog.js";
import {
  assertGraphAllowsDirectAction,
  runEnqueue,
  runRunQueue,
} from "../src/workgraph.js";
import { withReleaseRepoBinding } from "../src/zero-leak-gate.js";
import { makeTempDir } from "./helpers/temp.js";

const T = createT("ru");
const T0 = 1_700_000_000_000;

const BASE_POLICY_OBJ = {
  version: 1,
  publicProjects: [],
  limits: { maxActive: 3, perLevel: { medium: 2, complex: 1 } },
  firstResponseSeconds: 120,
  timing: { coordinatorIdleMinutes: 10 },
  specBeforeCode: false,
  maxReviewRounds: 6,
  node_policy: {
    code: { timeout_seconds: 1200 },
  },
  levels: {
    complex: { chain: ["complex"], autoFallback: true },
    medium: { chain: ["medium", "simple"], autoFallback: true },
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["review"], autoFallback: true },
    "release-audit": { role: "auditor", chain: ["audit"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "claude-code", maxActive: 1 },
    medium: { preset: "medium", provider: "codex", maxActive: 2 },
    simple: { preset: "simple", provider: "claude-code", quotaGroup: "pool-s", maxActive: 1 },
    "simple-alt": { preset: "simple-alt", provider: "codex" },
    review: { preset: "review", provider: "claude-code" },
    audit: { preset: "audit", provider: "claude-code" },
  },
};
const BASE_POLICY_TEXT = JSON.stringify(BASE_POLICY_OBJ);
const BASE_GLOBAL_LOAD = parsePolicy(BASE_POLICY_TEXT, undefined, undefined, T);
assert.ok(BASE_GLOBAL_LOAD.policy);

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function makePresetBbCli(opts: {
  linkedProjectByTask?: Record<string, string>;
  projects?: Array<{ id: string; path: string; gitRemoteUrl?: string }>;
} = {}): { cli: BbCli; calls: string[][] } {
  const calls: string[][] = [];
  const presetProviders: Record<string, string> = {
    complex: "claude-code",
    medium: "codex",
    simple: "claude-code",
    "simple-alt": "codex",
    review: "claude-code",
    audit: "claude-code",
    "alpha-med": "codex",
    "alpha-helper": "claude-code",
    "alpha-audit": "codex",
  };
  return {
    calls,
    cli: {
      run: async (args) => {
        calls.push(args);
        const key = args.join(" ");
        if (key.startsWith("tasks preset list")) {
          return ok(
            JSON.stringify({
              presets: Object.keys(presetProviders).map((name, i) => ({
                name,
                id: `pr_${i}`,
              })),
            }),
          );
        }
        if (key.startsWith("tasks preset show")) {
          const name = args[3]!;
          const providerId = presetProviders[name] ?? "claude-code";
          return ok(
            JSON.stringify({
              preset: {
                name,
                providerId,
                modelId: `model-${name}`,
                reasoningLevel: "high",
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            }),
          );
        }
        if (key.startsWith("tasks show")) {
          const taskKey = args[2] ?? "PLUG-1";
          const linked = opts.linkedProjectByTask?.[taskKey] ?? "";
          return ok(
            JSON.stringify({
              task: { id: `tid-${taskKey}`, key: taskKey, title: `Task ${taskKey}`, status: "in_progress" },
              project: { name: "proj", linkedBbProjectId: linked },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
          );
        }
        if (key.startsWith("project list")) {
          return ok(
            JSON.stringify(
              (opts.projects ?? []).map((p) => ({
                id: p.id,
                gitRemoteUrl: p.gitRemoteUrl,
                sources: [{ type: "local_path", path: p.path, isDefault: true }],
              })),
            ),
          );
        }
        return ok();
      },
    },
  };
}

function makeCaller(projectId: string, threadId = "thr_example1") {
  return {
    threadId,
    parentThreadId: null,
    originPluginId: null,
    projectId,
    title: null,
  };
}

function makeDelegateFixture(projectConfigsRaw: string, linkedProjectByTask: Record<string, string> = {}) {
  const store = makeStore();
  const parsed = parseProjectConfigs(projectConfigsRaw, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const spawned: Record<string, unknown>[] = [];
  const { cli: bbCli, calls: cliCalls } = makePresetBbCli({ linkedProjectByTask });
  let tidSeq = 0;
  const threads: DelegateThreads = {
    spawn: async (a: unknown) => {
      spawned.push(a as Record<string, unknown>);
      return { id: `thr_exec_${++tidSeq}` };
    },
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "running" }),
    stop: async () => undefined,
    send: async () => undefined,
    update: async () => undefined,
    updatePluginMetadata: async () => undefined,
  } as unknown as DelegateThreads;

  const deps: DelegateDeps = {
    store,
    bbCli,
    threads,
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy,
    probes: {
      roleByThreadId: () => "orchestrator",
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
    },
    primaryHostId: async () => "host_test1",
    t: T,
    now: () => T0,
  };
  return { store, parsed, spawned, bbCli, cliCalls, deps };
}

function initGitRepo(dir: string, remoteUrl?: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Author"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  if (remoteUrl) {
    execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
  writeFileSync(join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

// ── P3: Fault isolation ────────────────────────────────────────────────────

test("PLUG-532 (P3) broken layer isolates proj_alpha across delegate, helper, enqueue, run-queue, release and recovers on onChange", async () => {
  const brokenPc = JSON.stringify({
    proj_alpha: { unknownBadField: 42 },
  });
  const fix = makeDelegateFixture(brokenPc, {
    "T-ALPHA-1": "proj_alpha",
    "T-BETA-1": "proj_beta",
  });

  // 1. delegate on proj_alpha → project-policy-invalid, 0 spawns, 0 delegations
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-ALPHA-1",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message) &&
      /project-config validate --project proj_alpha/.test(e.hint ?? ""),
  );
  assert.equal(fix.spawned.length, 0);
  assert.equal(fix.store.listActive().length, 0);

  // 2. delegate on proj_beta succeeds
  const betaDel = await runDelegate(
    {
      taskKey: "T-BETA-1",
      level: "medium",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  assert.equal(betaDel.route, "medium");
  assert.equal(fix.spawned.length, 1);

  // 3. helper on proj_alpha → project-policy-invalid, 0 spawns, 0 helpers
  const helperSpawns: unknown[] = [];
  const helperDeps: HelperDeps = {
    store: fix.store,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async (a) => {
        helperSpawns.push(a);
        return { id: "thr_h1" };
      },
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => fix.parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: "proj_alpha",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async () => ({ providerId: "claude-code", modelId: "m1" }),
    t: T,
    now: () => T0,
  };
  fix.store.setThreadRole("thr_example1", "orchestrator", "owner");
  await assert.rejects(
    () => runHelper({ threadId: "thr_example1", prompt: "check something" }, helperDeps),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message),
  );
  assert.equal(helperSpawns.length, 0);
  assert.equal(fix.store.listActiveHelpers().length, 0);

  // 4. enqueue on proj_alpha → project-policy-invalid, 0 task_queue rows
  await assert.rejects(
    () =>
      runEnqueue(
        { taskKey: "T-ALPHA-ENQ", route: "fix", level: "simple" },
        {
          store: fix.store,
          bbCli: fix.bbCli,
          ctx: { cwd: process.cwd(), projectId: "proj_alpha" },
          workGraphMode: "strict",
          confirmedProject: {
            status: "confirmed",
            taskKey: "T-ALPHA-ENQ",
            projectId: "proj_alpha",
            attempts: 1,
            elapsedMs: 1,
          },
          repoRoot: process.cwd(),
          loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
          now: () => T0,
        },
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message),
  );
  assert.equal(fix.store.getTask("T-ALPHA-ENQ"), null);

  // 5. run-queue skips proj_alpha (0 transitions) while advancing proj_beta
  const rqStore = makeStore();
  rqStore.insertTask(
    {
      taskKey: "RQ-ALPHA-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  rqStore.insertTask(
    {
      taskKey: "RQ-BETA-1",
      projectId: "proj_beta",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 5,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 1,
  );
  const rqWarnings: string[] = [];
  const rqDispatched: string[] = [];
  const rqRes = await runRunQueue({
    store: rqStore,
    workGraphMode: "strict",
    maxActiveTasks: 5,
    policy: fix.parsed.globalLoad.policy,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
    dispatchNode: async (task) => {
      rqDispatched.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    log: { warn: (m) => rqWarnings.push(m) },
    now: () => T0 + 100,
  });
  assert.equal(rqStore.getTask("RQ-ALPHA-1")?.status, "queued");
  assert.equal(rqStore.getTask("RQ-BETA-1")?.status, "running");
  assert.deepEqual(rqDispatched, ["RQ-BETA-1"]);
  assert.ok(rqRes.transitions.every((tr) => tr.task_key !== "RQ-ALPHA-1"));
  assert.ok(rqWarnings.some((w) => w.includes("project-policy-invalid")));

  // 6. Broken top-level JSON → project-policy-invalid for any projectId; empty projectId uses global
  const brokenJson = parseProjectConfigs("{bad-json", BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const forAlphaBroken = resolveProjectPolicyFromParsed(brokenJson, "proj_alpha");
  assert.equal(forAlphaBroken.policy, null);
  assert.equal(forAlphaBroken.errors[0]?.path, "projectConfigs");
  const forNoProject = resolveProjectPolicyFromParsed(brokenJson, null);
  assert.ok(forNoProject.policy);

  // 7. Invalid global policy → policy-invalid for all projects
  const badGlobal = parsePolicy('{"version": 2}', undefined, undefined, T);
  const parsedWithBadGlobal = parseProjectConfigs(brokenPc, badGlobal, {
    globalRawText: '{"version": 2}',
    t: T,
  });
  const badFix = makeDelegateFixture(brokenPc, { "T-A2": "proj_alpha" });
  badFix.deps.loadPolicyForProject = async (pid) =>
    resolveProjectPolicyFromParsed(parsedWithBadGlobal, pid);
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-A2",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        badFix.deps,
      ),
    (e: any) => e.code === "policy-invalid",
  );

  // 8. Live host recovery via settings.onChange without reload
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-p3-reload-"),
    settings: {
      policy: BASE_POLICY_TEXT,
      projectConfigs: brokenPc,
      language: "ru",
    },
    agentSkillIds: ["orchestrator-setup-ru", "orchestrator-coordinator-ru"],
  });
  await createPlugin(host.bb, { bbCli: makePresetBbCli().cli });
  const beforeFix = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(beforeFix.exitCode, 1);
  assert.equal(JSON.parse(beforeFix.stdout).error.code, "project-policy-invalid");

  await host.harness.setSettings({
    policy: BASE_POLICY_TEXT,
    projectConfigs: JSON.stringify({
      proj_alpha: { policy: { maxReviewRounds: 4 } },
    }),
    language: "ru",
  });
  const afterFix = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(afterFix.exitCode, 0);
  assert.equal(JSON.parse(afterFix.stdout).ok, true);
});

// ── P4: Shared quotas & dual-level limits ──────────────────────────────────

test("PLUG-532 (P4) dual-level limits (delegate + helper), perLevel delegate-only, shared route_holds & quotaGroups", async () => {
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        limits: { maxActive: 1, perLevel: { medium: 1 } },
      },
    },
  });
  const fix = makeDelegateFixture(pc, {
    "T-A1": "proj_alpha",
    "T-A2": "proj_alpha",
    "T-B1": "proj_beta",
    "T-B2": "proj_beta",
    "T-B3": "proj_beta",
  });

  // 1st delegation in proj_alpha succeeds
  await runDelegate(
    {
      taskKey: "T-A1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fix.deps,
  );
  assert.equal(fix.store.activeCount(), 1);
  assert.equal(fix.store.activeCount({ projectId: "proj_alpha" }), 1);
  assert.equal(fix.store.activeCount({ projectId: "proj_beta" }), 0);
  assert.equal(fix.store.activeCountByLevel("medium", { projectId: "proj_alpha" }), 1);

  // 2nd delegation in proj_alpha refuses with del.limitActiveProject
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-A2",
          level: "simple",
          caller: makeCaller("proj_alpha"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitActiveProject", { project: "proj_alpha", count: 1, max: 1 }),
  );

  // Helper in proj_alpha also refuses with code `limit` inside insertHelperChecked
  fix.store.setThreadRole("thr_example1", "orchestrator", "owner");
  const makeHelperDeps = (projId: string, parsedObj = fix.parsed): HelperDeps => ({
    store: fix.store,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async () => ({ id: `thr_h_${Math.random().toString(36).slice(2, 6)}` }),
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsedObj.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsedObj, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsedObj, pid).policy ?? parsedObj.globalLoad.policy,
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: projId,
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (preset) => ({
      providerId: preset === "medium" || preset === "simple-alt" ? "codex" : "claude-code",
      modelId: `m-${preset}`,
    }),
    t: T,
    now: () => T0,
  });

  await assert.rejects(
    () => runHelper({ threadId: "thr_example1", prompt: "help" }, makeHelperDeps("proj_alpha")),
    (e: any) =>
      e.code === "limit" &&
      e.message === T("del.limitActiveProject", { project: "proj_alpha", count: 1, max: 1 }),
  );

  // proj_beta passes up to global maxActive=3, then 4th total refuses with global limit-exceeded
  await runDelegate(
    {
      taskKey: "T-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  await runDelegate(
    {
      taskKey: "T-B2",
      level: "medium",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-B3",
          level: "simple",
          caller: makeCaller("proj_beta"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitActive", { count: 3, max: 3 }),
  );

  // perLevel is checked ONLY by delegate; helper ignores perLevel and only checks maxActive
  const pc2 = JSON.stringify({
    proj_alpha: {
      policy: {
        limits: { maxActive: 2, perLevel: { medium: 1 } },
      },
    },
  });
  const fix2 = makeDelegateFixture(pc2, { "M-1": "proj_alpha", "M-2": "proj_alpha" });
  fix2.store.setThreadRole("thr_example1", "orchestrator", "owner");
  await runDelegate(
    {
      taskKey: "M-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fix2.deps,
  );
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "M-2",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        fix2.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitLevelProject", { project: "proj_alpha", level: "medium", count: 1, max: 1 }),
  );
  // Helper on level `medium` succeeds because project maxActive (2) has room!
  const helperRes = await runHelper(
    { threadId: "thr_example1", prompt: "help on medium", level: "medium" },
    {
      ...makeHelperDeps("proj_alpha", fix2.parsed),
      store: fix2.store,
    },
  );
  assert.ok(helperRes.helperId > 0);
  assert.equal(fix2.store.helperActiveCount(), 1);
  assert.equal(fix2.store.helperActiveCount({ projectId: "proj_alpha" }), 1);

  // Shared route_holds across projects: hold set during proj_alpha blocks proj_beta
  const fix3 = makeDelegateFixture("{}", { "H-B1": "proj_beta" });
  fix3.store.hold("pool-s", Date.now() + 600_000, "quota from proj_alpha", "quota");
  const heldPick = await runDelegate(
    {
      taskKey: "H-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix3.deps,
  );
  // `simple` (pool-s) is held, so proj_beta falls through to `simple-alt`
  assert.equal(heldPick.route, "simple-alt");

  // Shared quotaGroup occupancy under route.maxActive across projects, using foreign row's project policy:
  // proj_alpha defines a custom route `alpha-s` sharing global quotaGroup `pool-s` (maxActive: 1).
  // When proj_alpha runs `alpha-s`, proj_beta dispatching `simple` (also `pool-s`, maxActive: 1) queues!
  const pcQuota = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: {
          "alpha-s": { preset: "alpha-helper", provider: "claude-code", quotaGroup: "pool-s" },
        },
        levels: {
          simple: { chain: ["alpha-s", "simple-alt"] },
        },
      },
    },
  });
  const fix4 = makeDelegateFixture(pcQuota, { "Q-A1": "proj_alpha", "Q-B1": "proj_beta" });
  const qa = await runDelegate(
    {
      taskKey: "Q-A1",
      level: "simple",
      caller: makeCaller("proj_alpha"),
    },
    fix4.deps,
  );
  assert.equal(qa.route, "alpha-s");
  assert.equal(qa.status, "running");

  const qb = await runDelegate(
    {
      taskKey: "Q-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix4.deps,
  );
  // `pool-s` has maxActive=1 occupied by proj_alpha's `alpha-s` → proj_beta's `simple` queues!
  assert.equal(qb.route, "simple");
  assert.equal(qb.status, "queued");
});

test("PLUG-532 (P4) run-queue dual-level maxActiveTasks and identical mode filter", async () => {
  const store = makeStore();
  const pc = JSON.stringify({
    proj_alpha: { maxActiveTasks: 1 },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });

  // 4 queued tasks, equal priority, ascending created_at: alpha-1, alpha-2, beta-1, beta-2
  const keys = [
    ["ALPHA-1", "proj_alpha", T0 + 1],
    ["ALPHA-2", "proj_alpha", T0 + 2],
    ["BETA-1", "proj_beta", T0 + 3],
    ["BETA-2", "proj_beta", T0 + 4],
  ] as const;
  for (const [k, pid, ts] of keys) {
    store.insertTask(
      {
        taskKey: k,
        projectId: pid,
        coordinatorThreadId: "thr_example1",
        route: "docs",
        level: "simple",
        priority: 10,
        confirmationMode: "auto",
        actor: "owner",
      },
      ts,
    );
  }

  const taken: string[] = [];
  await runRunQueue({
    store,
    workGraphMode: "strict",
    maxActiveTasks: 2,
    projectMaxActiveTasks: (pid) =>
      pid ? parsed.projects.get(pid)?.load.maxActiveTasks : undefined,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    dispatchNode: async (task) => {
      taken.push(task.task_key);
      return { ok: true, delegationId: taken.length };
    },
    now: () => T0 + 100,
  });

  // Takes exactly ALPHA-1 and BETA-1; ALPHA-2 skipped (project cap 1), BETA-2 skipped (global cap 2)
  assert.deepEqual(taken, ["ALPHA-1", "BETA-1"]);
  assert.equal(store.getTask("ALPHA-1")?.status, "running");
  assert.equal(store.getTask("ALPHA-2")?.status, "queued");
  assert.equal(store.getTask("BETA-1")?.status, "running");
  assert.equal(store.getTask("BETA-2")?.status, "queued");

  // Mode filter parity: active task in shadow without autoAdvance does NOT count toward either cap
  const store2 = makeStore();
  store2.insertTask(
    {
      taskKey: "SHADOW-1",
      projectId: "proj_shadow",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store2.transitionTask(
    {
      taskKey: "SHADOW-1",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "test",
      reason: "test-start",
    },
    T0 + 1,
  );
  store2.insertTask(
    {
      taskKey: "STRICT-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 2,
  );
  const taken2: string[] = [];
  await runRunQueue({
    store: store2,
    workGraphMode: "off",
    workGraphProjects: { proj_shadow: "shadow", proj_alpha: "strict" },
    autoAdvance: false,
    maxActiveTasks: 1,
    projectMaxActiveTasks: (pid) => (pid === "proj_alpha" ? 1 : undefined),
    dispatchNode: async (task) => {
      taken2.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    now: () => T0 + 100,
  });
  // SHADOW-1 did NOT occupy the global cap of 1, so STRICT-1 was taken!
  assert.deepEqual(taken2, ["STRICT-1"]);

  // With autoAdvance: true, a running task in shadow DOES count toward both global and project caps
  const store3 = makeStore();
  store3.insertTask(
    {
      taskKey: "SH-A1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store3.transitionTask(
    {
      taskKey: "SH-A1",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "test",
      reason: "test-start",
    },
    T0 + 1,
  );
  store3.insertTask(
    {
      taskKey: "SH-A2",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 2,
  );
  const taken3: string[] = [];
  await runRunQueue({
    store: store3,
    workGraphMode: "shadow",
    autoAdvance: true,
    maxActiveTasks: 5,
    projectMaxActiveTasks: (pid) => (pid === "proj_alpha" ? 1 : undefined),
    dispatchNode: async (task) => {
      taken3.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    now: () => T0 + 100,
  });
  assert.deepEqual(taken3, []);
  assert.equal(store3.getTask("SH-A2")?.status, "queued");
});

// ── P5: Nested repo canonical project, fail-closed merge, spec-gate, release-audit ──

test("PLUG-532 (P5) nested repo resolution, zero leaks snapshot in merge, origin fallback, fail-closed repo-project-unresolved, empty projectConfigs skip", async () => {
  const rootDir = makeTempDir("orch-p5-nested-");
  const outerRepo = join(rootDir, "outer");
  const innerRepo = join(outerRepo, "nested");
  initGitRepo(outerRepo, "https://example.invalid/org/outer.git");
  const innerHead = initGitRepo(innerRepo, "https://example.invalid/org/nested.git");

  // Create a commit on a feature branch inside nested repo for merge testing
  execFileSync("git", ["checkout", "-q", "-b", "feat/task"], { cwd: innerRepo });
  writeFileSync(join(innerRepo, "file.txt"), "hello\n");
  execFileSync("git", ["add", "file.txt"], { cwd: innerRepo });
  execFileSync("git", ["commit", "-q", "-m", "feat work"], { cwd: innerRepo });
  const featSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: innerRepo, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-q", "-b", "work", "main"], { cwd: innerRepo });
  assert.notEqual(featSha, innerHead);

  const realCmd = createCmd();
  const { cli: bbCli } = makePresetBbCli({
    projects: [
      { id: "proj_alpha", path: outerRepo, gitRemoteUrl: "https://example.invalid/org/outer.git" },
      { id: "proj_beta", path: innerRepo, gitRemoteUrl: "https://example.invalid/org/nested.git" },
    ],
  });

  // 1. resolveRepoProjectId resolves proj_beta for nested repo WITHOUT writing orchestrator-leaks.json
  const resolved = await resolveRepoProjectId(
    { cmd: realCmd, bbCli, t: T },
    innerRepo,
    "proj_alpha",
    null,
  );
  assert.deepEqual(resolved, { ok: true, projectId: "proj_beta" });
  assert.equal(existsSync(join(innerRepo, ".git", "orchestrator-leaks.json")), false);

  // 2. Origin fallback works when path does not match (e.g. different clone path) with explicit release config entry
  const altClone = makeTempDir("orch-p5-origin-");
  initGitRepo(altClone, "https://example.invalid/org/nested.git");
  const relCfg = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "Bot <bot@example.invalid>",
      projects: { proj_beta: { target: { branch: "main", action: "push" } } },
    }),
    T,
  );
  assert.ok(relCfg.config);
  const byOrigin = await resolveRepoProjectId(
    { cmd: realCmd, bbCli, t: T },
    altClone,
    "proj_alpha",
    relCfg.config,
  );
  assert.deepEqual(byOrigin, { ok: true, projectId: "proj_beta" });
  assert.equal(existsSync(join(altClone, ".git", "orchestrator-leaks.json")), false);

  // 3. Ambiguity (2 projects at same path, delegation project not among them):
  //    resolveRepoProjectId → ambiguous; settingsProjectId → release-settings-ambiguous
  const { cli: ambigCli } = makePresetBbCli({
    projects: [
      { id: "proj_x", path: innerRepo },
      { id: "proj_y", path: innerRepo },
    ],
  });
  const ambigRes = await resolveRepoProjectId(
    { cmd: realCmd, bbCli: ambigCli, t: T },
    innerRepo,
    "proj_alpha",
    null,
  );
  assert.equal(ambigRes.ok, false);
  if (!ambigRes.ok) assert.equal(ambigRes.kind, "ambiguous");
  await assert.rejects(
    () => settingsProjectId({ cmd: realCmd, bbCli: ambigCli, t: T }, innerRepo, "proj_alpha", null),
    (e: any) => e.code === "release-settings-ambiguous",
  );

  // 4. Zero candidates without failure: settingsProjectId → release-settings-unknown
  const { cli: emptyCli } = makePresetBbCli({ projects: [] });
  await assert.rejects(
    () => settingsProjectId({ cmd: realCmd, bbCli: emptyCli, t: T }, innerRepo, "proj_alpha", null),
    (e: any) => e.code === "release-settings-unknown",
  );

  // 5. Merge behavior with empty vs non-empty projectConfigs
  const makeMergeFixture = (opts: {
    hasProjectConfigs: boolean;
    resolveRepoProject?: MergeDeps["resolveRepoProject"];
    mergeAutofix?: boolean;
    delegateFn?: MergeDeps["delegate"];
    resultSha?: string;
    resultBranch?: string;
  }) => {
    const store = makeStore();
    const row = store.insert({
      taskKey: "MG-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "claude-code",
      round: 1,
    });
    store.setRoundResult(row.id, {
      sha: opts.resultSha ?? featSha,
      branch: opts.resultBranch ?? "feat/task",
      commits: 1,
      dirty: false,
      envId: null,
    });
    store.setStatus(row.id, "done");
    const warnings: string[] = [];
    const delegateCalls: Parameters<MergeDeps["delegate"]>[0][] = [];
    const deps: MergeDeps = {
      store,
      bbCli,
      git: async (repo, args) => {
        const r = await realCmd.run("git", ["-C", repo, ...args]);
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
      environment: async () => ({ path: innerRepo }),
      threads: { send: async () => undefined },
      callerIsCoordinator: async () => true,
      delegate: async (arg) => {
        delegateCalls.push(arg);
        if (opts.delegateFn) return opts.delegateFn(arg);
        return { delegationId: 99, threadId: "thr_fix" };
      },
      hasProjectConfigs: () => opts.hasProjectConfigs,
      resolveRepoProject: opts.resolveRepoProject,
      mergeAutofix: () => opts.mergeAutofix === true,
      log: { warn: (m) => warnings.push(m) },
      t: T,
    };
    return { store, row, warnings, delegateCalls, deps };
  };

  // (a) Empty projectConfigs → resolveRepoProject is NOT called
  let repoResolveCalls = 0;
  const mEmpty = makeMergeFixture({
    hasProjectConfigs: false,
    resolveRepoProject: async () => {
      repoResolveCalls++;
      return { ok: true, projectId: "proj_beta" };
    },
  });
  const dryRes = await runMerge(
    { ref: String(mEmpty.row.id), callerThreadId: "thr_example1", dryRun: true },
    mEmpty.deps,
  );
  assert.equal(dryRes.ok, true);
  assert.equal(repoResolveCalls, 0);

  // (b) Non-empty projectConfigs + git/bb failure → fail-closed repo-project-unresolved (no origin token leaked)
  const mFail = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "failure",
      reason: "git worktree list failed (exit 128)",
    }),
  });
  await assert.rejects(
    () => runMerge({ ref: String(mFail.row.id), callerThreadId: "thr_example1", dryRun: true }, mFail.deps),
    (e: any) =>
      e.code === "repo-project-unresolved" &&
      !e.message.includes("example.invalid") &&
      e.message.includes("proj_alpha"),
  );

  // (c) Non-empty projectConfigs + ambiguity → fail-closed repo-project-unresolved
  const mAmbig = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "ambiguous",
      candidates: ["proj_x", "proj_y"],
      reason: "ambiguous projects: proj_x, proj_y",
    }),
  });
  await assert.rejects(
    () => runMerge({ ref: String(mAmbig.row.id), callerThreadId: "thr_example1", dryRun: true }, mAmbig.deps),
    (e: any) => e.code === "repo-project-unresolved",
  );

  // (d) Non-empty projectConfigs + clean no-match → warns and falls back to delegation.project_id
  const mNoMatch = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "no-match",
      reason: "no project matched",
    }),
  });
  const nmOut = await runMerge(
    { ref: String(mNoMatch.row.id), callerThreadId: "thr_example1", dryRun: true },
    mNoMatch.deps,
  );
  assert.equal(nmOut.ok, true);
  assert.ok(mNoMatch.warnings.some((w) => w.includes("proj_alpha")));

  // (e) Non-empty projectConfigs + nested repo resolves proj_beta → wins over proj_alpha with warning, 0 leaks snapshot
  const mNested = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: (r, d) => resolveRepoProjectId({ cmd: realCmd, bbCli, t: T }, r, d, relCfg.config),
  });
  const nestedOut = await runMerge(
    { ref: String(mNested.row.id), callerThreadId: "thr_example1", dryRun: true },
    mNested.deps,
  );
  assert.equal(nestedOut.ok, true);
  assert.ok(mNested.warnings.some((w) => w.includes("proj_beta") && w.includes("proj_alpha")));
  assert.equal(existsSync(join(innerRepo, ".git", "orchestrator-leaks.json")), false);

  // (f) Merge autofix: empty projectConfigs omits `projectId` (bit-for-bit legacy);
  //     non-empty projectConfigs passes resolved `projectId` (proj_beta) and only autofix
  //     refuses with `project-policy-invalid` (a clean finished result still merges).
  execFileSync("git", ["-C", innerRepo, "checkout", "-b", "coord-work"], { stdio: "pipe" });
  writeFileSync(join(innerRepo, "conflict.txt"), "coord version\n");
  execFileSync("git", ["-C", innerRepo, "add", "conflict.txt"], { stdio: "pipe" });
  execFileSync("git", ["-C", innerRepo, "commit", "-m", "coord change"], { stdio: "pipe" });
  execFileSync("git", ["-C", innerRepo, "checkout", "-b", "feat/conflict", "HEAD~1"], { stdio: "pipe" });
  writeFileSync(join(innerRepo, "conflict.txt"), "exec version\n");
  execFileSync("git", ["-C", innerRepo, "add", "conflict.txt"], { stdio: "pipe" });
  execFileSync("git", ["-C", innerRepo, "commit", "-m", "exec conflict change"], { stdio: "pipe" });
  const conflictSha = execFileSync("git", ["-C", innerRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", innerRepo, "checkout", "coord-work"], { stdio: "pipe" });

  const mAutofixEmpty = makeMergeFixture({
    hasProjectConfigs: false,
    mergeAutofix: true,
    resultSha: conflictSha,
    resultBranch: "feat/conflict",
  });
  const afEmptyRes = await runMerge(
    { ref: String(mAutofixEmpty.row.id), callerThreadId: "thr_example1", into: "coord-work" },
    mAutofixEmpty.deps,
  );
  assert.equal("mergeStatus" in afEmptyRes && afEmptyRes.mergeStatus, "fix-delegated");
  assert.equal(mAutofixEmpty.delegateCalls.length, 1);
  assert.equal("projectId" in mAutofixEmpty.delegateCalls[0]!, false);

  const mAutofixNested = makeMergeFixture({
    hasProjectConfigs: true,
    mergeAutofix: true,
    resultSha: conflictSha,
    resultBranch: "feat/conflict",
    resolveRepoProject: (r, d) => resolveRepoProjectId({ cmd: realCmd, bbCli, t: T }, r, d, relCfg.config),
    delegateFn: async () => {
      throw Object.assign(new Error("project-policy-invalid: projectConfigs.proj_beta.policy"), {
        code: "project-policy-invalid",
      });
    },
  });
  const afNestedRes = await runMerge(
    { ref: String(mAutofixNested.row.id), callerThreadId: "thr_example1", into: "coord-work" },
    mAutofixNested.deps,
  );
  assert.equal("mergeStatus" in afNestedRes && afNestedRes.mergeStatus, "conflict");
  assert.equal(mAutofixNested.delegateCalls.length, 1);
  assert.equal(mAutofixNested.delegateCalls[0]!.projectId, "proj_beta");
  const afRow = mAutofixNested.store.get(mAutofixNested.row.id)!;
  assert.ok(
    mAutofixNested.store.findSetupError(afRow, "merge-autofix")?.message.includes("project-policy-invalid"),
  );

  // Clean finished result merges even when the project has an invalid policy layer
  const mCleanWithBrokenLayer = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: (r, d) => resolveRepoProjectId({ cmd: realCmd, bbCli, t: T }, r, d, relCfg.config),
  });
  const cleanMerged = await runMerge(
    { ref: String(mCleanWithBrokenLayer.row.id), callerThreadId: "thr_example1", into: "coord-work" },
    mCleanWithBrokenLayer.deps,
  );
  assert.equal("mergeStatus" in cleanMerged && cleanMerged.mergeStatus, "merged");
  execFileSync("git", ["-C", innerRepo, "checkout", "main"], { stdio: "pipe" });

  // 6. Task linked to proj_beta delegated from proj_alpha thread → uses proj_beta policy
  const pcBetaRoute = JSON.stringify({
    proj_beta: {
      policy: {
        routes: { "alpha-med": { preset: "alpha-med", provider: "codex" } },
        levels: { medium: { chain: ["alpha-med"] } },
      },
    },
  });
  const fixCross = makeDelegateFixture(pcBetaRoute, { "CROSS-1": "proj_beta", "UNLINKED-1": "" });
  const crossRes = await runDelegate(
    {
      taskKey: "CROSS-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fixCross.deps,
  );
  assert.equal(crossRes.route, "alpha-med");

  // Unlinked task → falls back to caller.projectId (`proj_alpha`, which uses global `medium`)
  const seenUnlinkedPids: (string | null | undefined)[] = [];
  const origLoader = fixCross.deps.loadPolicyForProject!;
  fixCross.deps.loadPolicyForProject = async (pid) => {
    seenUnlinkedPids.push(pid);
    return origLoader(pid);
  };
  await runDelegate(
    {
      taskKey: "UNLINKED-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fixCross.deps,
  ).catch(() => undefined);
  assert.equal(seenUnlinkedPids[0], "proj_alpha");

  // 7. release-audit effective project order: release_repo_binding (matching release_id) →
  //    releases.settings_project_id → releases.project_id → delegations.project_id
  const raStore = makeStore();
  const relRow = raStore.insertRelease(
    {
      taskKey: "RA-1",
      projectId: "proj_rel",
      coordinatorThreadId: "thr_example1",
      repoPath: innerRepo,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_settings",
      repoRoot: innerRepo,
      commonDir: join(innerRepo, ".git"),
    },
    T,
  );
  const boundAttach = withReleaseRepoBinding(null, {
    project_id: "proj_beta",
    origin: "https://example.invalid/org/nested.git",
    git_common_dir: join(innerRepo, ".git"),
    has_untrusted_operator_metadata: false,
    has_unconfirmed_docs_map: false,
    release_id: relRow.id,
  });
  const { auditRow } = {
    auditRow: raStore.insertReleaseAuditBinding(
      relRow.id,
      {
        taskKey: "RA-1",
        projectId: "proj_alpha",
        coordinatorThreadId: "thr_example1",
        level: "release-audit",
        route: "audit",
        preset: "audit",
        provider: "claude-code",
        attach: boundAttach,
      },
      { auditPacketPath: "/tmp/p", auditHeadSha: innerHead },
    ),
  };
  assert.equal(delegationEffectiveProjectId(raStore, auditRow), "proj_beta");

  // Mismatched release_id in binding is ignored → falls through to releases.settings_project_id
  const wrongBindingRow = {
    ...auditRow,
    attach: withReleaseRepoBinding(null, {
      project_id: "proj_wrong",
      origin: "https://example.invalid/org/nested.git",
      git_common_dir: join(innerRepo, ".git"),
      has_untrusted_operator_metadata: false,
      has_unconfirmed_docs_map: false,
      release_id: relRow.id + 999,
    }),
  };
  assert.equal(delegationEffectiveProjectId(raStore, wrongBindingRow), "proj_settings");

  // 8. spec-gate.ts never calls `git worktree list` or `bb project list` to choose policy
  const spyCmdCalls: string[][] = [];
  const spyCmd: CmdRunner = {
    run: async (bin, args) => {
      spyCmdCalls.push([bin, ...args]);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
  const alphaSpecPolicy: Policy = { ...BASE_GLOBAL_LOAD.policy!, specBeforeCode: true };
  assert.equal(isSpecBeforeCodeEnforced({ workGraphMode: "off", policy: BASE_GLOBAL_LOAD.policy }), false);
  assert.equal(isSpecBeforeCodeEnforced({ workGraphMode: "off", policy: alphaSpecPolicy }), true);
  await assert.rejects(
    () =>
      verifySpecBeforeCodeGate({
        taskKey: "SG-1",
        role: "executor",
        level: "medium",
        store: makeStore(),
        cmd: spyCmd,
        policy: alphaSpecPolicy,
        workGraphMode: "off",
      }),
    (e: any) => e.code === "spec-gate-violation",
  );
  assert.equal(
    spyCmdCalls.some((c) => c.join(" ").includes("worktree list") || c.join(" ").includes("project list")),
    false,
  );
});

// ── P6: Propagation across watchdog, workgraph, store timeout resolver, release docs gate, configure ──

test("PLUG-532 (P6) watchdog timers, coordinatorIdleMinutes, coordinatorFailover, noteCoordinatorFailoverPolicy", async () => {
  const store = makeStore();
  let nowMs = T0;
  const sends: Array<{ threadId: string; text: string }> = [];

  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: { simple: { firstResponseSeconds: 30 } },
        timing: { coordinatorIdleMinutes: 1 },
        coordinatorFailover: {
          enabled: true,
          chain: [{ provider: "codex", model: "m-failover" }],
          cooldownMinutes: 1,
          maxFailoversPerHour: 2,
        },
      },
    },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const alphaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_alpha").policy!;
  assert.equal(alphaPolicy.routes.simple?.firstResponseSeconds, 30);
  assert.equal(alphaPolicy.timing?.coordinatorIdleMinutes, 1);

  // noteCoordinatorFailoverPolicy sets epoch when enabled in at least one valid layer
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, true);
  assert.ok(store.metaGet("coord_failover_epoch"));
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, false);
  assert.equal(store.metaGet("coord_failover_epoch"), undefined);
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, true);

  // Running delegation in proj_alpha (firstResponseSeconds=30) vs proj_beta (global 120)
  const alphaRow = store.insert({
    taskKey: "WD-A1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "claude-code",
    round: 1,
  });
  store.setThreadInfo(alphaRow.id, "thr_exec_a");
  store.setStatus(alphaRow.id, "running");
  store.setTurnStarted(alphaRow.id, T0);

  const betaRow = store.insert({
    taskKey: "WD-B1",
    projectId: "proj_beta",
    coordinatorThreadId: "thr_example1",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "claude-code",
    round: 1,
  });
  store.setThreadInfo(betaRow.id, "thr_exec_b");
  store.setStatus(betaRow.id, "running");
  store.setTurnStarted(betaRow.id, T0);

  const threadsMap = new Map<string, WatchdogThreadDto>([
    ["thr_exec_a", { id: "thr_exec_a", status: "active", projectId: "proj_alpha" }],
    ["thr_exec_b", { id: "thr_exec_b", status: "active", projectId: "proj_beta" }],
    ["thr_example1", { id: "thr_example1", status: "idle", projectId: "proj_alpha" }],
  ]);

  const wd = createWatchdog({
    store,
    bbCli: makePresetBbCli().cli,
    threads: {
      get: async ({ threadId }) => threadsMap.get(threadId) ?? { id: threadId, status: "idle" },
      stop: async () => undefined,
      update: async () => undefined,
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: String((input as any)?.[0]?.text ?? "") });
      },
      output: async () => ({ output: "" }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [], delete: async () => undefined },
    },
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy,
    hasAnyCoordinatorFailoverEnabled: () => true,
    dispatch: async () => ({ threadId: "thr_reissued", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    now: () => nowMs,
    t: T,
  });

  // At T0 + 45s: proj_alpha (30s) stalls, proj_beta (120s) stays running!
  nowMs = T0 + 45_000;
  await wd.checkTimers();
  assert.equal(store.get(alphaRow.id)?.status, "stalled");
  assert.equal(store.get(betaRow.id)?.status, "running");
});

test("PLUG-532 (P6) setNodeTimeoutResolver(node, projectId), workgraph node_policy, verifyReleaseDocumentsGate with specBeforeCode in layer, and configure instructionsText", async () => {
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        node_policy: { code: { timeout_seconds: 180 } },
        specBeforeCode: true,
        levels: {
          "alpha-only": { description: "Alpha dedicated level", chain: ["medium"] },
          "release-audit": { role: "auditor", chain: ["alpha-audit"], autoFallback: true },
        },
        routes: {
          "alpha-audit": { preset: "alpha-audit", provider: "codex" },
        },
      },
    },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });

  // 1. store.setNodeTimeoutResolver(node, projectId) computes node_alarm_at per project
  const store = makeStore();
  const resolverCalls: Array<{ node: string; projectId: string | null | undefined }> = [];
  store.setNodeTimeoutResolver((node, projectId) => {
    resolverCalls.push({ node, projectId });
    const p =
      resolveProjectPolicyFromParsed(parsed, projectId).policy ??
      parsed.globalLoad.policy;
    return getNodeTimeoutSeconds(p, node);
  });

  store.insertTask(
    {
      taskKey: "TM-ALPHA",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "fix",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store.transitionTask(
    {
      taskKey: "TM-ALPHA",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "code",
      toStatus: "running",
      actor: "run-queue",
      reason: "queue-take",
    },
    T0 + 1000,
  );
  assert.deepEqual(resolverCalls, [{ node: "code", projectId: "proj_alpha" }]);
  assert.equal(store.getTask("TM-ALPHA")?.node_alarm_at, T0 + 1000 + 180_000);

  store.insertTask(
    {
      taskKey: "TM-BETA",
      projectId: "proj_beta",
      coordinatorThreadId: "thr_example1",
      route: "fix",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store.transitionTask(
    {
      taskKey: "TM-BETA",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "code",
      toStatus: "running",
      actor: "run-queue",
      reason: "queue-take",
    },
    T0 + 1000,
  );
  // proj_beta uses global node_policy.code.timeout_seconds = 1200
  assert.equal(store.getTask("TM-BETA")?.node_alarm_at, T0 + 1000 + 1200_000);

  // 2. verifyReleaseDocumentsGate enforces specBeforeCode: true from project layer (while global is false)
  const repoDir = makeTempDir("orch-p6-reldocs-");
  const baseSha = initGitRepo(repoDir, "https://example.invalid/org/alpha.git");
  writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "add code without spec"], { cwd: repoDir });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const alphaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_alpha").policy!;
  const betaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_beta").policy!;
  const realCmd = createCmd();

  // Under global / proj_beta policy (specBeforeCode: false) → gate passes
  await verifyReleaseDocumentsGate({
    taskKey: "REL-DOCS-1",
    store: makeStore(),
    cmd: realCmd,
    repoRoot: repoDir,
    publishedSha: headSha,
    remoteBaseSha: baseSha,
    policy: betaPolicy,
    workGraphMode: "off",
  });

  // Under proj_alpha policy (specBeforeCode: true) → gate refuses with spec-gate-violation!
  await assert.rejects(
    () =>
      verifyReleaseDocumentsGate({
        taskKey: "REL-DOCS-1",
        store: makeStore(),
        cmd: realCmd,
        repoRoot: repoDir,
        publishedSha: headSha,
        remoteBaseSha: baseSha,
        policy: alphaPolicy,
        workGraphMode: "off",
      }),
    (e: any) => e.code === "spec-gate-violation",
  );

  // 3. Injected coordinator rule (§3, bb.agents.configure) uses thread's project effective policy
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-p6-cfg-"),
    settings: {
      policy: BASE_POLICY_TEXT,
      projectConfigs: pc,
      language: "ru",
      defaultRole: "orchestrator",
    },
    agentSkillIds: ["orchestrator-setup-ru", "orchestrator-coordinator-ru"],
  });
  await createPlugin(host.bb, { bbCli: makePresetBbCli().cli });

  const alphaCfg = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_coord_alpha", parentThreadId: null },
      project: { id: "proj_alpha" },
    }),
  );
  const betaCfg = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_coord_beta", parentThreadId: null },
      project: { id: "proj_beta" },
    }),
  );
  assert.match(alphaCfg?.instructions ?? "", /alpha-only/);
  assert.doesNotMatch(betaCfg?.instructions ?? "", /alpha-only/);
});

test("PLUG-532 (P3 & P6) runHelper project route/--preset and runRelease project-policy-invalid + project release-audit/specBeforeCode", async () => {
  // 1. runHelper picks project route and allows --preset only from project routes
  const pcHelper = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: {
          "alpha-h": { preset: "alpha-helper", provider: "claude-code" },
        },
        levels: {
          simple: { chain: ["alpha-h"] },
        },
      },
    },
  });
  const parsedH = parseProjectConfigs(pcHelper, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const hStore = makeStore();
  hStore.setThreadRole("thr_example1", "orchestrator", "owner");
  const hDeps: HelperDeps = {
    store: hStore,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async () => ({ id: "thr_h_alpha" }),
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsedH.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsedH, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsedH, pid).policy ?? parsedH.globalLoad.policy,
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: "proj_alpha",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (preset) => ({ providerId: "claude-code", modelId: `m-${preset}` }),
    t: T,
    now: () => T0,
  };
  const hAlpha = await runHelper({ threadId: "thr_example1", prompt: "do work" }, hDeps);
  assert.equal(hAlpha.preset, "alpha-helper");

  // --preset alpha-helper succeeds for proj_alpha, refused for proj_beta (not in proj_beta routes)
  const hAlphaPreset = await runHelper(
    { threadId: "thr_example1", prompt: "by preset", preset: "alpha-helper" },
    hDeps,
  );
  assert.equal(hAlphaPreset.preset, "alpha-helper");
  await assert.rejects(
    () =>
      runHelper(
        { threadId: "thr_example1", prompt: "foreign preset", preset: "alpha-helper" },
        {
          ...hDeps,
          callerFacts: async (threadId) => ({
            threadId,
            parentThreadId: null,
            originPluginId: null,
            projectId: "proj_beta",
            environmentId: "env_1",
            status: "active",
          }),
        },
      ),
    (e: any) => /not in the policy/.test(e.message),
  );

  // 2. runRelease refuses project-policy-invalid when release repository's project layer is broken
  const relRepo = makeTempDir("orch-p3-release-");
  const baseSha = initGitRepo(relRepo, "https://example.invalid/org/alpha.git");
  execFileSync("git", ["checkout", "-q", "-b", "feat/rel"], { cwd: relRepo });
  writeFileSync(join(relRepo, "code.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "code.ts"], { cwd: relRepo });
  execFileSync("git", ["commit", "-q", "-m", "feat: code"], { cwd: relRepo });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: relRepo, encoding: "utf8" }).trim();

  const relStore = makeStore();
  const execRow = relStore.insert({
    taskKey: "REL-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "medium",
    route: "medium",
    preset: "medium",
    provider: "codex",
    round: 1,
  });
  relStore.setThreadInfo(execRow.id, "thr_exec_rel");
  relStore.setRoundResult(execRow.id, {
    sha: headSha,
    branch: "feat/rel",
    commits: 1,
    dirty: false,
    envId: "env_exec",
  });
  relStore.setStatus(execRow.id, "done");
  const revRow = relStore.insert({
    taskKey: "REL-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "review",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
    continueFrom: headSha,
  });
  relStore.setThreadInfo(revRow.id, "thr_rev_rel");
  relStore.setStatus(revRow.id, "done");

  const relCfg = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "Test Author <test@example.invalid>",
      defaults: { target: { branch: "main", action: "push" } },
      projects: { proj_alpha: { target: { branch: "main", action: "push" } } },
    }),
    T,
  );
  assert.ok(relCfg.config);

  const brokenParsed = parseProjectConfigs(
    JSON.stringify({ proj_alpha: { badReleaseKey: true } }),
    BASE_GLOBAL_LOAD,
    { globalRawText: BASE_POLICY_TEXT, t: T },
  );
  const { cli: relBbCli } = makePresetBbCli({
    linkedProjectByTask: { "REL-1": "proj_alpha" },
    projects: [{ id: "proj_alpha", path: relRepo, gitRemoteUrl: "https://example.invalid/org/alpha.git" }],
  });
  const relSpawns: unknown[] = [];
  const realCmd = createCmd();
  const hooksDir = makeTempDir("orch-hooks-");
  const relDeps: ReleaseDeps = {
    store: relStore,
    cmd: realCmd,
    bbCli: relBbCli,
    threads: {
      get: async ({ threadId }) => ({
        id: threadId,
        status: "idle",
        environmentPath: relRepo,
        environmentBranchName: "feat/rel",
      }),
      send: async () => undefined,
      output: async () => ({ output: '{"verdict":"OK","blockers":0}' }),
      events: { list: async () => [] },
    },
    stepsDeps: {
      store: relStore,
      bbCli: relBbCli,
      threads: {
        spawn: async (a: unknown) => {
          relSpawns.push(a);
          return { id: "thr_audit_1" };
        },
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "running" }),
        stop: async () => undefined,
        send: async () => undefined,
        update: async () => undefined,
        updatePluginMetadata: async () => undefined,
      } as unknown as DelegateThreads,
      primaryHostId: async () => "host_test1",
      cmd: realCmd,
      t: T,
    },
    loadPolicy: async () => brokenParsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(brokenParsed, pid),
    loadReleaseConfig: () => relCfg,
    probes: {
      roleByThreadId: () => "orchestrator",
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
    },
    hooksDir: () => hooksDir,
    packetDir: () => makeTempDir("orch-pkt-"),
    enqueue: (fn) => fn(),
    now: () => T0,
    t: T,
  };

  await assert.rejects(
    () =>
      runRelease(
        {
          taskKey: "REL-1",
          caller: makeCaller("proj_alpha"),
        },
        relDeps,
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.badReleaseKey/.test(e.message),
  );
  assert.equal(relSpawns.length, 0);
  assert.equal(relStore.activeReleaseByTask("REL-1"), undefined);
  assert.notEqual(baseSha, headSha);
});

test("PLUG-532 (P6) coordinatorWatchdog anyEnabled: early return when false with loadPolicyForProject + off→on restamps installed_at", async () => {
  const store = makeStore();
  let nowMs = T0;
  let globalEnabled = false;
  let alphaEnabled = false;

  const buildGlobal = () => {
    const raw = JSON.stringify({
      ...BASE_POLICY_OBJ,
      timing: {
        coordinatorWatchdogEnabled: globalEnabled,
        coordinatorIdleMinutes: 10,
      },
    });
    return {
      raw,
      load: parsePolicy(raw, undefined, undefined, T),
    };
  };

  const buildParsed = () => {
    const g = buildGlobal();
    const pc = alphaEnabled
      ? JSON.stringify({
          proj_alpha: {
            policy: { timing: { coordinatorWatchdogEnabled: true } },
          },
        })
      : "";
    return parseProjectConfigs(pc, g.load, { globalRawText: g.raw, t: T });
  };

  const hasAnyWatchdog = () => {
    const p = buildParsed();
    if (p.globalLoad.policy?.timing?.coordinatorWatchdogEnabled !== false) return true;
    for (const entry of p.projects.values()) {
      if (entry.load.policy?.timing?.coordinatorWatchdogEnabled === true) return true;
    }
    return false;
  };

  store.setThreadRole("thr_coord_a", "orchestrator", "owner");
  store.coordinatorWatchdogEnsure("thr_coord_a");
  store.coordinatorWatchdogPatch("thr_coord_a", { idle_since: T0 - 5_000 });
  // Active delegation exists for thr_coord_a — if coordinatorPass did NOT return early,
  // it would clear idle_since and call threads.get.
  const activeRow = store.insert({
    taskKey: "CW-ACTIVE",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_coord_a",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "claude-code",
    round: 1,
  });
  store.setThreadInfo(activeRow.id, "thr_exec_cw");
  store.setStatus(activeRow.id, "running");

  let threadGetCalls = 0;
  const sends: Array<{ threadId: string; text: string }> = [];
  const wd = createWatchdog({
    store,
    bbCli: makePresetBbCli().cli,
    threads: {
      get: async ({ threadId }) => {
        threadGetCalls++;
        return { id: threadId, status: "idle", projectId: "proj_alpha", createdAt: T0 - 60_000 };
      },
      stop: async () => undefined,
      update: async () => undefined,
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: String((input as any)?.[0]?.text ?? "") });
      },
      output: async () => ({ output: "" }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [], delete: async () => undefined },
    },
    loadPolicy: async () => buildParsed().globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(buildParsed(), pid),
    policyForProject: (pid) => {
      const p = buildParsed();
      return resolveProjectPolicyFromParsed(p, pid).policy ?? p.globalLoad.policy;
    },
    hasAnyCoordinatorWatchdogEnabled: hasAnyWatchdog,
    dispatch: async () => ({ threadId: "thr_reissued", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    now: () => nowMs,
    t: T,
  });

  // 1. Both global=false and projectConfigs empty → early return with loadPolicyForProject wired!
  await wd.checkTimers();
  assert.equal(store.metaGet("coordinator_watchdog_enabled_last"), "false");
  assert.equal(threadGetCalls, 0, "must not read threads when coordinatorWatchdog is disabled everywhere");
  assert.equal(
    store.coordinatorWatchdogGet("thr_coord_a")?.idle_since,
    T0 - 5_000,
    "must not reset idle_since or delete watch row on early return",
  );

  // Mark activeRow done during the disabled window
  store.setStatus(activeRow.id, "done");

  // 2. Flip project layer off → on (global stays false) → anyEnabled flips false → true and restamps installed_at
  alphaEnabled = true;
  nowMs = T0 + 60_000;
  await wd.checkTimers();
  assert.equal(store.metaGet("coordinator_watchdog_enabled_last"), "true");
  assert.equal(store.metaGet("coordinator_watchdog_installed_at"), String(T0 + 60_000));
  assert.equal(sends.length, 0, "delegation finished during disabled window stays history");

  // 3. Flip layer off again → enabled_last becomes false; flip global on → restamps installed_at
  alphaEnabled = false;
  nowMs = T0 + 120_000;
  await wd.checkTimers();
  assert.equal(store.metaGet("coordinator_watchdog_enabled_last"), "false");

  globalEnabled = true;
  nowMs = T0 + 180_000;
  await wd.checkTimers();
  assert.equal(store.metaGet("coordinator_watchdog_enabled_last"), "true");
  assert.equal(store.metaGet("coordinator_watchdog_installed_at"), String(T0 + 180_000));
});

test("PLUG-532 (P6) project maxReviewRounds & isSpecLevel in reject/resume, literal spec in assertGraphAllowsDirectAction, and watchdog specReviewNextStep", async () => {
  const globalRaw = JSON.stringify({
    ...BASE_POLICY_OBJ,
    maxReviewRounds: 5,
    levels: {
      ...BASE_POLICY_OBJ.levels,
      spec: { description: "Spec", chain: ["medium"], autoFallback: true },
    },
  });
  const globalLoad = parsePolicy(globalRaw, undefined, undefined, T);
  const projectConfigsRaw = JSON.stringify({
    proj_alpha: {
      policy: {
        maxReviewRounds: 2,
        levels: {
          "spec-alpha": { role: "spec", description: "Alpha spec", chain: ["medium"], autoFallback: true },
        },
      },
    },
  });
  const parsed = parseProjectConfigs(projectConfigsRaw, globalLoad, {
    globalRawText: globalRaw,
    t: T,
  });
  const policyFor = (pid?: string | null) =>
    resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy;

  // 1. assertGraphAllowsDirectAction keeps the literal `level === "spec"` recovery
  //    exception (§32.1 п.1 / §31.9 п.5 / §41.10): literal `"spec"` passes, custom
  //    `"spec-alpha"` stays blocked in strict mode.
  const gateStore = makeStore();
  gateStore.insertTask(
    {
      taskKey: "SPEC-A",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "feature",
      level: "medium",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  gateStore.transitionTask(
    {
      taskKey: "SPEC-A",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "run-queue",
      reason: "dispatch",
    },
    T0,
  );
  await assertGraphAllowsDirectAction(gateStore, "SPEC-A", "strict", {
    resolvedProjectId: "proj_alpha",
    command: "delegate",
    level: "spec",
    policyForProject: policyFor,
  });
  await assert.rejects(
    () =>
      assertGraphAllowsDirectAction(gateStore, "SPEC-A", "strict", {
        resolvedProjectId: "proj_alpha",
        command: "delegate",
        level: "spec-alpha",
        policyForProject: policyFor,
      }),
    (e: any) => e.code === "graph-managed",
  );

  gateStore.insertTask(
    {
      taskKey: "SPEC-B",
      projectId: "proj_beta",
      coordinatorThreadId: "thr_example1",
      route: "feature",
      level: "medium",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  gateStore.transitionTask(
    {
      taskKey: "SPEC-B",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "run-queue",
      reason: "dispatch",
    },
    T0,
  );
  await assert.rejects(
    () =>
      assertGraphAllowsDirectAction(gateStore, "SPEC-B", "strict", {
        resolvedProjectId: "proj_beta",
        command: "delegate",
        level: "spec-alpha",
        policyForProject: policyFor,
      }),
    (e: any) => e.code === "graph-managed",
  );

  // 2. Live plugin host: CLI `reject` & `resume` use project's `isSpecLevel`
  //    (`spec-alpha` has role:"spec" in proj_alpha only) AND `run-queue` uses
  //    project's `maxReviewRounds` (2 in proj_alpha vs 5 in proj_beta).
  const dir = makeTempDir("orch-maxrounds-");
  const { cli: hostCli } = makePresetBbCli({
    linkedProjectByTask: { "MR-A": "proj_alpha", "MR-B": "proj_beta", "MR-R": "proj_alpha" },
  });
  const host = createFakePluginHost({
    dataDir: dir,
    settings: {
      policy: globalRaw,
      projectConfigs: projectConfigsRaw,
      workGraph: "strict",
    },
  });
  await createPlugin(host.bb, { bbCli: hostCli, now: () => T0 });
  const db = host.bb.storage.database();
  const hostStore = new DelegationStore(db);
  for (const [key, pid, status] of [
    ["MR-A", "proj_alpha", "running"],
    ["MR-B", "proj_beta", "running"],
    ["MR-R", "proj_alpha", "blocked"],
  ] as const) {
    hostStore.insertTask(
      {
        taskKey: key,
        projectId: pid,
        coordinatorThreadId: "thr_example1",
        route: "feature",
        level: "medium",
        priority: 10,
        confirmationMode: "auto",
        actor: "owner",
      },
      T0,
    );
    hostStore.transitionTask(
      {
        taskKey: key,
        expectedNode: "start",
        expectedStatus: "queued",
        toNode: "spec_review",
        toStatus: status,
        actor: "run-queue",
        reason: "to spec_review",
      },
      T0,
    );
    // Record a completed `spec-alpha` delegation with a commit:
    // - In proj_alpha, `spec-alpha` has role:"spec" → NOT executor code evidence →
    //   reject/resume into `spec` does NOT demand a git code tip.
    // - In proj_beta, `spec-alpha` is NOT a spec level → treated as executor code
    //   evidence → reject into `spec` requires verified code tip and fails closed (`git-error`).
    const d = hostStore.insert({
      taskKey: key,
      projectId: pid,
      coordinatorThreadId: "thr_example1",
      level: "spec-alpha",
      route: "medium",
      preset: "medium",
      provider: "codex",
      round: 1,
    });
    hostStore.setRoundResult(d.id, {
      sha: "c".repeat(40),
      branch: `feat/${key.toLowerCase()}`,
      commits: 1,
      dirty: false,
      envId: null,
    });
    hostStore.setStatus(d.id, "done");
  }

  const prevThreadEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    // Reject MR-A (proj_alpha): `spec-alpha` recognized as spec level → returns to spec/running cleanly!
    const rejAlpha = await host.harness.runCli(
      ["reject", "MR-A", "--target", "spec", "--reason", "needs fix", "--json"],
      { cwd: dir },
    );
    assert.equal(rejAlpha.exitCode, 0, rejAlpha.stdout + rejAlpha.stderr);
    const rejAlphaJson = JSON.parse(rejAlpha.stdout);
    assert.equal(rejAlphaJson.task.node, "spec");
    assert.equal(rejAlphaJson.task.status, "running");

    // Reject MR-B (proj_beta): `spec-alpha` NOT a spec level in proj_beta → treated as code evidence → git-error!
    const rejBeta = await host.harness.runCli(
      ["reject", "MR-B", "--target", "spec", "--reason", "needs fix", "--json"],
      { cwd: dir },
    );
    assert.equal(rejBeta.exitCode, 1);
    const rejBetaJson = JSON.parse(rejBeta.stdout);
    assert.equal(rejBetaJson.error.code, "git-error");

    // Resume MR-R (proj_alpha, blocked → spec): `spec-alpha` recognized as spec level → returns to spec/running cleanly!
    const resAlpha = await host.harness.runCli(
      ["resume", "MR-R", "--target", "spec", "--json"],
      { cwd: dir },
    );
    assert.equal(resAlpha.exitCode, 0, resAlpha.stdout + resAlpha.stderr);
    const resAlphaJson = JSON.parse(resAlpha.stdout);
    assert.equal(resAlphaJson.task.node, "spec");
    assert.equal(resAlphaJson.task.status, "running");
  } finally {
    if (prevThreadEnv !== undefined) process.env.BB_THREAD_ID = prevThreadEnv;
  }

  // 2b. runRunQueue uses project's maxReviewRounds (2 in proj_alpha → blocked vs 5 in proj_beta → spec/running)
  const rqDb = new Database(":memory:");
  for (const m of MIGRATIONS) rqDb.exec(m);
  const rqStore = new DelegationStore(rqDb);
  for (const [key, pid, tid] of [
    ["RQR-A", "proj_alpha", "thr_rqr_a"],
    ["RQR-B", "proj_beta", "thr_rqr_b"],
  ] as const) {
    rqStore.insertTask(
      {
        taskKey: key,
        projectId: pid,
        coordinatorThreadId: "thr_example1",
        route: "feature",
        level: "medium",
        priority: 10,
        confirmationMode: "auto",
        actor: "owner",
      },
      T0,
    );
    rqStore.transitionTask(
      {
        taskKey: key,
        expectedNode: "start",
        expectedStatus: "queued",
        toNode: "spec_review",
        toStatus: "running",
        actor: "run-queue",
        reason: "spec_review",
        updates: {
          payload: JSON.stringify({
            spec_review_verdict: "CHANGES",
            spec_review_blockers: 1,
          }),
        },
      },
      T0,
    );
    rqDb.prepare("UPDATE task_queue SET spec_review_rounds = 1 WHERE task_key = ?").run(key);
  }
  await runRunQueue({
    store: rqStore,
    policy: parsed.globalLoad.policy,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    workGraphMode: "strict",
    maxActiveTasks: 5,
    cmd: createCmd(),
    repoRoot: dir,
    now: () => T0 + 5_000,
    dispatchNode: async () => ({ ok: true }),
  });
  // proj_alpha (maxReviewRounds=2, rounds=1 → 1+1 >= 2): blocked!
  assert.equal(rqStore.getTask("RQR-A")?.node, "spec_review");
  assert.equal(rqStore.getTask("RQR-A")?.status, "blocked");
  // proj_beta (maxReviewRounds=5, rounds=1 → 1+1 < 5): returns to spec/running!
  assert.equal(rqStore.getTask("RQR-B")?.node, "spec");
  assert.equal(rqStore.getTask("RQR-B")?.status, "running");

  // 3. Watchdog `specReviewNextStep` uses project's maxReviewRounds (2 vs 5)
  const wdDb = new Database(":memory:");
  for (const m of MIGRATIONS) wdDb.exec(m);
  const wdStore = new DelegationStore(wdDb);
  for (const [key, pid, tid] of [
    ["WD-A", "proj_alpha", "thr_rev_a"],
    ["WD-B", "proj_beta", "thr_rev_b"],
  ] as const) {
    wdStore.insertTask(
      {
        taskKey: key,
        projectId: pid,
        coordinatorThreadId: "thr_example1",
        route: "feature",
        level: "medium",
        priority: 10,
        confirmationMode: "auto",
        actor: "owner",
      },
      T0,
    );
    wdStore.transitionTask(
      {
        taskKey: key,
        expectedNode: "start",
        expectedStatus: "queued",
        toNode: "spec_review",
        toStatus: "running",
        actor: "run-queue",
        reason: "spec_review",
      },
      T0,
    );
    const del = wdStore.insert({
      taskKey: key,
      projectId: pid,
      coordinatorThreadId: "thr_example1",
      level: "review",
      route: "review",
      preset: "review",
      provider: "claude-code",
      round: 1,
      attach: JSON.stringify({
        kind: "spec_review",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
      }),
    });
    wdStore.setThreadInfo(del.id, tid);
    wdStore.setStatus(del.id, "running");
    wdStore.setTurnStarted(del.id, T0);
    // Advance spec_review_rounds to 1
    wdDb.prepare("UPDATE task_queue SET spec_review_rounds = 1 WHERE task_key = ?").run(key);
  }
  const wdSends: Array<{ threadId: string; text: string }> = [];
  let wdNow = T0 + 10_000;
  const wdBaseCli = makePresetBbCli().cli;
  const wdCli: BbCli = {
    run: async (args, opts) => {
      if (args[0] === "thread" && args[1] === "show") {
        const tid = args[2] ?? "";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            thread: {
              id: tid,
              status: "idle",
              parentThreadId: "thr_example1",
              labels: [],
            },
          }),
          stderr: "",
        };
      }
      return wdBaseCli.run(args, opts);
    },
  };
  const wd = createWatchdog({
    store: wdStore,
    bbCli: wdCli,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "idle" }),
      stop: async () => undefined,
      update: async () => undefined,
      send: async ({ threadId, input }) => {
        wdSends.push({ threadId, text: String((input as any)?.[0]?.text ?? "") });
      },
      output: async () => ({ output: 'ревью спеки\n{"verdict":"CHANGES","blockers":1}' }),
      events: {
        list: async ({ threadId, afterSeq, order }) => {
          if (threadId !== "thr_rev_a" && threadId !== "thr_rev_b") return [];
          const all = [
            { seq: 1, type: "turn/started", createdAt: T0, data: {} },
            { seq: 2, type: "turn/completed", createdAt: T0 + 10, data: { status: "completed" } },
          ];
          const minSeq = afterSeq ? Number(afterSeq) : 0;
          const filtered = all.filter((e) => e.seq > minSeq);
          return order === "desc" ? filtered.slice().reverse() : filtered;
        },
      },
      queuedMessages: { list: async () => [], delete: async () => undefined },
    },
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    policyForProject: policyFor,
    workGraphMode: () => "strict",
    dispatch: async () => ({ threadId: "thr_reissued", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    now: () => wdNow,
    t: T,
  });
  await wd.onThreadEvents({ thread: { id: "thr_rev_a", status: "active" }, sequence: 2 });
  await wd.onThreadIdle({ id: "thr_rev_a", status: "idle" });
  await wd.onThreadEvents({ thread: { id: "thr_rev_b", status: "active" }, sequence: 2 });
  await wd.onThreadIdle({ id: "thr_rev_b", status: "idle" });
  await wd.reconcile();
  wdNow += 121_000;
  await wd.reconcile();
  const alphaMsg = wdSends.filter((s) => s.text.includes("WD-A")).map((s) => s.text).join("\n");
  const betaMsg = wdSends.filter((s) => s.text.includes("WD-B")).map((s) => s.text).join("\n");
  assert.ok(alphaMsg.includes("WD-A") && alphaMsg.includes("Следующий шаг"), `expected WD-A result message, got: ${alphaMsg}`);
  assert.ok(betaMsg.includes("WD-B") && betaMsg.includes("Следующий шаг"), `expected WD-B result message, got: ${betaMsg}`);
  // proj_alpha (maxReviewRounds=2, rounds=1 → 1+1 >= 2): neutral strict hint (no `reject --target spec`)
  assert.ok(!alphaMsg.includes("reject WD-A --target spec"), `expected neutral hint for proj_alpha, got: ${alphaMsg}`);
  // proj_beta (maxReviewRounds=5, rounds=1 → 1+1 < 5): manual return hint (`reject WD-B --target spec`)
  assert.ok(betaMsg.includes("reject WD-B --target spec"), `expected return hint for proj_beta, got: ${betaMsg}`);
});

test("PLUG-532 (P6) delegate & helperWatchdog avoid repeated loadPolicyForProject calls and run-queue deduplicates warnedInvalidProjects per revision", async () => {
  // 1. runDelegate with policyForProject calls loadPolicyForProject ONCE (not 4+ times inside dispatch steps)
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        firstResponseSeconds: 45,
      },
    },
  });
  const delFix = makeDelegateFixture(pc, { "PERF-1": "proj_alpha" });
  let delLoadCalls = 0;
  const origDelLoad = delFix.deps.loadPolicyForProject!;
  delFix.deps.loadPolicyForProject = async (pid) => {
    delLoadCalls++;
    return origDelLoad(pid);
  };
  await runDelegate(
    { taskKey: "PERF-1", level: "medium", caller: makeCaller("proj_alpha") },
    delFix.deps,
  );
  assert.equal(delLoadCalls, 1, "dispatch steps must use sync policyForProject instead of re-calling loadPolicyForProject");

  // 2. helperWatchdog.checkTimers() with policyForProject does NOT call loadPolicyForProject per tick
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const hStore = makeStore();
  const hRow = hStore.insertHelperChecked(
    {
      callerThreadId: "thr_example1",
      coordinatorThreadId: "thr_example1",
      projectId: "proj_alpha",
      level: "simple",
      route: "simple",
      preset: "simple",
      title: "quick check",
    },
    { perCaller: 3 },
  );
  hStore.setHelperThread(hRow.id, "thr_h_perf");
  hStore.setHelperStatus(hRow.id, "running");
  hStore.setHelperTurnStarted(hRow.id, T0);
  let helperLoadCalls = 0;
  const hWd = createHelperWatchdog({
    store: hStore,
    threads: {
      spawn: async () => ({ id: "thr_x" }),
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      stop: async () => undefined,
      send: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
      updatePluginMetadata: async () => undefined,
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => {
      helperLoadCalls++;
      return resolveProjectPolicyFromParsed(parsed, pid);
    },
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy,
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async () => ({
      threadId: "thr_example1",
      projectId: "proj_alpha",
      environmentId: "env_1",
      parentThreadId: null,
      title: "Coord",
      originPluginId: null,
    }),
    presetShow: async () => ({ providerId: "claude-code" }),
    callerSend: async () => undefined,
    now: () => T0 + 10_000,
    t: T,
  });
  await hWd.checkTimers();
  await hWd.checkTimers();
  assert.equal(helperLoadCalls, 0, "helperWatchdog ticks must use sync policyForProject without re-calling loadPolicyForProject");

  // 3. runRunQueue deduplicates warnedInvalidProjects across ticks on the same settings revision
  const rqStore = makeStore();
  rqStore.insertTask(
    {
      taskKey: "DEDUP-1",
      projectId: "proj_broken",
      coordinatorThreadId: "thr_example1",
      route: "fix",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  const brokenParsed = parseProjectConfigs(
    JSON.stringify({ proj_broken: { unknownField: 1 } }),
    BASE_GLOBAL_LOAD,
    { globalRawText: BASE_POLICY_TEXT, t: T },
  );
  const warns: string[] = [];
  const sharedWarned = new Set<string>();
  const runPass = (warnedSet: Set<string>) =>
    runRunQueue({
      store: rqStore,
      policy: brokenParsed.globalLoad.policy,
      loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(brokenParsed, pid),
      warnedInvalidProjects: warnedSet,
      workGraphMode: "strict",
      maxActiveTasks: 3,
      now: () => T0,
      log: { warn: (m) => warns.push(m) },
    });

  await runPass(sharedWarned);
  await runPass(sharedWarned);
  await runPass(sharedWarned);
  assert.equal(
    warns.filter((w) => w.includes("proj_broken")).length,
    1,
    "broken project warning must be emitted once per settings revision",
  );

  // Settings revision change clears/replaces the set → warns once again
  sharedWarned.clear();
  await runPass(sharedWarned);
  assert.equal(
    warns.filter((w) => w.includes("proj_broken")).length,
    2,
    "new settings revision must emit warning again",
  );
});

test("PLUG-532 (P6) project-layer level roles in decideRole/hook, finishDispatchSteps/retrySetupSteps, and watchdog isAuditorDelegationRow", async () => {
  const projectConfigsRaw = JSON.stringify({
    proj_alpha: {
      policy: {
        levels: {
          "audit-alpha": {
            role: "auditor",
            description: "Alpha auditor",
            chain: ["review"],
            autoFallback: true,
          },
          "research-alpha": {
            role: "researcher",
            description: "Alpha researcher",
            chain: ["simple"],
            autoFallback: true,
          },
        },
      },
    },
  });
  const parsed = parseProjectConfigs(projectConfigsRaw, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const policyFor = (pid?: string | null) =>
    resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy;

  // 1. decideRole: delegation on project-layer auditor level & helper on project-layer researcher level
  const baseFacts = {
    status: "pending",
    originPluginId: "orchestrator",
    sourceThreadId: null,
    parentThreadId: "thr_example1",
    attempt: "start-turn",
    origin: null,
  };
  assert.equal(
    decideRole(
      {
        ...baseFacts,
        threadId: "thr_aud_a",
        title: "AUD-1 · alpha audit",
        projectId: "proj_alpha",
      },
      {
        threadRole: () => undefined,
        pendingRole: () => undefined,
        activeDelegationByTaskKey: (k) =>
          k === "AUD-1" ? { level: "audit-alpha", project_id: "proj_alpha" } : undefined,
        policy: policyFor,
      },
    ),
    "auditor",
    "decideRole must resolve project-layer auditor level from row.project_id",
  );
  assert.equal(
    decideRole(
      {
        ...baseFacts,
        threadId: "thr_aud_b",
        title: "AUD-2 · beta fallback",
        projectId: "proj_beta",
      },
      {
        threadRole: () => undefined,
        pendingRole: () => undefined,
        activeDelegationByTaskKey: (k) =>
          k === "AUD-2" ? { level: "audit-alpha", project_id: "proj_beta" } : undefined,
        policy: policyFor,
      },
    ),
    "executor",
    "proj_beta does not define audit-alpha as auditor",
  );
  assert.equal(
    decideRole(
      {
        ...baseFacts,
        threadId: "thr_hlp_a",
        title: "helper#7 · alpha research",
        projectId: "proj_alpha",
      },
      {
        threadRole: () => undefined,
        pendingRole: () => undefined,
        activeDelegationByTaskKey: () => undefined,
        helperById: (id) =>
          id === 7
            ? { status: "running", level: "research-alpha", project_id: "proj_alpha" }
            : undefined,
        policy: policyFor,
      },
    ),
    "researcher",
    "decideRole must resolve project-layer researcher level from helper.project_id",
  );
  assert.equal(
    decideRole(
      {
        ...baseFacts,
        threadId: "thr_hlp_b",
        title: "helper#8 · beta helper",
        projectId: "proj_beta",
      },
      {
        threadRole: () => undefined,
        pendingRole: () => undefined,
        activeDelegationByTaskKey: () => undefined,
        helperById: (id) =>
          id === 8
            ? { status: "running", level: "research-alpha", project_id: "proj_beta" }
            : undefined,
        policy: policyFor,
      },
    ),
    "helper",
    "proj_beta does not define research-alpha as researcher",
  );

  // 2. Live plugin host `message.dispatch` hook (`server.ts` roleProbes.policy)
  const dir = makeTempDir("orch-role-hook-");
  const { cli: hostCli } = makePresetBbCli();
  const host = createFakePluginHost({
    dataDir: dir,
    settings: {
      policy: BASE_POLICY_TEXT,
      projectConfigs: projectConfigsRaw,
    },
  });
  await createPlugin(host.bb, { bbCli: hostCli, now: () => T0 });
  const hostStore = new DelegationStore(host.bb.storage.database());
  hostStore.insert({
    taskKey: "HOOK-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  const helperRow = hostStore.insertHelperChecked(
    {
      callerThreadId: "thr_example1",
      coordinatorThreadId: "thr_example1",
      projectId: "proj_alpha",
      preset: "simple",
      route: "simple",
      level: "research-alpha",
      title: "alpha research",
    },
    { perCaller: 5 },
  );
  const hook = host.harness.registrations.hooks["message.dispatch"];
  assert.ok(hook, "message.dispatch hook must be registered");
  await hook({
    attempt: "start-turn",
    origin: null,
    project: { id: "proj_alpha" },
    thread: {
      id: "thr_hook_aud",
      status: "pending",
      originPluginId: "orchestrator",
      title: "HOOK-1 · audit",
      titleFallback: null,
      sourceThreadId: null,
      parentThreadId: "thr_example1",
      createdAt: T0,
      visibility: "hidden",
    },
    input: null,
  } as never);
  assert.equal(hostStore.threadRole("thr_hook_aud")?.role, "auditor");

  await hook({
    attempt: "start-turn",
    origin: null,
    project: { id: "proj_alpha" },
    thread: {
      id: "thr_hook_hlp",
      status: "pending",
      originPluginId: "orchestrator",
      title: `helper#${helperRow.id} · research`,
      titleFallback: null,
      sourceThreadId: null,
      parentThreadId: "thr_example1",
      createdAt: T0,
      visibility: "hidden",
    },
    input: null,
  } as never);
  assert.equal(hostStore.threadRole("thr_hook_hlp")?.role, "researcher");

  // 3. finishDispatchSteps & retrySetupSteps resolve role from project policy
  const stepStore = makeStore();
  const metadataWrites: Array<{ threadId: string; role: unknown }> = [];
  const stepBbCli: BbCli = {
    async run(args) {
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
        return { exitCode: 0, stdout: JSON.stringify({ preset: { permissionMode: "ask" } }), stderr: "" };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  const stepDeps: DispatchStepsDeps = {
    store: stepStore,
    bbCli: stepBbCli,
    primaryHostId: async () => "host_local",
    policy: () => BASE_GLOBAL_LOAD.policy,
    policyForProject: (pid) => resolveProjectPolicyFromParsed(parsed, pid).policy,
    t: T,
    threads: {
      spawn: async () => ({ id: "thr_unused" }),
      get: async ({ threadId }) => ({
        id: threadId,
        parentThreadId: "thr_example1",
        parentNotifications: "on",
      }),
      update: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      updatePluginMetadata: async ({ threadId, set }) => {
        metadataWrites.push({ threadId, role: set?.role });
      },
    },
  };

  const alphaFinRow = stepStore.insert({
    taskKey: "FIN-A",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  stepStore.setThreadInfo(alphaFinRow.id, "thr_fin_a");
  const betaFinRow = stepStore.insert({
    taskKey: "FIN-B",
    projectId: "proj_beta",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  stepStore.setThreadInfo(betaFinRow.id, "thr_fin_b");

  await finishDispatchSteps(stepStore.get(alphaFinRow.id)!, stepDeps);
  await finishDispatchSteps(stepStore.get(betaFinRow.id)!, stepDeps);
  assert.equal(stepStore.threadRole("thr_fin_a")?.role, "auditor");
  assert.equal(stepStore.threadRole("thr_fin_b")?.role, "executor");
  assert.deepEqual(metadataWrites, [
    { threadId: "thr_fin_a", role: "auditor" },
    { threadId: "thr_fin_b", role: "executor" },
  ]);

  // retrySetupSteps recovers both `thread-role` and `role-metadata` using project policy
  metadataWrites.length = 0;
  const alphaRetryRow = stepStore.insert({
    taskKey: "RET-A",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  stepStore.setThreadInfo(alphaRetryRow.id, "thr_ret_a");
  stepStore.setStatusIf(alphaRetryRow.id, "dispatching", "running");
  stepStore.addSetupError(alphaRetryRow.id, "thread-role", "transient");
  stepStore.addSetupError(alphaRetryRow.id, "role-metadata", "transient");

  const betaRetryRow = stepStore.insert({
    taskKey: "RET-B",
    projectId: "proj_beta",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  stepStore.setThreadInfo(betaRetryRow.id, "thr_ret_b");
  stepStore.setStatusIf(betaRetryRow.id, "dispatching", "running");
  stepStore.addSetupError(betaRetryRow.id, "thread-role", "transient");
  stepStore.addSetupError(betaRetryRow.id, "role-metadata", "transient");

  await retrySetupSteps(stepStore.get(alphaRetryRow.id)!, stepDeps);
  await retrySetupSteps(stepStore.get(betaRetryRow.id)!, stepDeps);
  assert.equal(stepStore.threadRole("thr_ret_a")?.role, "auditor");
  assert.equal(stepStore.threadRole("thr_ret_b")?.role, "executor");
  assert.deepEqual(metadataWrites, [
    { threadId: "thr_ret_a", role: "auditor" },
    { threadId: "thr_ret_b", role: "executor" },
  ]);

  // 4. Watchdog isAuditorDelegationRow: skips remote checkpoints for proj_alpha's audit-alpha
  //    both synchronously (startRemoteCheckpoints via policyForProject) and on reconcile
  //    (via currentPolicy / loadPolicyForProject) even when thread_roles has no row yet.
  const wdStore = makeStore();
  const baseSha = "a".repeat(40);
  const wdAlphaRow = wdStore.insert({
    taskKey: "WDA-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  wdStore.setThreadInfo(wdAlphaRow.id, "thr_wda_1");
  wdStore.setStatusIf(wdAlphaRow.id, "dispatching", "running");
  wdStore.allocateRemoteEpoch({
    taskKey: "WDA-1",
    delegationId: wdAlphaRow.id,
    hostId: "host_remote",
    nodeId: "node_remote",
    baseSha,
    now: T0,
  });

  const wdBetaRow = wdStore.insert({
    taskKey: "WDB-1",
    projectId: "proj_beta",
    coordinatorThreadId: "thr_example1",
    level: "audit-alpha",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
  });
  wdStore.setThreadInfo(wdBetaRow.id, "thr_wdb_1");
  wdStore.setStatusIf(wdBetaRow.id, "dispatching", "running");
  wdStore.allocateRemoteEpoch({
    taskKey: "WDB-1",
    delegationId: wdBetaRow.id,
    hostId: "host_remote",
    nodeId: "node_remote",
    baseSha,
    now: T0,
  });

  const fakePool = {
    getHostClient: () => ({
      renewLease: async () => ({ ok: true, alivePids: [1] }),
    }),
    getNodeByHostId: () => undefined,
    onNodeBootChanged: () => () => undefined,
    releaseDelegateSlot: () => undefined,
    getMonotonicNowMs: () => T0,
  } as any;
  const wdThreads = {
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "active" }),
    events: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
    send: async () => undefined,
    stop: async () => undefined,
    update: async () => undefined,
    output: async () => ({ output: "" }),
    list: async () => [],
  };

  // 4a. Synchronous startRemoteCheckpoints uses policyForProject
  const wdSync = createWatchdog({
    store: wdStore,
    bbCli: stepBbCli,
    threads: wdThreads,
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsed.globalLoad,
    policy: () => parsed.globalLoad.policy,
    policyForProject: policyFor,
    dispatch: async () => {
      throw new Error("unused");
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    workerPoolHealth: fakePool,
    resolveRepoRoot: async () => "/tmp/repo-unused",
    remoteCheckpointIntervalMs: 60_000,
    now: () => T0,
    t: T,
  });
  try {
    wdSync.startRemoteCheckpoints(wdStore.get(wdAlphaRow.id)!);
    wdSync.startRemoteCheckpoints(wdStore.get(wdBetaRow.id)!);
    assert.equal(
      wdSync.hasRemoteCheckpointLoop(wdAlphaRow.id),
      false,
      "proj_alpha audit-alpha is an auditor and must not start remote checkpoints",
    );
    assert.equal(
      wdSync.hasRemoteCheckpointLoop(wdBetaRow.id),
      true,
      "proj_beta audit-alpha is not an auditor and starts remote checkpoints",
    );
  } finally {
    await wdSync.stopAllRemoteCheckpoints();
    await wdSync.stopAllRemoteLeases();
  }

  // 4b. reconcile() resolves per-project policy via currentPolicy(delegationEffectiveProjectId)
  //     even when only async loadPolicyForProject is provided.
  const wdAsync = createWatchdog({
    store: wdStore,
    bbCli: stepBbCli,
    threads: wdThreads,
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    dispatch: async () => {
      throw new Error("unused");
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    workerPoolHealth: fakePool,
    resolveRepoRoot: async () => "/tmp/repo-unused",
    remoteCheckpointIntervalMs: 60_000,
    remoteLeaseIntervalMs: 60_000,
    now: () => T0,
    t: T,
  });
  try {
    const rec = await wdAsync.reconcile();
    assert.deepEqual(rec.errors, [], "reconcile should complete without errors");
    assert.equal(
      wdAsync.hasRemoteCheckpointLoop(wdAlphaRow.id),
      false,
      "reconcile must treat proj_alpha audit-alpha as auditor via loadPolicyForProject",
    );
    assert.equal(
      wdAsync.hasRemoteCheckpointLoop(wdBetaRow.id),
      true,
      "reconcile must start remote checkpoints for proj_beta non-auditor row",
    );
  } finally {
    await wdAsync.stopAllRemoteCheckpoints();
    await wdAsync.stopAllRemoteLeases();
  }
});

test("PLUG-643 F47: a layer's own failover block does not inherit the global role chains", () => {
  const chain = [{ provider: "codex" }];
  const text = JSON.stringify({
    ...BASE_POLICY_OBJ,
    coordinatorFailover: { enabled: true, chain, chains: { architect: [{ provider: "claude-code" }] } },
  });
  const parsed = parseProjectConfigs(JSON.stringify({
    proj_demo_own: { policy: { coordinatorFailover: { enabled: true, chain } } },
    proj_demo_plain: { policy: { maxReviewRounds: 4 } },
  }), parsePolicy(text, undefined, undefined, T), { globalRawText: text, t: T });
  const block = (projectId: string) =>
    resolveProjectPolicyFromParsed(parsed, projectId).policy?.coordinatorFailover;
  assert.equal(block("proj_demo_own")?.chains, undefined);
  assert.deepEqual(block("proj_demo_own")?.chain, chain);
  assert.deepEqual(block("proj_demo_plain")?.chains, { architect: [{ provider: "claude-code" }] });
});

test("PLUG-643 F29: a broken policy keeps the failover epoch across settings, a restart and the repair", async (t) => {
  const layer = (failover: unknown) =>
    JSON.stringify({ proj_demo_a: { policy: { coordinatorFailover: failover } } });
  const good = { policy: BASE_POLICY_TEXT, projectConfigs: layer({ enabled: true, chain: [{ provider: "codex" }] }), language: "ru" };
  const broken = {
    "the only enabling layer": { projectConfigs: layer({ enabled: true, chain: [] }) },
    "the whole projectConfigs JSON": { projectConfigs: "{broken" },
    "the global policy": { policy: "{broken" },
  };
  const EPOCH = "coord_failover_epoch";
  const LOCK = "coord_failover:thr_demo_source";
  for (const [label, patch] of Object.entries(broken)) {
    await t.test(label, async () => {
      const dataDir = makeTempDir("orch-f29-");
      // The fake host keeps no database between starts: a restart gets the rows back first.
      const start = async (settings: Record<string, string>, rows: Record<string, string> = {}) => {
        const host = createFakePluginHost({
          pluginId: "orchestrator", dataDir, settings,
          agentSkillIds: ["orchestrator-setup-ru", "orchestrator-coordinator-ru"],
        });
        const db = host.bb.storage.database();
        host.bb.storage.migrate(db, [...MIGRATIONS]);
        const store = new DelegationStore(db);
        for (const [key, value] of Object.entries(rows)) store.metaSet(key, value);
        await createPlugin(host.bb, { bbCli: makePresetBbCli().cli, now: () => clock });
        return { host, store };
      };
      let clock = T0;
      const first = await start(good);
      assert.equal(first.store.metaGet(EPOCH), String(T0));
      const lock = JSON.stringify({ state: "detected", at: T0, detectedAt: T0, fromProvider: "codex", selfStopped: true });
      first.store.metaSet(LOCK, lock);
      clock += 60_000;
      await first.host.harness.setSettings({ ...good, ...patch });
      assert.equal(first.store.metaGet(EPOCH), String(T0));

      const second = await start({ ...good, ...patch }, { [EPOCH]: String(T0), [LOCK]: lock });
      assert.equal(second.store.metaGet(EPOCH), String(T0), "the start with a broken policy");
      assert.equal(second.store.metaGet(LOCK), lock);
      await second.host.harness.setSettings(good);
      assert.equal(second.store.metaGet(EPOCH), String(T0), "the repair is not a new epoch");
      await second.host.harness.setSettings({ ...good, projectConfigs: "" });
      assert.equal(second.store.metaGet(EPOCH), undefined, "disabled everywhere and nothing is broken");
    });
  }
});

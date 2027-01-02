/**
 * PLUG-533 (W1, W2, W3, W4, W5, W7): Per-project configs Wave 2 behavioral fields,
 * approval menu RPC/UI, defaultRole, roleTexts/handoffPath/gitInstructions + 2500-char
 * budget, mergeAutofix, helpers, shadowObserveStoreEvent, and inactiveFields cleanup.
 *
 * Synthetic fixtures only (Zero-Leak): `proj_alpha`, `proj_beta`, `thr_example1`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin, pendingRoleRpc, rpcContract } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { runDelegate } from "../src/delegate.js";
import { T_RU } from "../src/i18n/index.js";
import { RU } from "../src/i18n/ru.js";
import { runHelper } from "../src/helper.js";
import { runMerge } from "../src/merge.js";
import { canonicalPresetName, parsePolicy } from "../src/policy.js";
import {
  parseProjectConfigs,
  resolveProjectBehavior,
  resolveProjectPolicyFromParsed,
} from "../src/project-config.js";
import {
  decideRole,
  ROLE_INSTRUCTIONS_MAX,
  roleInstructions,
} from "../src/roles.js";
import { shadowObserveStoreEvent } from "../src/shadow-reconcile.js";
import { resolveEffectiveApprovalMode } from "../src/spec-gate.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { runRunQueue } from "../src/workgraph.js";
import {
  effectiveWorkGraphProjectsMap,
  hasStrictWorkGraph,
} from "../src/workgraph-mode.js";
import { makeTempDir } from "./helpers/temp.js";

const GLOBAL_POLICY_OBJ = {
  version: 1,
  limits: { maxActive: 4, perLevel: { medium: 2 } },
  levels: {
    complex: { chain: ["complex"], autoFallback: true },
    medium: { chain: ["medium", "simple"], autoFallback: true },
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["review"], autoFallback: true },
    "release-audit": { role: "auditor", chain: ["audit"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "claude-code" },
    medium: { preset: "medium", provider: "codex" },
    simple: { preset: "simple", provider: "acp-opencode" },
    "simple-alt": { preset: "simple-alt", provider: "acp-opencode" },
    review: { preset: "review", provider: "claude-code" },
    audit: { preset: "audit", provider: "claude-code" },
  },
};

const GLOBAL_POLICY = JSON.stringify(GLOBAL_POLICY_OBJ);

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function makeFakeCli(
  projects: Array<{ id: string; path: string }> = [],
  tasksByKey: Record<string, { projectId?: string; status?: string }> = {},
): BbCli {
  return {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset list")) {
        return ok(
          JSON.stringify({
            presets: [
              { name: "complex", id: "p-c" },
              { name: "medium", id: "p-m" },
              { name: "simple", id: "p-s" },
              { name: "simple-alt", id: "p-sa" },
              { name: "review", id: "p-r" },
              { name: "audit", id: "p-a" },
            ],
          }),
        );
      }
      if (key.startsWith("tasks preset show ")) {
        const name = args[3] ?? "simple";
        const providerByPreset: Record<string, string> = {
          complex: "claude-code",
          medium: "codex",
          simple: "acp-opencode",
          "simple-alt": "acp-opencode",
          review: "claude-code",
          audit: "claude-code",
        };
        return ok(
          JSON.stringify({
            preset: {
              name,
              providerId: providerByPreset[name] ?? "claude-code",
              modelId: "test-model",
              permissionMode: "full-access",
              environmentKind: "new-worktree",
              baseBranch: "main",
            },
          }),
        );
      }
      if (key.startsWith("tasks show ")) {
        const tk = args[2] ?? "";
        const info = tasksByKey[tk];
        if (!info) return { exitCode: 1, stdout: "", stderr: "not found" };
        return ok(
          JSON.stringify({
            task: {
              id: `task_${tk}`,
              key: tk,
              title: `Task ${tk}`,
              description: "Synthetic task",
              projectId: info.projectId ?? null,
              bbProjectId: info.projectId ?? null,
              project: {
                id: `tp_${info.projectId ?? "none"}`,
                bbProjectId: info.projectId ?? null,
              },
              status: info.status ?? "open",
            },
            project: {
              id: `tp_${info.projectId ?? "none"}`,
              bbProjectId: info.projectId ?? null,
              linkedBbProjectId: info.projectId ?? null,
            },
          }),
        );
      }
      if (key.startsWith("project list")) {
        return ok(
          JSON.stringify(
            projects.map((p) => ({
              id: p.id,
              sources: [{ type: "local_path", path: p.path, isDefault: true }],
            })),
          ),
        );
      }
      return ok();
    },
  };
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bareOrigin = `${dir}.origin.git`;
  mkdirSync(bareOrigin, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: bareOrigin });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Author"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: dir });
  execFileSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

async function createWave2Host(opts: {
  settings?: Record<string, string | boolean>;
  cli?: BbCli;
  cmd?: CmdRunner;
  now?: () => number;
  threads?: Record<string, { id: string; projectId: string; status?: string; parentThreadId?: string | null; environmentId?: string | null; originPluginId?: string | null }>;
  projects?: Array<{ id: string; path: string }>;
  coalesceSettingsWrites?: boolean;
} = {}) {
  const savedWrites: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const needsConfigMessages: string[] = [];
  const sentMessages: Array<{ threadId: string; text: string }> = [];
  let coalescedQueue: Array<{ patch: Record<string, unknown>; resolve: () => void }> | null = null;
  let flushCoalesced: (() => Promise<void>) | null = null;

  const threadsMap: Record<
    string,
    {
      id: string;
      projectId: string;
      status?: string;
      parentThreadId?: string | null;
      environmentId?: string | null;
      originPluginId?: string | null;
      archivedAt?: number | null;
      deletedAt?: number | null;
    }
  > = opts.threads ?? {
    thr_example1: {
      id: "thr_example1",
      projectId: "proj_alpha",
      status: "active",
      parentThreadId: null,
      environmentId: "env_alpha",
      originPluginId: null,
      archivedAt: null,
      deletedAt: null,
    },
  };

  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-w2-"),
    settings: {
      policy: GLOBAL_POLICY,
      language: "ru",
      ...(opts.settings ?? {}),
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
          return { archivedAt: null, deletedAt: null, ...found };
        },
        send: async (args: {
          threadId: string;
          input?: Array<{ text?: string }>;
        }) => {
          const text = (args.input ?? []).map((x) => x.text ?? "").join("");
          sentMessages.push({ threadId: args.threadId, text });
          return { ok: true };
        },
        list: async () => [],
        spawn: async () => ({ id: "thr_spawned_1" }),
        updatePluginMetadata: async () => ({}),
        getPluginMetadata: async () => ({}),
      },
      environments: {
        get: async () => ({ id: "env_alpha", hostId: "host_local" }),
      },
      projects: {
        list: async () =>
          (opts.projects ?? []).map((p) => ({
            id: p.id,
            name: p.id,
            sources: [{ type: "local_path", path: p.path, hostId: "host_local", isDefault: true }],
          })),
      },
      system: {
        config: async () => ({ primaryHostId: "host_local" }),
      },
    } as never,
  });

  const origWarn = host.bb.log.warn.bind(host.bb.log);
  host.bb.log.warn = (msg: string) => {
    warnings.push(msg);
    return origWarn(msg);
  };
  const origNeeds = host.bb.status.needsConfiguration.bind(host.bb.status);
  host.bb.status.needsConfiguration = (msg: string) => {
    needsConfigMessages.push(msg);
    return origNeeds(msg);
  };

  const onChangeListeners: Array<(next: any, prev?: any) => void> = [];
  let currentSettingsState: Record<string, unknown> = {
    policy: GLOBAL_POLICY,
    language: "ru",
    workGraph: "off",
    workGraphProjects: "",
    approvalMode: "",
    defaultRole: "",
    gitInstructions: "",
    roleTexts: "",
    handoffPath: "",
    mergeAutofix: false,
    helpers: "",
    projectConfigs: "",
    ...(opts.settings ?? {}),
  };

  const origDefine = host.bb.settings.define.bind(host.bb.settings);
  host.bb.settings.define = ((schema: any) => {
    const handle = origDefine(schema);
    if (opts.coalesceSettingsWrites) {
      coalescedQueue = [];
      let lastDeliveredState = { ...currentSettingsState };
      flushCoalesced = async () => {
        if (!coalescedQueue || coalescedQueue.length === 0) return;
        const prev = { ...lastDeliveredState };
        const items = coalescedQueue.splice(0, coalescedQueue.length);
        for (const it of items) {
          for (const [k, v] of Object.entries(it.patch)) {
            currentSettingsState[k] = v ?? "";
          }
        }
        lastDeliveredState = { ...currentSettingsState };
        for (const fn of onChangeListeners) fn({ ...currentSettingsState }, prev);
        for (const it of items) it.resolve();
      };
      return {
        get: async () => ({ ...currentSettingsState }),
        onChange: (cb: (next: any, prev?: any) => void) => {
          onChangeListeners.push(cb);
          return () => {};
        },
        experimental_set: async (patch: Record<string, unknown>) => {
          savedWrites.push(patch);
          // Apply immediately to backing state so sequential reads see it,
          // while coalescing onChange delivery until `flushCoalesced()`.
          for (const [k, v] of Object.entries(patch)) {
            currentSettingsState[k] = v ?? "";
          }
          coalescedQueue!.push({ patch, resolve: () => {} });
        },
      } as any;
    }

    const origHandleSet = (handle as any).experimental_set?.bind(handle);
    const origHandleOnChange = handle.onChange.bind(handle);
    handle.onChange = (cb: any) => {
      onChangeListeners.push(cb);
      return origHandleOnChange(cb);
    };
    (handle as any).experimental_set = async (patch: Record<string, unknown>) => {
      savedWrites.push(patch);
      if (origHandleSet) {
        await origHandleSet(patch);
        const cur = await handle.get();
        currentSettingsState = { ...cur };
        return;
      }
      const prev = { ...currentSettingsState };
      for (const [k, v] of Object.entries(patch)) {
        currentSettingsState[k] = v ?? "";
      }
      await host.harness.setSettings(patch as any);
      for (const fn of onChangeListeners) fn({ ...currentSettingsState }, prev);
    };
    return handle;
  }) as typeof host.bb.settings.define;

  await createPlugin(host.bb, {
    bbCli: opts.cli ?? makeFakeCli(),
    cmd: opts.cmd ?? createCmd(),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const db = host.bb.storage.database();
  const store = new DelegationStore(db);

  return {
    host,
    store,
    savedWrites,
    warnings,
    needsConfigMessages,
    sentMessages,
    flushCoalesced: () => flushCoalesced?.() ?? Promise.resolve(),
    triggerRawOnChange: (nextPatch: Record<string, unknown>, prevOverride?: Record<string, unknown>) => {
      const prev = prevOverride ?? { ...currentSettingsState };
      currentSettingsState = { ...currentSettingsState, ...nextPatch };
      for (const fn of onChangeListeners) fn({ ...currentSettingsState }, prev);
    },
  };
}

function makeStandaloneStore(): DelegationStore {
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-w2-store-"),
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...MIGRATIONS]);
  return new DelegationStore(db);
}

// ── W1: workGraph (§41.9 п.1) ──────────────────────────────────────────────

test("PLUG-533 (W1) workGraph priority: active workGraphProjects > projectConfigs.workGraph > global, expiry, hasStrictWorkGraph, runRunQueue", async () => {
  // Pure helpers: effectiveWorkGraphProjectsMap & hasStrictWorkGraph
  const mergedOff = effectiveWorkGraphProjectsMap(
    { proj_alpha: "strict" },
    { proj_alpha: "off" },
  );
  assert.deepEqual(mergedOff, { proj_alpha: "off" });
  assert.equal(hasStrictWorkGraph("off", { proj_alpha: "strict" }), true);
  assert.equal(hasStrictWorkGraph("off", mergedOff), false);

  // Server integration with mock clock
  let clock = Date.parse("2026-12-14T10:00:00Z");
  const untilIso = new Date(clock + 60 * 60 * 1000).toISOString();
  const pc = JSON.stringify({
    proj_alpha: { workGraph: "strict" },
  });

  const { host, store, savedWrites, sentMessages } = await createWave2Host({
    settings: {
      workGraph: "off",
      projectConfigs: pc,
    },
    cli: makeFakeCli([], {
      "ALPHA-1": { projectId: "proj_alpha" },
      "BETA-1": { projectId: "proj_beta" },
    }),
    now: () => clock,
    threads: {
      thr_example1: {
        id: "thr_example1",
        projectId: "proj_alpha",
        status: "active",
        parentThreadId: null,
        environmentId: "env_alpha",
        originPluginId: null,
      },
      thr_beta: {
        id: "thr_beta",
        projectId: "proj_beta",
        status: "active",
        parentThreadId: null,
        environmentId: "env_beta",
        originPluginId: null,
      },
    },
  });

  // 1. Layer strict without override -> proj_alpha strict, proj_beta off
  const alphaMode = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { workGraph?: string };
  assert.equal(alphaMode.workGraph, "strict");
  const betaMode = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_beta",
  })) as { workGraph?: string };
  assert.equal(betaMode.workGraph, "off");

  // Direct delegate on proj_alpha -> graph-required; on proj_beta -> allowed past graph gate
  store.setThreadRole("thr_example1", "orchestrator", "owner");
  store.setThreadRole("thr_beta", "orchestrator", "owner");
  const delAlpha = await host.harness.runCli(
    ["delegate", "ALPHA-1", "--level", "simple", "--json"],
    { threadId: "thr_example1", projectId: "proj_alpha" },
  );
  assert.notEqual(delAlpha.exitCode, 0);
  assert.match(delAlpha.stdout + delAlpha.stderr, /graph-required/);

  // 2. Unexpired timed override `off` overrides layer `strict`
  await host.harness.setSettings({
    workGraphProjects: JSON.stringify({
      proj_alpha: { mode: "off", until: untilIso, reason: "maintenance" },
    }),
  });
  const duringOverride = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { workGraph?: string };
  assert.equal(duringOverride.workGraph, "off");

  // 3. After expiry -> returns to `strict` without touching projectConfigs, notifies coordinator "было off, стало strict"
  store.insertTask({
    taskKey: "ALPHA-2",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    route: "fix",
    level: "simple",
    confirmationMode: "auto",
  });
  savedWrites.length = 0;
  clock += 2 * 60 * 60 * 1000;
  const rqRes = await host.harness.runCli(["run-queue", "--json"]);
  assert.equal(rqRes.exitCode, 0);

  const afterExpiry = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { workGraph?: string };
  assert.equal(afterExpiry.workGraph, "strict");
  // expireWorkGraphOverrides only wrote workGraphProjects, never projectConfigs
  assert.ok(savedWrites.some((w) => "workGraphProjects" in w));
  assert.equal(savedWrites.some((w) => "projectConfigs" in w), false);
  // Coordinator notified "было off, стало strict"
  assert.ok(
    sentMessages.some((m) => m.threadId === "thr_example1" && /было off, стало strict/.test(m.text)),
    `expected expiry notice with 'было off, стало strict', got: ${JSON.stringify(sentMessages)}`,
  );

  // 4. capOffOverrides (>24h off) writes only workGraphProjects, never projectConfigs
  savedWrites.length = 0;
  const farFuture = new Date(clock + 48 * 60 * 60 * 1000).toISOString();
  await host.harness.setSettings({
    workGraphProjects: JSON.stringify({
      proj_alpha: { mode: "off", until: farFuture },
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(savedWrites.some((w) => "projectConfigs" in w), false);

  // 5. Permanent override "shadow" beats layer "strict"
  await host.harness.setSettings({
    workGraphProjects: JSON.stringify({ proj_alpha: "shadow" }),
  });
  const shadowMode = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { workGraph?: string };
  assert.equal(shadowMode.workGraph, "shadow");

  // 6. Invalid layer with workGraph: "strict" -> falls back to override/global
  await host.harness.setSettings({
    workGraphProjects: "",
    projectConfigs: JSON.stringify({
      proj_alpha: { workGraph: "strict", unknownBadKey: 123 },
    }),
  });
  const invalidFallback = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { workGraph?: string };
  assert.equal(invalidFallback.workGraph, "off");

  // 7. runRunQueue advances proj_alpha task via layer strict mode (shouldAdvance)
  const rqStore = makeStandaloneStore();
  const rqRepo = join(makeTempDir("orch-w1-rq-"), "repo");
  initGitRepo(rqRepo);
  rqStore.insertTask({
    taskKey: "ALPHA-3",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    route: "research",
    level: "complex",
    confirmationMode: "auto",
  });
  const dispatched: string[] = [];
  const globalLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
  const rqOut = await runRunQueue({
    store: rqStore,
    workGraphMode: "off",
    workGraphProjects: effectiveWorkGraphProjectsMap({ proj_alpha: "strict" }, {}),
    policy: globalLoad.policy,
    routePolicy: () => globalLoad,
    repoRoot: rqRepo,
    cmd: createCmd(),
    dispatchNode: async (task, node) => {
      dispatched.push(`${task.task_key}:${node}`);
      return { ok: true, delegationId: 1 };
    },
  });
  assert.equal(rqOut.activeCount, 1);
  assert.ok(dispatched.some((x) => x.startsWith("ALPHA-3:")));
});

// ── W2: approvalMode & RoleApprovalMenu (§41.9 пп. 2, 7) ──────────────────

test("PLUG-533 (W2) approvalMode resolution, enqueue, runRunQueue, RPC projectApprovalMode/setProjectApprovalMode, value-bound intents, and app.tsx", async () => {
  // 1. resolveEffectiveApprovalMode calls function with projectId; taskConfirmationMode wins first
  const seenPids: Array<string | null | undefined> = [];
  assert.equal(
    resolveEffectiveApprovalMode({
      approvalMode: (pid) => {
        seenPids.push(pid);
        return pid === "proj_alpha" ? "manual" : "auto";
      },
      projectId: "proj_alpha",
      route: "fix",
    }),
    "manual",
  );
  assert.deepEqual(seenPids, ["proj_alpha"]);
  assert.equal(
    resolveEffectiveApprovalMode({
      taskConfirmationMode: "auto",
      approvalMode: () => "manual",
      projectId: "proj_alpha",
      route: "feature",
    }),
    "auto",
  );

  // 2. runRunQueue with approvalModeForProject passes per-project approvalMode into task deps
  {
    const store = makeStandaloneStore();
    const repo = makeTempDir("orch-w2-rq-");
    initGitRepo(repo);
    store.insertTask({
      taskKey: "ALPHA-10",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "feature",
      level: "medium",
      confirmationMode: "auto",
    });
    const globalLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
    const receivedByPid: string[] = [];
    await runRunQueue({
      store,
      workGraphMode: "strict",
      policy: globalLoad.policy,
      routePolicy: () => globalLoad,
      repoRoot: repo,
      approvalMode: "auto",
      approvalModeForProject: (pid) => {
        if (pid) receivedByPid.push(pid);
        return pid === "proj_alpha" ? "manual" : "auto";
      },
      dispatchNode: async () => ({ ok: true, delegationId: 1 }),
    });
    assert.ok(receivedByPid.includes("proj_alpha"));
  }

  // 3. Server host with global approvalMode="auto", proj_alpha="manual", proj_beta without layer
  const prevThreadEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
  const repoDir = join(makeTempDir("orch-w2-enq-"), "repo");
  initGitRepo(repoDir);
  const { host, store, savedWrites } = await createWave2Host({
    settings: {
      policy: JSON.stringify({
        ...GLOBAL_POLICY_OBJ,
        checks: { commands: ["npm test"] },
      }),
      release: JSON.stringify({ defaults: { checks: ["npm test"] } }),
      workGraph: "strict",
      approvalMode: "auto",
      projectConfigs: JSON.stringify({
        proj_alpha: { approvalMode: "manual" },
      }),
    },
    projects: [
      { id: "proj_alpha", path: repoDir },
      { id: "proj_beta", path: repoDir },
    ],
    cli: makeFakeCli(
      [
        { id: "proj_alpha", path: repoDir },
        { id: "proj_beta", path: repoDir },
      ],
      {
        "ALPHA-20": { projectId: "proj_alpha" },
        "BETA-20": { projectId: "proj_beta" },
      },
    ),
    threads: {
      thr_example1: {
        id: "thr_example1",
        projectId: "proj_alpha",
        status: "active",
        parentThreadId: null,
        environmentId: "env_alpha",
        originPluginId: null,
      },
      thr_beta: {
        id: "thr_beta",
        projectId: "proj_beta",
        status: "active",
        parentThreadId: null,
        environmentId: "env_beta",
        originPluginId: null,
      },
    },
  });

  // enqueue feature for proj_alpha by owner without --mode -> manual
  const enqAlpha = await host.harness.runCli(
    ["enqueue", "ALPHA-20", "--route", "feature", "--acceptance", "W2 criteria", "--json"],
    { cwd: repoDir },
  );
  assert.equal(enqAlpha.exitCode, 0, enqAlpha.stdout + enqAlpha.stderr);
  assert.equal(JSON.parse(enqAlpha.stdout).task.confirmation_mode, "manual");

  // enqueue fix by agent for proj_beta -> auto
  const enqBeta = await host.harness.runCli(
    ["enqueue", "BETA-20", "--route", "fix", "--json"],
    { cwd: repoDir, threadId: "thr_beta", projectId: "proj_beta" },
  );
  assert.equal(enqBeta.exitCode, 0, enqBeta.stdout + enqBeta.stderr);
  assert.equal(JSON.parse(enqBeta.stdout).task.confirmation_mode, "auto");

  // RPC projectApprovalMode({ threadId: "thr_example1" }) -> source: "project" and validates against zod schema
  const alphaRpc = (await host.harness.callRpc("projectApprovalMode", {
    threadId: "thr_example1",
  })) as Record<string, unknown>;
  const parsedAlphaRpc = rpcContract.projectApprovalMode.output.parse(alphaRpc);
  assert.equal(parsedAlphaRpc.mode, "manual");
  assert.equal(parsedAlphaRpc.source, "project");
  assert.equal(parsedAlphaRpc.projectId, "proj_alpha");

  const betaRpc = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_beta",
  })) as Record<string, unknown>;
  const parsedBetaRpc = rpcContract.projectApprovalMode.output.parse(betaRpc);
  assert.equal(parsedBetaRpc.mode, "auto");
  assert.equal(parsedBetaRpc.source, "global");

  // setProjectApprovalMode({ projectId: "proj_beta", mode: "manual" }) -> writes ONLY projectConfigs
  savedWrites.length = 0;
  await host.harness.callRpc("setProjectApprovalMode", {
    projectId: "proj_beta",
    mode: "manual",
  });
  assert.equal(savedWrites.length, 1);
  assert.deepEqual(Object.keys(savedWrites[0]!), ["projectConfigs"]);
  const afterBetaSet = JSON.parse(String(savedWrites[0]!.projectConfigs));
  assert.deepEqual(afterBetaSet.proj_beta, { approvalMode: "manual" });
  assert.deepEqual(afterBetaSet.proj_alpha, { approvalMode: "manual" });
  // Global approvalMode untouched, 0 alert cards, setting.changed has source: "menu"
  assert.equal(host.harness.pendingInteractions.length, 0);
  const eventsAfterSet = store.listEvents("setting.changed");
  const lastEvt = JSON.parse(eventsAfterSet[eventsAfterSet.length - 1]!.payload);
  assert.equal(lastEvt.setting, "projectConfigs");
  assert.equal(lastEvt.source, "menu");

  // Repeat write of identical mode -> 0 writes, no intent recorded
  savedWrites.length = 0;
  await host.harness.callRpc("setProjectApprovalMode", {
    projectId: "proj_beta",
    mode: "manual",
  });
  assert.equal(savedWrites.length, 0);

  // mode: null deletes key and removes emptied layer
  await host.harness.callRpc("setProjectApprovalMode", {
    projectId: "proj_beta",
    mode: null,
  });
  assert.equal(savedWrites.length, 1);
  const afterBetaClear = JSON.parse(String(savedWrites[0]!.projectConfigs));
  assert.equal("proj_beta" in afterBetaClear, false);
  assert.deepEqual(afterBetaClear.proj_alpha, { approvalMode: "manual" });
  assert.equal(host.harness.pendingInteractions.length, 0);

  // Layer with approvalMode: "" -> inherits global
  await host.harness.setSettings({
    projectConfigs: JSON.stringify({ proj_alpha: { approvalMode: "" } }),
  });
  const emptyInheritRpc = (await host.harness.callRpc("projectApprovalMode", {
    projectId: "proj_alpha",
  })) as { mode: string | null; source?: string };
  assert.equal(emptyInheritRpc.mode, "auto");
  assert.equal(emptyInheritRpc.source, "global");

  // projectId: null -> writes global approvalMode with source: "menu"
  savedWrites.length = 0;
  const cardsBeforeGlobal = host.harness.pendingInteractions.length;
  await host.harness.callRpc("setProjectApprovalMode", {
    projectId: null,
    mode: "manual",
  });
  assert.equal(savedWrites.length, 1);
  assert.deepEqual(Object.keys(savedWrites[0]!), ["approvalMode"]);
  assert.equal(host.harness.pendingInteractions.length, cardsBeforeGlobal);

  // Broken JSON projectConfigs -> project-policy-invalid, 0 writes
  await host.harness.setSettings({ projectConfigs: "{broken" });
  savedWrites.length = 0;
  await assert.rejects(
    () =>
      host.harness.callRpc("setProjectApprovalMode", {
        projectId: "proj_alpha",
        mode: "auto",
      }),
    /project-policy-invalid/,
  );
  assert.equal(savedWrites.length, 0);

  // Layer that exceeds 2500 budget after writing "auto" -> project-policy-invalid, 0 writes
  const baseOrchLen = roleInstructions("orchestrator", {
    approvalMode: "manual",
    t: T_RU,
  }).length;
  const autoOrchLen = roleInstructions("orchestrator", {
    approvalMode: "auto",
    t: T_RU,
  }).length;
  assert.ok(autoOrchLen > baseOrchLen, "auto mode adds role.auto.orchestrator text");
  const tightExtra = "x".repeat(ROLE_INSTRUCTIONS_MAX - baseOrchLen - 2);
  await host.harness.setSettings({
    approvalMode: "manual",
    projectConfigs: JSON.stringify({
      proj_alpha: { roleTexts: { orchestrator: tightExtra } },
    }),
  });
  savedWrites.length = 0;
  await assert.rejects(
    () =>
      host.harness.callRpc("setProjectApprovalMode", {
        projectId: "proj_alpha",
        mode: "auto",
      }),
    /project-policy-invalid/,
  );
  assert.equal(savedWrites.length, 0);

  // 4. Sequential & parallel writes (Promise.all) + coalesced onChange + foreign write in TTL window
  {
    const { host: h2, store: s2, flushCoalesced, triggerRawOnChange } = await createWave2Host({
      settings: { workGraph: "strict", approvalMode: "auto", projectConfigs: "" },
      coalesceSettingsWrites: true,
    });
    s2.setThreadRole("thr_example1", "orchestrator", "owner");

    // Two parallel writes for different projects preserve both layers
    await Promise.all([
      h2.harness.callRpc("setProjectApprovalMode", { projectId: "proj_alpha", mode: "manual" }),
      h2.harness.callRpc("setProjectApprovalMode", { projectId: "proj_beta", mode: "auto" }),
    ]);
    // Coalesced into a single onChange with the final combined JSON -> 1 event with source="menu", 0 cards
    await flushCoalesced();
    const coalescedEvents = s2.listEvents("setting.changed").map((e) => JSON.parse(e.payload));
    assert.equal(coalescedEvents.length, 1);
    assert.equal(coalescedEvents[0].source, "menu");
    const finalDict = JSON.parse(coalescedEvents[0].newValue);
    assert.deepEqual(finalDict, {
      proj_alpha: { approvalMode: "manual" },
      proj_beta: { approvalMode: "auto" },
    });
    assert.equal(h2.harness.pendingInteractions.length, 0);

    // Sequential write followed by a foreign write with different value during unconsumed TTL window
    await h2.harness.callRpc("setProjectApprovalMode", { projectId: "proj_alpha", mode: "auto" });
    // Before flushCoalesced consumes the menu intent, a foreign write lands with a different value
    const foreignVal = JSON.stringify({
      proj_alpha: { approvalMode: "auto", maxActiveTasks: 9 },
      proj_beta: { approvalMode: "auto" },
    });
    triggerRawOnChange({ projectConfigs: foreignVal });
    await new Promise((r) => setTimeout(r, 20));
    const afterForeignEvents = s2.listEvents("setting.changed").map((e) => JSON.parse(e.payload));
    const lastForeign = afterForeignEvents[afterForeignEvents.length - 1];
    assert.equal(lastForeign.source, "outside_menu");
    assert.equal(h2.harness.pendingInteractions.length, 1);
  }

  // 5. Two sequential & parallel writes with normal (non-coalesced) settings -> all source="menu", 0 cards
  {
    const { host: h3, store: s3 } = await createWave2Host({
      settings: { workGraph: "strict", approvalMode: "auto", projectConfigs: "" },
    });
    await h3.harness.callRpc("setProjectApprovalMode", { projectId: "proj_alpha", mode: "manual" });
    await h3.harness.callRpc("setProjectApprovalMode", { projectId: "proj_beta", mode: "manual" });
    await Promise.all([
      h3.harness.callRpc("setProjectApprovalMode", { projectId: "proj_alpha", mode: "auto" }),
      h3.harness.callRpc("setProjectApprovalMode", { projectId: "proj_beta", mode: "auto" }),
    ]);
    const evts = s3.listEvents("setting.changed").map((e) => JSON.parse(e.payload));
    assert.equal(evts.length, 4);
    assert.ok(evts.every((e) => e.setting === "projectConfigs" && e.source === "menu"));
    assert.equal(h3.harness.pendingInteractions.length, 0);
  }

  // 6. UI source verification (`app.tsx`): values?.projectConfigs dependency & setMode(res?.mode ?? null)
  const appSource = readFileSync(
    new URL("../app.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /values\?\.projectConfigs/);
  assert.match(appSource, /setMode\(res\?\.mode \?\? null\)/);
  } finally {
    if (prevThreadEnv !== undefined) process.env.BB_THREAD_ID = prevThreadEnv;
    else delete process.env.BB_THREAD_ID;
  }
});

// ── W3: defaultRole (§41.9 п.3) ────────────────────────────────────────────

test("PLUG-533 (W3) defaultRole per-project in decideRole and pendingRole, none, invalid layer fallback, and invalid global needs-configuration", async () => {
  const { host, store, needsConfigMessages } = await createWave2Host({
    settings: {
      defaultRole: "executor",
      userThreadPlugins: "handoff",
      projectConfigs: JSON.stringify({
        proj_alpha: { defaultRole: "orchestrator" },
        proj_none: { defaultRole: "none" },
        proj_broken: { defaultRole: "orchestrator", badKey: 1 },
      }),
    },
  });

  // pendingRole without remembered pick
  const alphaPending = (await host.harness.callRpc("pendingRole", {
    projectId: "proj_alpha",
  })) as { role: string | null };
  assert.equal(alphaPending.role, "orchestrator");

  const betaPending = (await host.harness.callRpc("pendingRole", {
    projectId: "proj_beta",
  })) as { role: string | null };
  assert.equal(betaPending.role, "executor");

  const nonePending = (await host.harness.callRpc("pendingRole", {
    projectId: "proj_none",
  })) as { role: string | null };
  assert.equal(nonePending.role, "none");

  const brokenPending = (await host.harness.callRpc("pendingRole", {
    projectId: "proj_broken",
  })) as { role: string | null };
  assert.equal(brokenPending.role, "executor");

  const nullPending = (await host.harness.callRpc("pendingRole", {
    projectId: null,
  })) as { role: string | null };
  assert.equal(nullPending.role, "executor");

  // With remembered pick "auditor" -> returns "auditor"
  await host.harness.callRpc("setPendingRole", {
    projectId: "proj_alpha",
    role: "auditor",
  });
  const rememberedPending = (await host.harness.callRpc("pendingRole", {
    projectId: "proj_alpha",
  })) as { role: string | null };
  assert.equal(rememberedPending.role, "auditor");

  // Unit check of pendingRoleRpc & decideRole passing projectId
  const seenRolePids: Array<string | null | undefined> = [];
  const rpc = pendingRoleRpc(store, (pid) => {
    seenRolePids.push(pid);
    return pid === "proj_alpha" ? "orchestrator" : "executor";
  });
  assert.equal(rpc.pendingRole({ projectId: "proj_beta" }).role, "executor");
  assert.deepEqual(seenRolePids, ["proj_beta"]);

  const decidedAlpha = decideRole(
    {
      threadId: "thr_u1",
      status: "pending",
      originPluginId: "handoff",
      title: "User chat",
      sourceThreadId: null,
      parentThreadId: null,
      attempt: "start-turn",
      origin: null,
      projectId: "proj_alpha",
    },
    {
      threadRole: () => undefined,
      pendingRole: () => undefined,
      activeDelegationByTaskKey: () => undefined,
      userThreadPlugins: () => ["handoff"],
      defaultRole: (pid) => (pid === "proj_alpha" ? "orchestrator" : "executor"),
    },
  );
  assert.equal(decidedAlpha, "orchestrator");

  const decidedBeta = decideRole(
    {
      threadId: "thr_u2",
      status: "pending",
      originPluginId: "handoff",
      title: "User chat",
      sourceThreadId: null,
      parentThreadId: null,
      attempt: "start-turn",
      origin: null,
      projectId: "proj_beta",
    },
    {
      threadRole: () => undefined,
      pendingRole: () => undefined,
      activeDelegationByTaskKey: () => undefined,
      userThreadPlugins: () => ["handoff"],
      defaultRole: (pid) => (pid === "proj_alpha" ? "orchestrator" : "executor"),
    },
  );
  assert.equal(decidedBeta, "executor");
  assert.equal(needsConfigMessages.length, 0);

  // Invalid global defaultRole -> policyOk false in configure (only setup skill)
  const { host: hBad } = await createWave2Host({
    settings: {
      defaultRole: "not-a-role",
      projectConfigs: JSON.stringify({ proj_alpha: { defaultRole: "orchestrator" } }),
    },
  });
  const cfg = await hBad.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_example1", parentThreadId: null, title: "Root" },
      project: { id: "proj_alpha" },
    }),
  );
  assert.deepEqual(cfg?.tools, []);
  assert.deepEqual(cfg?.skills, ["orchestrator-setup-ru"]);
});

// ── W4: roleTexts, handoffPath, gitInstructions & 2500 budget (§41.9 пп. 4–5) ─

test("PLUG-533 (W4) roleTexts merge + explicit '' cancel, handoffPath, {review}, role.auto, gitInstructions, and 2500 budget isolation", async () => {
  // Global policy without `review`, with auditor level `audit-g`
  const customGlobalPolicy = JSON.stringify({
    version: 1,
    levels: {
      complex: { chain: ["complex"], autoFallback: true },
      simple: { chain: ["simple"], autoFallback: true },
      "audit-g": { role: "auditor", chain: ["audit-r"], autoFallback: true },
      "release-audit": { role: "auditor", chain: ["audit-r"], autoFallback: true },
    },
    routes: {
      complex: { preset: "complex", provider: "claude-code" },
      simple: { preset: "simple", provider: "acp-opencode" },
      "audit-r": { preset: "review", provider: "claude-code" },
    },
  });

  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        levels: {
          review: { role: "auditor", chain: ["audit-r"], autoFallback: true },
        },
      },
      approvalMode: "auto",
      roleTexts: { executor: "E-ALPHA", auditor: "" },
      handoffPath: "$BB_THREAD_STORAGE/ALPHA.md",
      gitInstructions: "GIT-ALPHA",
    },
  });

  // 1. Verify parseProjectConfigs preserves explicit "" in layer.roleTexts
  const parsed = parseProjectConfigs(
    pc,
    parsePolicy(customGlobalPolicy, undefined, undefined, T_RU),
    {
      globalRawText: customGlobalPolicy,
      t: T_RU,
      globalRoleTexts: { executor: "E-GLOBAL", auditor: "A-GLOBAL" },
      approvalMode: "manual",
    },
  );
  assert.equal(parsed.projects.get("proj_alpha")?.layer?.roleTexts?.auditor, "");
  const alphaBeh = resolveProjectBehavior(parsed, "proj_alpha", {
    approvalMode: "manual",
    defaultRole: "executor",
    roleTexts: { executor: "E-GLOBAL", auditor: "A-GLOBAL" },
    gitInstructions: "GIT-GLOBAL",
    handoffPath: "$BB_THREAD_STORAGE/HANDOFF.md",
    mergeAutofix: false,
    helpers: { maxActive: 3 },
  });
  assert.equal(alphaBeh.roleTexts.executor, "E-ALPHA");
  assert.equal("auditor" in alphaBeh.roleTexts, false);

  // 2. bb.agents.configure for proj_alpha & proj_beta
  const { host, store } = await createWave2Host({
    settings: {
      policy: customGlobalPolicy,
      approvalMode: "manual",
      roleTexts: JSON.stringify({ executor: "E-GLOBAL", auditor: "A-GLOBAL" }),
      handoffPath: "$BB_THREAD_STORAGE/GLOBAL.md",
      gitInstructions: "GIT-GLOBAL",
      projectConfigs: pc,
    },
  });

  store.setThreadRole("thr_exec_alpha", "executor", "owner");
  store.setThreadRole("thr_aud_alpha", "auditor", "owner");
  store.setThreadRole("thr_orch_alpha", "orchestrator", "owner");
  store.setThreadRole("thr_exec_beta", "executor", "owner");
  store.setThreadRole("thr_orch_beta", "orchestrator", "owner");

  const execAlpha = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_exec_alpha", parentThreadId: null, title: "E" },
      project: { id: "proj_alpha" },
    }),
  );
  assert.match(execAlpha?.instructions ?? "", /E-ALPHA/);
  assert.match(execAlpha?.instructions ?? "", /ALPHA\.md/);
  assert.doesNotMatch(execAlpha?.instructions ?? "", /E-GLOBAL/);

  const audAlpha = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_aud_alpha", parentThreadId: null, title: "A" },
      project: { id: "proj_alpha" },
    }),
  );
  assert.doesNotMatch(audAlpha?.instructions ?? "", /A-GLOBAL/);

  const execBeta = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_exec_beta", parentThreadId: null, title: "E2" },
      project: { id: "proj_beta" },
    }),
  );
  assert.match(execBeta?.instructions ?? "", /E-GLOBAL/);
  assert.match(execBeta?.instructions ?? "", /GLOBAL\.md/);

  const orchAlpha = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_orch_alpha", parentThreadId: null, title: "O" },
      project: { id: "proj_alpha" },
    }),
  );
  assert.match(orchAlpha?.instructions ?? "", /review/);
  assert.match(orchAlpha?.instructions ?? "", /approvalMode=auto/);

  const orchBeta = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_orch_beta", parentThreadId: null, title: "O2" },
      project: { id: "proj_beta" },
    }),
  );
  assert.match(orchBeta?.instructions ?? "", /audit-g/);
  assert.doesNotMatch(orchBeta?.instructions ?? "", /approvalMode=auto/);

  // 3. delegate uses project gitInstructions ("GIT-ALPHA" vs "GIT-GLOBAL")
  const capturedInstructions: Record<string, string> = {};
  {
    const dStore = makeStandaloneStore();
    const gLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
    const parsedForDel = parseProjectConfigs(
      JSON.stringify({
        proj_alpha: { gitInstructions: "GIT-ALPHA" },
      }),
      gLoad,
      { globalRawText: GLOBAL_POLICY, t: T_RU },
    );
    const runFor = async (pid: string, tk: string) => {
      await runDelegate(
        {
          taskKey: tk,
          level: "complex",
          projectId: pid,
          caller: {
            threadId: `thr_${pid}`,
            parentThreadId: null,
            title: "Coord",
            originPluginId: null,
            projectId: pid,
          },
        },
        {
          store: dStore,
          bbCli: makeFakeCli([], { [tk]: { projectId: pid } }),
          threads: {
            spawn: async (args: any) => {
              capturedInstructions[pid] = JSON.stringify(args);
              return { id: `thr_w_${pid}` };
            },
            send: async (args: any) => {
              const text = (args?.input ?? []).map((b: any) => b.text ?? "").join("");
              capturedInstructions[pid] = (capturedInstructions[pid] ?? "") + text;
              return {};
            },
            updatePluginMetadata: async () => ({}),
          } as any,
          loadPolicy: async () => gLoad,
          loadPolicyForProject: async (p) => resolveProjectPolicyFromParsed(parsedForDel, p),
          policyForProject: (p) => resolveProjectPolicyFromParsed(parsedForDel, p).policy,
          probes: {
            delegationByThreadId: () => undefined,
            hasFreshDispatching: () => false,
            roleByThreadId: () => "orchestrator",
          },
          primaryHostId: async () => "host_local",
          gitInstructions: (p) =>
            resolveProjectBehavior(parsedForDel, p, {
              approvalMode: null,
              defaultRole: "executor",
              roleTexts: {},
              gitInstructions: "GIT-GLOBAL",
              handoffPath: "$BB_THREAD_STORAGE/HANDOFF.md",
              mergeAutofix: false,
              helpers: { maxActive: 3 },
            }).gitInstructions,
          t: T_RU,
          workGraphMode: "off",
        },
      );
    };
    await runFor("proj_alpha", "ALPHA-41");
    await runFor("proj_beta", "BETA-41");
    assert.match(capturedInstructions.proj_alpha ?? "", /GIT-ALPHA/);
    assert.doesNotMatch(capturedInstructions.proj_alpha ?? "", /GIT-GLOBAL/);
    assert.match(capturedInstructions.proj_beta ?? "", /GIT-GLOBAL/);
  }

  // 4. Budget 2500: 2501 chars -> isolated error projectConfigs.proj_alpha.roleTexts.executor;
  //    exact 2500 -> ok; inherited global extra + long layer handoffPath -> error; gitInstructions excluded
  const baseExecLen = roleInstructions("executor", { t: T_RU }).length;
  // `roleInstructions` adds `\n` + extra, so extra length for total N is N - baseExecLen - 1
  const exact2500Extra = "a".repeat(ROLE_INSTRUCTIONS_MAX - baseExecLen - 1);
  assert.equal(
    roleInstructions("executor", { extra: exact2500Extra, t: T_RU }).length,
    ROLE_INSTRUCTIONS_MAX,
  );
  const over2501Extra = "a".repeat(ROLE_INSTRUCTIONS_MAX - baseExecLen);
  assert.equal(
    roleInstructions("executor", { extra: over2501Extra, t: T_RU }).length,
    ROLE_INSTRUCTIONS_MAX + 1,
  );

  // Exact 2500 + large gitInstructions (1400 chars <= GIT_INSTRUCTIONS_MAX) -> valid!
  const gLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
  const okAt2500 = parseProjectConfigs(
    JSON.stringify({
      proj_alpha: {
        roleTexts: { executor: exact2500Extra },
        gitInstructions: "g".repeat(1400),
      },
    }),
    gLoad,
    { globalRawText: GLOBAL_POLICY, t: T_RU },
  );
  assert.equal(okAt2500.layerErrors.length, 0);
  assert.ok(okAt2500.projects.get("proj_alpha")?.load.policy !== null);

  // Inherited global extra (fits globally) + long layer handoffPath -> exceeds 2500 -> isolated error
  const globalFittingExtra = "z".repeat(ROLE_INSTRUCTIONS_MAX - baseExecLen - 20);
  const longHandoff = "$BB_THREAD_STORAGE/" + "H".repeat(80) + ".md";
  const inheritedOver = parseProjectConfigs(
    JSON.stringify({
      proj_alpha: { handoffPath: longHandoff },
    }),
    gLoad,
    {
      globalRawText: GLOBAL_POLICY,
      t: T_RU,
      globalRoleTexts: { executor: globalFittingExtra },
    },
  );
  assert.ok(
    inheritedOver.layerErrors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.roleTexts.executor" &&
        e.message.includes("2500"),
    ),
    `expected inherited roleTexts budget error, got: ${JSON.stringify(inheritedOver.layerErrors)}`,
  );

  // CLI validate --project proj_alpha -> exit 1; delegate/helper proj_alpha -> project-policy-invalid;
  // proj_beta works; needs-configuration NOT triggered
  const { host: hBudget, needsConfigMessages } = await createWave2Host({
    settings: {
      projectConfigs: JSON.stringify({
        proj_alpha: { roleTexts: { executor: over2501Extra } },
      }),
    },
    cli: makeFakeCli([], {
      "ALPHA-99": { projectId: "proj_alpha" },
    }),
  });
  assert.equal(needsConfigMessages.length, 0);
  const valRes = await hBudget.harness.runCli([
    "project-config",
    "validate",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(valRes.exitCode, 1);
  const valBody = JSON.parse(valRes.stdout);
  assert.equal(valBody.error.code, "project-policy-invalid");
  assert.equal(valBody.errors[0].path, "projectConfigs.proj_alpha.roleTexts.executor");

  const valBeta = await hBudget.harness.runCli([
    "project-config",
    "validate",
    "--project",
    "proj_beta",
    "--json",
  ]);
  assert.equal(valBeta.exitCode, 0);
});

// ── W5: mergeAutofix & helpers (§41.9 п.6) ─────────────────────────────────

test("PLUG-533 (W5) mergeAutofix per-project (including nested repo & --no-autofix) and helpers normalization/limits/defaultLevel", async () => {
  // 1. mergeAutofix on conflict: proj_alpha (true) delegates fix, proj_beta (false) sends manual notice, --no-autofix disables
  const runConflictMerge = async (opts: {
    projectId: string;
    repoProjectId?: string;
    noAutofix?: boolean;
    hasProjectConfigs?: boolean;
    mergeAutofixByProject: Record<string, boolean>;
  }) => {
    const tmp = join(makeTempDir("orch-w5-mg-"), "repo");
    const baseSha = initGitRepo(tmp);
    execFileSync("git", ["checkout", "-q", "-b", "work"], { cwd: tmp });
    writeFileSync(join(tmp, "README.md"), "branch-change\n");
    execFileSync("git", ["commit", "-q", "-am", "work"], { cwd: tmp });
    const resultSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tmp,
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["checkout", "-q", "-b", "coord-branch", baseSha], { cwd: tmp });
    writeFileSync(join(tmp, "README.md"), "coord-change\n");
    execFileSync("git", ["commit", "-q", "-am", "coord"], { cwd: tmp });

    const store = makeStandaloneStore();
    const row = store.insert({
      taskKey: "MERGE-1",
      projectId: opts.projectId,
      coordinatorThreadId: "thr_example1",
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "acp-opencode",
    });
    store.setThreadInfo(row.id, "thr_exec");
    store.setStatus(row.id, "done");
    store.setRoundResult(row.id, {
      sha: resultSha,
      branch: "work",
      commits: 1,
      dirty: false,
      envId: null,
    });

    const delegatedFix: unknown[] = [];
    const notices: string[] = [];
    const cmd = createCmd();
    const res = await runMerge(
      {
        ref: String(row.id),
        into: "coord-branch",
        noAutofix: opts.noAutofix,
        callerThreadId: "thr_example1",
      },
      {
        store,
        bbCli: makeFakeCli(),
        git: async (repo: string, args: string[]) => {
          const r = await cmd.run("git", ["-C", repo, ...args]);
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
        },
        environment: async (tid: string) =>
          tid === "thr_example1" ? { path: tmp } : null,
        threads: {
          send: async (a: { input: unknown[] }) => {
            notices.push(JSON.stringify(a.input));
            return {};
          },
        },
        callerIsCoordinator: async () => true,
        delegate: async (d: unknown) => {
          delegatedFix.push(d);
          return { delegationId: 99, threadId: "thr_fix" };
        },
        hasProjectConfigs: () => opts.hasProjectConfigs ?? true,
        resolveRepoProject: async () => ({
          ok: true,
          projectId: opts.repoProjectId ?? opts.projectId,
          via: "path",
        }),
        mergeAutofix: (pid?: string | null) =>
          pid ? opts.mergeAutofixByProject[pid] ?? false : false,
        t: T_RU,
      },
    );
    return { res, delegatedFix, notices };
  };

  const mgAlpha = await runConflictMerge({
    projectId: "proj_alpha",
    mergeAutofixByProject: { proj_alpha: true },
  });
  assert.equal("mergeStatus" in mgAlpha.res && mgAlpha.res.mergeStatus, "fix-delegated");
  assert.equal(mgAlpha.delegatedFix.length, 1);

  const mgBeta = await runConflictMerge({
    projectId: "proj_beta",
    mergeAutofixByProject: { proj_alpha: true },
  });
  assert.equal("mergeStatus" in mgBeta.res && mgBeta.res.mergeStatus, "conflict");
  assert.equal(mgBeta.delegatedFix.length, 0);
  assert.equal(mgBeta.notices.length, 1);

  const mgNoAutofix = await runConflictMerge({
    projectId: "proj_alpha",
    noAutofix: true,
    mergeAutofixByProject: { proj_alpha: true },
  });
  assert.equal("mergeStatus" in mgNoAutofix.res && mgNoAutofix.res.mergeStatus, "conflict");
  assert.equal(mgNoAutofix.delegatedFix.length, 0);

  // Nested repo: delegation is proj_beta, repo belongs to proj_alpha -> uses proj_alpha's mergeAutofix=true
  const mgNested = await runConflictMerge({
    projectId: "proj_beta",
    repoProjectId: "proj_alpha",
    mergeAutofixByProject: { proj_alpha: true, proj_beta: false },
  });
  assert.equal("mergeStatus" in mgNested.res && mgNested.res.mergeStatus, "fix-delegated");
  assert.equal(mgNested.delegatedFix.length, 1);

  // 2. helpers normalization & runtime checks
  const gLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
  const parsedHelpers = parseProjectConfigs(
    JSON.stringify({
      proj_alpha: { helpers: { maxActive: 1 } },
      proj_cap2: { helpers: { maxPerCaller: 2, maxActive: 4 } },
      proj_zero: { helpers: { maxActive: 0 } },
      proj_simple: { helpers: { defaultLevel: "simple" } },
      proj_custom_lvl: {
        policy: { levels: { "helper-alpha": { chain: ["simple"], autoFallback: true } } },
        helpers: { defaultLevel: "helper-alpha" },
      },
      proj_bad_lvl: {
        helpers: { defaultLevel: "no-such-level" },
      },
    }),
    gLoad,
    { globalRawText: GLOBAL_POLICY, t: T_RU },
  );

  // proj_bad_lvl -> isolated error at projectConfigs.proj_bad_lvl.helpers.defaultLevel
  assert.ok(
    parsedHelpers.layerErrors.some(
      (e) => e.path === "projectConfigs.proj_bad_lvl.helpers.defaultLevel",
    ),
  );
  assert.equal(parsedHelpers.projects.get("proj_bad_lvl")?.load.policy, null);
  // proj_custom_lvl -> valid!
  assert.ok(parsedHelpers.projects.get("proj_custom_lvl")?.load.policy !== null);
  assert.equal(parsedHelpers.projects.get("proj_custom_lvl")?.load.errors.length, 0);

  const globals = {
    approvalMode: null,
    defaultRole: "executor" as const,
    roleTexts: {},
    gitInstructions: undefined,
    handoffPath: "$BB_THREAD_STORAGE/HANDOFF.md",
    mergeAutofix: false,
    helpers: { maxActive: 5, defaultLevel: "medium" },
  };
  assert.deepEqual(resolveProjectBehavior(parsedHelpers, "proj_alpha", globals).helpers, {
    maxActive: 1,
    defaultLevel: "medium",
  });
  assert.deepEqual(resolveProjectBehavior(parsedHelpers, "proj_beta", globals).helpers, {
    maxActive: 5,
    defaultLevel: "medium",
  });
  assert.deepEqual(resolveProjectBehavior(parsedHelpers, "proj_cap2", globals).helpers, {
    maxActive: 2,
    defaultLevel: "medium",
  });
  assert.deepEqual(resolveProjectBehavior(parsedHelpers, "proj_zero", globals).helpers, {
    maxActive: 0,
    defaultLevel: "medium",
  });
  assert.deepEqual(resolveProjectBehavior(parsedHelpers, "proj_simple", globals).helpers, {
    maxActive: 5,
    defaultLevel: "simple",
  });

  // runHelper enforcement: proj_alpha maxActive: 1 -> 2nd helper gets helper-limit, level is medium;
  // proj_zero maxActive: 0 -> 1st helper gets helper-limit; proj_bad_lvl -> project-policy-invalid;
  // global policy.limits.maxActive (4) stays shared ceiling (`limit`).
  const hStore = makeStandaloneStore();
  hStore.setThreadRole("thr_alpha", "orchestrator", "owner");
  hStore.setThreadRole("thr_zero", "orchestrator", "owner");
  hStore.setThreadRole("thr_bad", "orchestrator", "owner");
  hStore.setThreadRole("thr_beta", "orchestrator", "owner");
  const makeHelperDeps = (callerProjMap: Record<string, string>) => ({
    store: hStore,
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "active",
        projectId: callerProjMap[threadId] ?? "proj_beta",
        environmentId: "env_1",
      }),
      spawn: async () => ({ id: `thr_h_${Math.random().toString(36).slice(2, 8)}` }),
      send: async () => ({}),
      stop: async () => ({}),
      list: async () => [],
      updatePluginMetadata: async () => ({}),
      events: { list: async () => [] },
    },
    enqueue: async <T>(fn: () => Promise<T>) => fn(),
    loadPolicy: async () => gLoad,
    loadPolicyForProject: async (pid: string | null | undefined) =>
      resolveProjectPolicyFromParsed(parsedHelpers, pid),
    policyForProject: (pid: string | null | undefined) =>
      resolveProjectPolicyFromParsed(parsedHelpers, pid).policy,
    helpers: (pid?: string | null) =>
      resolveProjectBehavior(parsedHelpers, pid, globals).helpers,
    callerFacts: async (threadId: string) => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: callerProjMap[threadId] ?? "proj_beta",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (preset: string) => ({
      providerId:
        preset === "medium"
          ? "codex"
          : preset.startsWith("simple")
            ? "acp-opencode"
            : "claude-code",
      modelId: "m",
      permissionMode: "full-access",
      environmentKind: "reuse",
      instructions: preset,
    }),
    t: T_RU,
  });

  const hDeps = makeHelperDeps({
    thr_alpha: "proj_alpha",
    thr_zero: "proj_zero",
    thr_bad: "proj_bad_lvl",
    thr_beta: "proj_beta",
  });

  const h1 = await runHelper({ prompt: "task 1", threadId: "thr_alpha" }, hDeps);
  assert.equal(h1.level, "medium");
  await assert.rejects(
    () => runHelper({ prompt: "task 2", threadId: "thr_alpha" }, hDeps),
    (e: any) => e?.code === "helper-limit",
  );
  await assert.rejects(
    () => runHelper({ prompt: "task z", threadId: "thr_zero" }, hDeps),
    (e: any) => e?.code === "helper-limit",
  );
  await assert.rejects(
    () => runHelper({ prompt: "task bad", threadId: "thr_bad" }, hDeps),
    (e: any) => e?.code === "project-policy-invalid",
  );
  // Fill global policy.limits.maxActive = 4 via proj_beta (1 already active from proj_alpha -> 3 more succeed, 4th fails with `limit`)
  await runHelper({ prompt: "b1", threadId: "thr_beta" }, hDeps);
  await runHelper({ prompt: "b2", threadId: "thr_beta" }, hDeps);
  await runHelper({ prompt: "b3", threadId: "thr_beta" }, hDeps);
  await assert.rejects(
    () => runHelper({ prompt: "b4", threadId: "thr_beta" }, hDeps),
    (e: any) => e?.code === "limit",
  );
});

// ── W7: shadowObserveStoreEvent & inactiveFields (§41.9 пп. 11–12) ─────────

test("PLUG-533 (W7) shadowObserveStoreEvent uses policyForProject(task.project_id) and project-config show reports empty inactiveFields", async () => {
  // 1. Unit test of shadowObserveStoreEvent with project-specific architect level `design-alpha`
  const store = makeStandaloneStore();
  const gLoad = parsePolicy(GLOBAL_POLICY, undefined, undefined, T_RU);
  const parsed = parseProjectConfigs(
    JSON.stringify({
      proj_alpha: {
        workGraph: "shadow",
        policy: {
          levels: {
            "design-alpha": {
              role: "architect",
              chain: ["complex"],
              autoFallback: true,
            },
          },
        },
      },
    }),
    gLoad,
    { globalRawText: GLOBAL_POLICY, t: T_RU },
  );

  store.insertTask({
    taskKey: "SHADOW-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  });
  const del = store.insert({
    taskKey: "SHADOW-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "design-alpha",
    route: "complex",
    preset: "complex",
    provider: "claude-code",
  });

  shadowObserveStoreEvent(
    store,
    "review.verdict",
    {
      task: "SHADOW-1",
      delegationId: del.id,
      level: "design-alpha",
      verdict: "OK",
      blockers: 0,
    },
    {
      getMode: (pid) => (pid === "proj_alpha" ? "shadow" : "off"),
      policy: (pid) => resolveProjectPolicyFromParsed(parsed, pid).policy,
    },
  );
  const updatedTask = store.getTask("SHADOW-1");
  const mirror = JSON.parse(updatedTask!.payload!).mirror;
  assert.equal(mirror.last_verdict.design_check, "OK");
  assert.equal(mirror.last_verdict.review, undefined);

  // 2. End-to-end via server `store.eventObserver` + `project-config show --project proj_alpha --json`
  const { host, store: serverStore } = await createWave2Host({
    settings: {
      workGraph: "off",
      projectConfigs: JSON.stringify({
        proj_alpha: {
          workGraph: "shadow",
          approvalMode: "manual",
          policy: {
            levels: {
              "design-alpha": {
                role: "architect",
                chain: ["complex"],
                autoFallback: true,
              },
            },
          },
        },
      }),
    },
  });

  serverStore.insertTask({
    taskKey: "SHADOW-2",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
  });
  const sDel = serverStore.insert({
    taskKey: "SHADOW-2",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "design-alpha",
    route: "complex",
    preset: "complex",
    provider: "claude-code",
  });
  // Emit review.verdict through the real store (triggers server's `store.eventObserver`!)
  serverStore.recordTaskEvent("review.verdict", {
    task: "SHADOW-2",
    delegationId: sDel.id,
    level: "design-alpha",
    verdict: "OK",
    blockers: 0,
  });
  const sTask = serverStore.getTask("SHADOW-2");
  const sMirror = JSON.parse(sTask!.payload!).mirror;
  assert.equal(sMirror.last_verdict.design_check, "OK");

  const showRes = await host.harness.runCli([
    "project-config",
    "show",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(showRes.exitCode, 0);
  const showBody = JSON.parse(showRes.stdout);
  assert.deepEqual(showBody.inactiveFields, []);
  assert.equal("inactiveFieldsNote" in showBody, false);
});

// ── PLUG-667: coordinatorPreset in project layer (T2.2, T2.3, T2.7, T2.8, T3.6) ──

test("PLUG-667 (T2.2, T2.3, T2.7, T2.8, T3.6) project layer coordinatorPreset override, validation, alias guard and public provider isolation", () => {
  const knownPresets = new Set([
    "complex",
    "medium",
    "simple",
    "simple-alt",
    "review",
    "audit",
    "coord-global",
    "coord-canon",
    "coord-proj-b",
    "coord-layer-canon",
    "coord-public",
  ]);
  const presetDetails = new Map([
    ["complex", { environmentKind: "new-worktree", baseBranch: null, providerId: "claude-code" }],
    ["medium", { environmentKind: "new-worktree", baseBranch: null, providerId: "codex" }],
    ["simple", { environmentKind: "new-worktree", baseBranch: null, providerId: "acp-opencode" }],
    ["simple-alt", { environmentKind: "new-worktree", baseBranch: null, providerId: "acp-opencode" }],
    ["review", { environmentKind: "new-worktree", baseBranch: null, providerId: "claude-code" }],
    ["audit", { environmentKind: "new-worktree", baseBranch: null, providerId: "claude-code" }],
    ["coord-global", { environmentKind: "project-default", baseBranch: null, providerId: "codex" }],
    ["coord-canon", { environmentKind: "project-default", baseBranch: null, providerId: "codex" }],
    ["coord-proj-b", { environmentKind: "project-default", baseBranch: null, providerId: "claude-code" }],
    ["coord-layer-canon", { environmentKind: "project-default", baseBranch: null, providerId: "codex" }],
    ["coord-public", { environmentKind: "project-default", baseBranch: null, providerId: "acp-opencode" }],
  ]);

  // T2.2 + T2.3: project override & alias resolution (global alias + layer alias)
  const gWithCoordRaw = JSON.stringify({
    ...GLOBAL_POLICY_OBJ,
    coordinatorPreset: "coord-global",
    presetAliases: { "old-shared": "coord-canon" },
  });
  const gWithCoordLoad = parsePolicy(gWithCoordRaw, knownPresets, presetDetails, T_RU);
  assert.deepEqual(gWithCoordLoad.errors, []);

  const pOverride = parseProjectConfigs(
    JSON.stringify({
      proj_beta: { policy: { coordinatorPreset: "  coord-proj-b  " } },
      proj_gamma: { policy: { coordinatorPreset: "old-shared" } },
      proj_delta: {
        policy: {
          coordinatorPreset: "old-layer-coord",
          presetAliases: { "old-layer-coord": "coord-layer-canon" },
        },
      },
    }),
    gWithCoordLoad,
    {
      globalRawText: gWithCoordRaw,
      knownPresets,
      presetDetails,
      t: T_RU,
    },
  );
  assert.deepEqual(pOverride.layerErrors, []);
  const polAlpha = resolveProjectPolicyFromParsed(pOverride, "proj_alpha").policy!;
  const polBeta = resolveProjectPolicyFromParsed(pOverride, "proj_beta").policy!;
  const polGamma = resolveProjectPolicyFromParsed(pOverride, "proj_gamma").policy!;
  const polDelta = resolveProjectPolicyFromParsed(pOverride, "proj_delta").policy!;
  assert.equal(polAlpha.coordinatorPreset, "coord-global");
  assert.equal(polBeta.coordinatorPreset, "coord-proj-b");
  assert.equal(canonicalPresetName(polGamma.coordinatorPreset, polGamma), "coord-canon");
  assert.equal(canonicalPresetName(polDelta.coordinatorPreset, polDelta), "coord-layer-canon");

  // T2.7: layer coordinatorPreset invalid values ("", "  ", number -> pol.nonEmptyString; null -> pol.projectNullNotAllowed)
  for (const bad of ["", "   ", 123]) {
    const res = parseProjectConfigs(
      JSON.stringify({ proj_alpha: { policy: { coordinatorPreset: bad } } }),
      gWithCoordLoad,
      { globalRawText: gWithCoordRaw, t: T_RU },
    );
    const loadA = resolveProjectPolicyFromParsed(res, "proj_alpha");
    assert.equal(loadA.policy, null);
    assert.ok(
      loadA.errors.some(
        (e) =>
          e.path === "projectConfigs.proj_alpha.policy.coordinatorPreset" &&
          e.message === RU["pol.nonEmptyString"],
      ),
      `bad=${JSON.stringify(bad)} errors=${JSON.stringify(loadA.errors)}`,
    );
  }
  const nullLayer = parseProjectConfigs(
    JSON.stringify({ proj_alpha: { policy: { coordinatorPreset: null } } }),
    gWithCoordLoad,
    { globalRawText: gWithCoordRaw, t: T_RU },
  );
  const nullLoadA = resolveProjectPolicyFromParsed(nullLayer, "proj_alpha");
  assert.equal(nullLoadA.policy, null);
  assert.ok(
    nullLoadA.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.coordinatorPreset" &&
        e.message === RU["pol.projectNullNotAllowed"],
    ),
    JSON.stringify(nullLoadA.errors),
  );

  // T2.8: layer presetAliases cannot hijack global coordinatorPreset OR its canonical name
  // (preset not used by any route; tested both WITH and WITHOUT layer's own coordinatorPreset)
  // Case A: global coordinatorPreset has no alias (raw === canonical, not in any route)
  const gRawNoAlias = JSON.stringify({
    ...GLOBAL_POLICY_OBJ,
    coordinatorPreset: "coord-global",
  });
  const gLoadNoAlias = parsePolicy(gRawNoAlias, knownPresets, presetDetails, T_RU);
  assert.deepEqual(gLoadNoAlias.errors, []);

  // Case B: global coordinatorPreset points through global presetAliases to canonical (neither in any route)
  const gRawAliased = JSON.stringify({
    ...GLOBAL_POLICY_OBJ,
    coordinatorPreset: "coord-old",
    presetAliases: { "coord-old": "coord-canon" },
  });
  const gLoadAliased = parsePolicy(gRawAliased, knownPresets, presetDetails, T_RU);
  assert.deepEqual(gLoadAliased.errors, []);

  for (const [label, gRaw, gLoad, forbiddenKey, expectedGlobalCoord] of [
    ["raw global coordinatorPreset (no alias)", gRawNoAlias, gLoadNoAlias, "coord-global", "coord-global"],
    ["raw global coordinatorPreset (aliased)", gRawAliased, gLoadAliased, "coord-old", "coord-old"],
    ["canonical of global coordinatorPreset", gRawAliased, gLoadAliased, "coord-canon", "coord-old"],
  ] as const) {
    for (const withOwnCoord of [false, true]) {
      const layerPolicy: Record<string, unknown> = {
        presetAliases: { [forbiddenKey]: "coord-proj-b" },
        ...(withOwnCoord ? { coordinatorPreset: "coord-proj-b" } : {}),
      };
      const parsed = parseProjectConfigs(
        JSON.stringify({
          proj_alpha: { policy: layerPolicy },
          proj_beta: { approvalMode: "auto" },
        }),
        gLoad,
        { globalRawText: gRaw, knownPresets, presetDetails, t: T_RU },
      );
      const loadA = resolveProjectPolicyFromParsed(parsed, "proj_alpha");
      assert.equal(loadA.policy, null, `${label} withOwn=${withOwnCoord}`);
      assert.ok(
        loadA.errors.some(
          (e) =>
            e.path === `projectConfigs.proj_alpha.policy.presetAliases.${forbiddenKey}` &&
            e.message === RU["pol.projectQuotaShared"],
        ),
        `${label} withOwn=${withOwnCoord} errors=${JSON.stringify(loadA.errors)}`,
      );
      // Only proj_alpha is invalid; proj_beta keeps global coordinatorPreset
      const loadB = resolveProjectPolicyFromParsed(parsed, "proj_beta");
      assert.notEqual(loadB.policy, null, `${label} proj_beta valid`);
      assert.equal(loadB.policy!.coordinatorPreset, expectedGlobalCoord);
    }
  }

  // T3.6: public provider in coordinatorPreset ONLY in one project's layer -> only that project invalid with pol.coordPresetPublic
  const pubLayerParsed = parseProjectConfigs(
    JSON.stringify({
      proj_alpha: { policy: { coordinatorPreset: "coord-public" } },
      proj_beta: { policy: { coordinatorPreset: "coord-proj-b" } },
    }),
    gWithCoordLoad,
    {
      globalRawText: gWithCoordRaw,
      knownPresets,
      presetDetails,
      t: T_RU,
    },
  );
  const pubLoadA = resolveProjectPolicyFromParsed(pubLayerParsed, "proj_alpha");
  const pubLoadB = resolveProjectPolicyFromParsed(pubLayerParsed, "proj_beta");
  assert.equal(pubLoadA.policy, null);
  assert.ok(
    pubLoadA.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.coordinatorPreset" &&
        e.message.includes("acp-opencode") &&
        e.message.includes("coord-public"),
    ),
    JSON.stringify(pubLoadA.errors),
  );
  assert.notEqual(pubLoadB.policy, null);
  assert.equal(pubLoadB.policy!.coordinatorPreset, "coord-proj-b");
  assert.notEqual(pubLayerParsed.globalLoad.policy, null);
});

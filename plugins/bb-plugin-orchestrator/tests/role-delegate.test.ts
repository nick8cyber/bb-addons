/**
 * PLUG-540 (CR6/CR7) — role-pack delegation planning, caller powers,
 * coordinator tool advertising, immutable pins and release-review accounting.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  compileRolePackFiles,
  deactivateRolePack,
  installRolePackRevision,
  normalizeRolePackArg,
} from "../src/role-packs.js";
import {
  assertCallerMayDelegate,
  resolveDelegateRolePack,
  runDelegate,
  type DelegateDeps,
} from "../src/delegate.js";
import { buildDelegateToolSelection } from "../src/agent-config.js";
import { isReleaseReviewRow } from "../src/release.js";
import { parsePolicy } from "../src/policy.js";
import { OrchestratorError } from "../src/errors.js";
import { createT } from "../src/i18n/index.js";
import { createCmd } from "../src/cmd.js";
import type { BbCliResult } from "../src/bb-cli.js";
import { makeTempDir } from "./helpers/temp.js";

const enc = new TextEncoder();
const T_EN = createT("en");

function makeStore() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function installPack(
  store: DelegationStore,
  id: string,
  over: Record<string, unknown> = {},
  scope = "*",
) {
  const fm = {
    id,
    name: `Pack ${id}`,
    description: `Description ${id}`,
    extends: "auditor",
    git: "none",
    defaultLevel: "review",
    tools: [],
    ...over,
  };
  const files = new Map<string, Uint8Array>([
    ["ROLE.md", enc.encode(`---\n${JSON.stringify(fm)}\n---\nDo the ${id} review carefully.\n`)],
  ]);
  const compiled = compileRolePackFiles(files, { scope });
  assert.ok(compiled.ok, JSON.stringify(!compiled.ok && compiled.issues));
  return installRolePackRevision(store, compiled.compiled, { scope, sourceKind: "test" });
}

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: [],
  levels: {
    spec: { chain: ["r"] },
    high: { chain: ["r"] },
    review: { role: "auditor", chain: ["r"], rolePack: "inactive-auditor" },
    "review-medium": { role: "auditor", chain: ["r"], rolePack: "active-auditor" },
    architect: { role: "architect", chain: ["r"] },
    research: { role: "researcher", chain: ["r"] },
    "release-audit": { chain: ["r"], autoFallback: true },
  },
  routes: { r: { preset: "p", provider: "acp-devin" } },
});
const POLICY = parsePolicy(POLICY_TEXT, new Set(["p"])).policy!;

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "no-error";
  } catch (e) {
    return e instanceof OrchestratorError ? e.code : String(e);
  }
}

test("PLUG-540 (CR6 1,2) role-pack id normalization and refusal ordering", () => {
  assert.equal(normalizeRolePackArg("pack:qa-tester"), "qa-tester");
  assert.equal(normalizeRolePackArg("qa-tester"), "qa-tester");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:executor")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:QA")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:..")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:.hidden")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:bad id")), "role-pack-not-found");
});

test("PLUG-540 (CR6 3–5) explicit role chooses its level before review remapping and enforces invariants", () => {
  const { store } = makeStore();
  const installed = installPack(store, "active-auditor");
  const resolve = (level: string | undefined) =>
    resolveDelegateRolePack({
      store,
      policy: POLICY,
      projectId: "*",
      role: "pack:active-auditor",
      level,
      reviewMap: (level) => ({ level: level === "review" ? "review-medium" : level }),
    });
  const noLevel = resolve(undefined);
  assert.equal(noLevel.pack!.revId, installed.revId);
  assert.equal(noLevel.packSource, "flag");
  assert.equal(noLevel.level, "review-medium");
    assert.equal(resolve("review").level, "review-medium");
  assert.equal(resolve("review-medium").level, "review-medium");

  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "missing", reviewMap: (level) => ({ level })
  })), "unknown-level");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "high", reviewMap: (level) => ({ level })
  })), "role-level-mismatch");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "release-audit", reviewMap: (level) => ({ level })
  })), "role-level-mismatch");

  installPack(store, "coord-pack", { extends: "orchestrator", defaultLevel: "high" });
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:coord-pack", level: "high", reviewMap: (level) => ({ level })
  })), "role-cannot-be-delegated");

  installPack(store, "exec-no-level", { extends: "executor", defaultLevel: "missing", git: "worktree" });
  const highOnly = parsePolicy(JSON.stringify({
    version: 1,
    levels: { review: { role: "auditor", chain: ["r"] }, "release-audit": { chain: ["r"], autoFallback: true } },
    routes: { r: { preset: "p", provider: "acp-devin" } },
  }), new Set(["p"])).policy!;
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: highOnly, projectId: "*", role: "pack:exec-no-level", reviewMap: (level) => ({ level })
  })), "role-no-matching-level");
});

test("PLUG-540 (CR6 6) inactive policy pack loses to the remapped active pack; unremapped inactive pack refuses", () => {
  const { store } = makeStore();
  const inactive = installPack(store, "inactive-auditor");
  const active = installPack(store, "active-auditor");
  deactivateRolePack(store, "*", "inactive-auditor", {
    force: true,
    isThreadLive: () => false,
    defaultRoles: {},
    policyRolePacks: { global: {}, projects: {} },
  });
  assert.equal(inactive.revId > 0, true);
  const mapped = resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", level: "review",
    reviewMap: (level) => ({ level: level === "review" ? "review-medium" : level })
  });
  assert.equal(mapped.level, "review-medium");
  assert.equal(mapped.pack!.revId, active.revId);
  assert.equal(mapped.packSource, "policy");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", level: "review", reviewMap: (level) => ({ level })
  })), "role-pack-not-found");
});

test("PLUG-540 (CR6 8/11) pure caller-power check computes stale roles without writing thread_roles", () => {
  const { store, db } = makeStore();
  store.setThreadRole("thr_child", "orchestrator", "owner");
  let writes = 0;
  const probes = {
    delegationByThreadId: () => undefined,
    hasFreshDispatching: () => false,
    roleByThreadId: (id: string) => store.threadRole(id)?.role,
    writeRole: () => { writes++; },
    helperByThreadId: () => undefined,
    handoffInherited: () => false,
    threadRolePack: () => undefined,
    rolePackRevision: () => undefined,
  };
  assert.equal(codeOf(() => assertCallerMayDelegate({
    threadId: "thr_child",
    parentThreadId: "thr_parent",
    title: null,
    originPluginId: null,
    projectId: "proj_a",
  }, probes, T_EN)), "no-role");
  assert.equal(writes, 0);
  assert.equal(store.threadRole("thr_child")?.role, "orchestrator");
  const rows = db.prepare("SELECT COUNT(*) AS n FROM thread_roles").get() as { n: number };
  assert.equal(rows.n, 1);
});

test("PLUG-540 (CR6 9) coordinator delegate tool advertises packs in role enum without routing-rule cost", () => {
  const base = { type: "object", properties: { taskKey: { type: "string" }, level: { type: "string" } } };
  const advert = buildDelegateToolSelection({
    baseParameters: base,
    packs: [
      { packId: "qa-tester", name: "QA", extends: "executor", level: "high" },
      { packId: "security-auditor", name: "Security", extends: "auditor", level: "review" },
    ],
    moreCount: 2,
    t: T_EN,
  });
  assert.ok(advert);
  assert.equal(advert.name, "orchestrator_delegate");
  assert.equal(Object.hasOwn(advert, "description"), false);
  const roleSchema = (advert.parameters as { properties: Record<string, { enum?: string[]; description?: string }> }).properties.role;
  assert.deepEqual(roleSchema.enum, ["pack:qa-tester", "pack:security-auditor"]);
  assert.match(roleSchema.description ?? "", /qa-tester/);
  assert.match(roleSchema.description ?? "", /more/i);
  const fallback = buildDelegateToolSelection({
    baseParameters: { type: "object", properties: { filler: { type: "string", description: "x".repeat(140_000) } } },
    packs: [{ packId: "qa-tester", name: "QA", extends: "executor", level: "high" }],
    t: T_EN,
  });
  assert.equal(fallback, undefined);
});

test("PLUG-540 (CR6 10) reissue copies all immutable role-pack pin columns", () => {
  const { store, db } = makeStore();
  const inserted = store.insert({
    taskKey: "PLUG-X", coordinatorThreadId: "thr_c", projectId: "proj_a",
    level: "review", route: "r", preset: "p", provider: "acp-devin",
    rolePack: {
      packId: "active-auditor", rev: 17,
      baseSha: "a".repeat(40), targetUrl: "https://example.invalid/repo.git", targetBranch: "main",
    },
  });
  db.prepare("UPDATE delegations SET status = ? WHERE id = ?").run("quota", inserted.id);
  const copy = store.reissue(inserted.id, { route: "r", preset: "p", provider: "acp-devin" });
  assert.ok(copy);
  assert.equal(copy.role_pack, "active-auditor");
  assert.equal(copy.role_pack_rev, 17);
  assert.equal(copy.role_pack_base_sha, "a".repeat(40));
  assert.equal(copy.role_pack_target_url, "https://example.invalid/repo.git");
  assert.equal(copy.role_pack_target_branch, "main");
});

test("PLUG-540 (CR7) release review selection counts pinned auditors and unconditionally excludes release-audit rows", () => {
  const { store } = makeStore();
  const pack = installPack(store, "active-auditor");
  let rowSeq = 0;
  const mk = (level: string, packRev: number | null = null) => store.insert({
    taskKey: `PLUG-R${++rowSeq}`, coordinatorThreadId: "thr_c", projectId: "proj_a",
    level, route: "r", preset: "p", provider: "acp-devin",
    rolePack: packRev == null ? null : {
      packId: "active-auditor", rev: packRev, baseSha: "b".repeat(40), targetUrl: null, targetBranch: null,
    },
  });
  const plainReview = mk("review");
  const pinnedReview = mk("review-medium", pack.revId);
  const releaseAudit = mk("release-audit", pack.revId);
  const resolver = (rev: number) => store.rolePackRevision(rev);
  assert.equal(isReleaseReviewRow(plainReview, POLICY, resolver), true);
  assert.equal(isReleaseReviewRow(pinnedReview, POLICY, resolver), true);
  assert.equal(isReleaseReviewRow(releaseAudit, POLICY, resolver), false);
  assert.equal(isReleaseReviewRow(pinnedReview, POLICY, () => undefined), false);
});


test("PLUG-540 (CR6 7) first-round pin uses the preset base branch before project/policy defaults", async () => {
  const base = makeTempDir("role-pin-preset-");
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  const git = (repo: string, args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.invalid"]);
  git(seed, ["config", "user.name", "Test"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-qm", "base"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "-u", "origin", "main"]);
  git(seed, ["checkout", "-qb", "dev"]);
  writeFileSync(join(seed, "dev.txt"), "dev\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-qm", "dev"]);
  git(seed, ["push", "-q", "-u", "origin", "dev"]);
  const devSha = git(seed, ["rev-parse", "dev"]);
  const mainSha = git(seed, ["rev-parse", "main"]);
  assert.notEqual(devSha, mainSha);
  execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const repo = join(base, "work");
  execFileSync("git", ["clone", "-q", origin, repo]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "user.name", "Test"]);

  const { store } = makeStore();
  installPack(store, "pin-auditor");
  const pinPolicyText = JSON.stringify({
    version: 1,
    levels: {
      review: { role: "auditor", chain: ["r"] },
      "release-audit": { chain: ["r"], autoFallback: true },
    },
    routes: { r: { preset: "p", provider: "acp-devin" } },
    presets: { p: { baseBranch: "dev" } },
  });
  const pinPolicy = parsePolicy(pinPolicyText, new Set(["p"])).policy!;
  const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const boundThreadJson = JSON.stringify({
    thread: { parentThreadId: "thr_coord", parentNotifications: "auto", visibility: "hidden" },
  });
  const bbCli: DelegateDeps["bbCli"] = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok(JSON.stringify({
          task: {
            id: "task-pin",
            key: "PLUG-PIN",
            title: "pin the role round",
            description: "body",
            status: "todo",
          },
          project: { name: "main", linkedBbProjectId: "proj_bb" },
          subtasks: [], attachments: [], comments: [],
        }));
      }
      if (key === "project show proj_bb --json") {
        return ok(JSON.stringify({ project: { id: "proj_bb", gitRemoteUrl: origin } }));
      }
      if (key.startsWith("tasks preset show")) {
        return ok(JSON.stringify({
          preset: {
            providerId: "acp-devin",
            modelId: "swe-2-1-medium",
            reasoningLevel: "max",
            serviceTier: null,
            permissionMode: "full",
            environmentKind: "project-default",
            baseBranch: "dev",
            machineId: null,
            instructions: "",
          },
        }));
      }
      if (key.startsWith("thread show")) return ok(boundThreadJson);
      if (key.startsWith("thread options") && key.includes("--json")) {
        return ok(JSON.stringify({
          options: [{ id: "mode", type: "select", value: "acceptEdits", values: [{ id: "acceptEdits" }, { id: "bypass" }] }],
        }));
      }
      return ok();
    },
  };
  const deps: DelegateDeps = {
    store,
    bbCli,
    threads: {
      spawn: async () => ({ id: "thr_exec" }),
      list: async () => [],
      getPluginMetadata: async () => null,
      update: async () => ({}),
      stop: async () => ({}),
      updatePluginMetadata: async () => ({}),
    },
    loadPolicy: async () => ({ policy: pinPolicy, errors: [], warnings: [], unavailableRoutes: [] }),
    loadPolicyForProject: async (projectId) => ({
      policy: pinPolicy,
      errors: [],
      warnings: [],
      unavailableRoutes: [],
      projectId: projectId ?? null,
      source: "global",
    }),
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: (scope, projectId) => store.hasFreshDispatching(scope, projectId),
      roleByThreadId: (id) => store.threadRole(id)?.role,
    },
    primaryHostId: async () => "host_1",
    cmd: createCmd(),
    repoRoot: repo,
    localHostId: () => "host_1",
    project: { baseBranch: "main" } as unknown as DelegateDeps["project"],
  };
  const res = await runDelegate(
    {
      taskKey: "PLUG-PIN",
      role: "pack:pin-auditor",
      caller: {
        threadId: "thr_coord",
        parentThreadId: null,
        title: "coordinate work",
        originPluginId: null,
        projectId: "proj_main",
      },
    },
    deps,
  );
  assert.equal(res.ok, true);
  const row = store.get(res.delegationId)!;
  assert.equal(row.role_pack, "pin-auditor");
  assert.equal(row.role_pack_target_url, origin);
  assert.equal(row.role_pack_target_branch, "dev");
  assert.equal(row.role_pack_base_sha, devSha);
});

import { createFakePluginHost, makeThreadResponse, makeMessageDispatchHookContext, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { resolveDelegatePlan, type DelegateThreads } from "../src/delegate.js";
import { toErrorBody } from "../src/errors.js";
import { ROLE_PRESETS_DIR, validateRolePackDir } from "../src/role-packs.js";
import { settleTaskProject } from "../src/task-project.js";
import { runRunQueue, workgraphLevelForNode } from "../src/workgraph.js";

const projectA = "fixture-a";
const projectB = "fixture-b";
const coordinator = "coordinator";
const taskKey540 = "PLUG-101";
const taskUlid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const surfaces = ["cli", "tool"] as const;
type DelegateSurface = typeof surfaces[number];
type RoleRequest = { level?: string; role?: string; route?: string; preset?: string; from?: string };
type SpawnArgs = Parameters<DelegateThreads["spawn"]>[0];

const roleTestLevels = {
  spec: { chain: ["r"] },
  high: { chain: ["r"] },
  review: { chain: ["r"], role: "auditor" },
  "review-medium": { chain: ["r"], role: "auditor" },
  architect: { chain: ["r"], role: "architect" },
  research: { chain: ["r"], role: "researcher" },
  "release-audit": { chain: ["r"], autoFallback: true },
};

function roleTestPolicy(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    publicProjects: [projectA, projectB],
    limits: { maxActive: 12 },
    levels: roleTestLevels,
    routes: { r: { preset: "p", provider: "acp-opencode" } },
    ...over,
  });
}

function roleTestRepo() {
  const repo = makeTempDir("orch-role-delegate-");
  const remote = join(makeTempDir("orch-role-origin-"), "origin.git");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--bare", remote);
  git("init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  git("add", "README.md");
  git("commit", "-m", "Fixture baseline");
  git("branch", "starting-point");
  writeFileSync(join(repo, "README.md"), "# Fixture\n\nPublished update\n");
  git("add", "README.md");
  git("commit", "-m", "Published update");
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");
  return { repo, remote, git, sha: git("rev-parse", "HEAD") };
}

async function roleDelegateHost(options: {
  repo?: ReturnType<typeof roleTestRepo>;
  trackerProject?: string | null;
  policy?: string;
  workGraph?: string;
  modes?: Record<string, string>;
  language?: "en" | "ru";
  environmentKind?: "project-default" | "new-worktree";
} = {}) {
  const trackedProject = options.trackerProject === undefined ? projectB : options.trackerProject;
  const taskReads: string[] = [];
  const calls: string[][] = [];
  const spawnCalls: SpawnArgs[] = [];
  const projectReads: string[] = [];
  const threadFacts = new Map<string, { parentThreadId?: string; originPluginId?: string; environmentId?: string }>();
  const ok = (payload: unknown): BbCliResult => ({ exitCode: 0, stdout: JSON.stringify(payload), stderr: "" });
  const bbCli: DelegateDeps["bbCli"] = {
    async run(args) {
      calls.push(args);
      const [group, cmd, arg] = args;
      if (group === "tasks" && cmd === "show") {
        taskReads.push(arg!);
        if (arg === "unknown-task") {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ error: { code: "task_not_found", message: "missing task" } }),
            stderr: "missing task",
          };
        }
        return ok({
          task: { id: taskUlid, key: arg === taskUlid ? taskKey540 : arg, title: "Work item", status: "in_progress" },
          project: { linkedBbProjectId: arg === taskUlid ? projectA : trackedProject },
          subtasks: [], attachments: [], comments: [],
        });
      }
      if (group === "tasks" && cmd === "preset") {
        const preset = {
          id: "p", name: "p", providerId: "acp-opencode", modelId: "test-model",
          permissionMode: "auto", environmentKind: options.environmentKind ?? "new-worktree", baseBranch: "main",
        };
        return ok(arg === "list" ? { presets: [preset] } : { preset });
      }
      if (group === "project" && cmd === "show") {
        projectReads.push(arg!);
        return ok({ project: { id: arg, gitRemoteUrl: options.repo?.remote } });
      }
      if (group === "project" && cmd === "list" && options.repo) {
        return ok({ projects: projects() });
      }
      if (group === "thread" && cmd === "show") {
        return ok({ thread: { parentThreadId: coordinator, parentNotifications: "auto", visibility: "hidden" } });
      }
      return ok({});
    },
  };
  const projects = () => options.repo ? [projectA, projectB].map((id) => ({
    id, name: id, sources: [{ type: "local_path" as const, path: options.repo!.repo, hostId: "fixture-host", isDefault: true }],
  })) : [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-role-host-"),
    settings: {
      policy: options.policy ?? roleTestPolicy(),
      workGraph: options.workGraph ?? "off",
      workGraphProjects: JSON.stringify(options.modes ?? {}),
      language: options.language ?? "en",
      gitInstructions: "Git memo fixture",
      approvalMode: "auto",
    },
    sdk: {
      system: { config: async () => ({ primaryHostId: "fixture-host" }) },
      projects: { list: async () => projects() },
      threads: {
        get: async ({ threadId }) => ({
          ...makeThreadResponse({ id: threadId, title: "Work coordinator", projectId: projectA }),
          ...threadFacts.get(threadId),
        }),
        spawn: async (args) => {
          spawnCalls.push(args as SpawnArgs);
          return { id: `worker-${spawnCalls.length}` };
        },
        list: async () => [],
        update: async () => ({}),
        updatePluginMetadata: async () => ({}),
      },
    },
  });
  const { store, watchdog } = await createPlugin(host.bb, { bbCli, cmd: createCmd() });
  const db = host.bb.storage.database();

  async function invoke(surface: DelegateSurface, taskKey: string, input: RoleRequest = {}, threadId = coordinator) {
    if (surface === "tool") {
      const response = await host.harness.callAgentTool("orchestrator_delegate", { taskKey, ...input }, { threadId });
      return JSON.parse(String(response));
    }
    const flags = Object.entries(input).flatMap(([name, value]) => [`--${name}`, value]);
    const response = await host.harness.runCli(["delegate", taskKey, ...flags, "--json"], { threadId });
    const data = JSON.parse(response.stdout);
    assert.equal(response.exitCode, data.ok ? 0 : 1, response.stdout + response.stderr);
    return data;
  }

  return { host, store, db, invoke, taskReads, calls, bbCli, projectReads, spawnCalls, threadFacts, watchdog };
}

function queueRoleTask(store: DelegationStore, taskKey: string, projectId: string, node = "code") {
  store.insertTask({
    taskKey, projectId, coordinatorThreadId: coordinator, route: "feature", level: "high", confirmationMode: "auto",
  });
  store.updateTask(taskKey, { node, status: "running" } as Parameters<DelegationStore["updateTask"]>[1]);
}

function finishedRoleRound(store: DelegationStore, taskKey: string, projectId: string, sha?: string) {
  const row = store.insert({
    taskKey, projectId, coordinatorThreadId: coordinator, level: "high", route: "r", preset: "p", provider: "acp-opencode",
  });
  store.setStatus(row.id, "done");
  if (sha) store.setRoundResult(row.id, { branch: "main", sha, commits: 1, dirty: false });
  return row.id;
}

async function installBundledRole(store: DelegationStore, id: string) {
  const result = await validateRolePackDir(join(ROLE_PRESETS_DIR, id), "*");
  assert.ok(result.ok, JSON.stringify(result));
  return installRolePackRevision(store, result.compiled, { scope: "*", sourceKind: "preset" });
}

function assertDelegateCode(result: any, code: string) {
  assert.equal(result.error?.code, code, JSON.stringify(result));
}

test("PLUG-540 (CR6) CLI and tool pin the pack of the tracker-linked project outside the queue", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  const expected = installPack(h.store, "fixture-pack", {}, projectB);
  const decoy = installPack(h.store, "only-in-a", {}, projectA);
  for (const [index, surface] of surfaces.entries()) {
    const key = `PLUG-${102 + index}`;
    assert.equal(h.store.getTask(key), null);
    const res = await h.invoke(surface, key, { role: surface === "cli" ? "fixture-pack" : "pack:fixture-pack" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.rolePack, { packId: "fixture-pack", rev: expected.revId, scope: projectB });
    const row = h.store.get(res.delegationId)!;
    assert.deepEqual(
      [row.project_id, row.role_pack, row.role_pack_rev, row.role_pack_base_sha, row.role_pack_target_url, row.role_pack_target_branch, row.no_code],
      [projectB, "fixture-pack", expected.revId, repo.sha, repo.remote, "main", 1],
    );
    assert.deepEqual(h.spawnCalls[index]?.environment, {
      type: "host", hostId: "fixture-host",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: repo.sha } },
    });
    assertDelegateCode(await h.invoke(surface, `PLUG-${110 + index}`, { role: "only-in-a" }), "role-pack-not-found");
    assert.equal(h.store.rolePackRevision(decoy.revId)?.scope, projectA);
  }
  assert.equal(h.spawnCalls.length, 2);
});

test("PLUG-540 (CR6) CLI and tool resolve policy packs and explicit defaults after reviewByLevel", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({
    repo,
    policy: roleTestPolicy({
      levels: {
        ...roleTestLevels,
        review: { ...roleTestLevels.review, rolePack: "inactive-auditor" },
        "review-medium": { ...roleTestLevels["review-medium"], rolePack: "policy-auditor" },
      },
      reviewByLevel: { high: "review-medium" },
    }),
  });
  installPack(h.store, "inactive-auditor");
  h.store.setRolePackActive("*", "inactive-auditor", false, Date.now());
  const policyPack = installPack(h.store, "policy-auditor");
  const flagPack = installPack(h.store, "flag-auditor");
  for (const [index, surface] of surfaces.entries()) {
    for (const [offset, input, expected] of [
      [0, { level: "review" }, policyPack],
      [1, { role: "flag-auditor" }, flagPack],
    ] as const) {
      const key = `PLUG-${120 + index * 2 + offset}`;
      finishedRoleRound(h.store, key, projectB, repo.sha);
      const result = await h.invoke(surface, key, input);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.level, "review-medium");
      assert.ok(result.note.includes(T_EN("del.levelNote", { mapped: "review-medium", level: "high" })));
      assert.equal(h.store.get(result.delegationId)?.role_pack_rev, expected.revId);
    }
    const refused = await h.invoke(surface, `PLUG-${125 + index}`, { level: "review" });
    assertDelegateCode(refused, "role-pack-not-found");
    assert.match(refused.error.hint, /policy\.levels\.review\.rolePack/);
  }
});

test("PLUG-540 (CR6) ULID canonicalization gives both entry points the queue project's graph mode and pack", async () => {
  const repo = roleTestRepo();
  for (const blocked of [true, false]) {
    const h = await roleDelegateHost({
      repo,
      trackerProject: projectA,
      policy: roleTestPolicy({ routes: { r: { preset: "p", provider: "acp-opencode", trust: "trusted-local" } } }),
      modes: { [projectA]: blocked ? "off" : "strict", [projectB]: blocked ? "strict" : "off" },
    });
    queueRoleTask(h.store, taskKey540, projectB);
    // §58.3 п.1: a release in progress postpones the move, the mismatch stays.
    h.store.insertRelease({
      taskKey: taskKey540, projectId: projectB, coordinatorThreadId: coordinator,
      repoPath: repo.repo, branch: "hold", targetAction: "push", targetBranch: "hold",
    });
    installPack(h.store, "fixture-pack", { name: "Pack A" }, projectA);
    const packB = installPack(h.store, "fixture-pack", { name: "Pack B" }, projectB);
    for (const surface of surfaces) {
      h.taskReads.length = 0;
      const warnCountBefore = h.host.harness.logEntries.filter(
        (e) => e.level === "warn" && e.message.includes(taskKey540) && e.message.includes("public routes closed"),
      ).length;
      const result = await h.invoke(surface, taskUlid, { role: "fixture-pack" });
      if (blocked) {
        assert.deepEqual(h.taskReads, [taskUlid], "ULID confirmed once without re-reading by key");
        h.taskReads.length = 0;
        const byKey = await h.invoke(surface, taskKey540, { role: "fixture-pack" });
        assert.deepEqual(h.taskReads, [taskKey540], "key confirmed once");
        assertDelegateCode(result, "graph-managed");
        assert.deepEqual(result, byKey);
        assert.equal(h.store.delegationsByTask(taskKey540).length, 0);
        assert.equal(h.store.getTask(taskKey540)?.project_id, projectB);
      } else {
        // 1 confirmation read by ULID + 1 final pre-spawn card read by canonical key (§33.0)
        assert.deepEqual(h.taskReads, [taskUlid, taskKey540]);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.taskKey, taskKey540);
        const row = h.store.get(result.delegationId)!;
        assert.deepEqual([row.task_key, row.project_id, row.role_pack_rev], [taskKey540, projectB, packB.revId]);
        assert.equal(h.store.getTask(taskKey540)?.project_id, projectB);
        const warnCountAfter = h.host.harness.logEntries.filter(
          (e) =>
            e.level === "warn" &&
            e.message.includes(taskKey540) &&
            e.message.includes(projectB) &&
            e.message.includes(projectA) &&
            e.message.includes("public routes closed"),
        ).length;
        assert.equal(
          warnCountAfter - warnCountBefore,
          1,
          `${surface}: mismatch must be recognized with exactly one warning noting closed public route`,
        );
        h.store.setStatus(row.id, "done");
      }
    }
  }
});

test("PLUG-540 (CR6) both entry points use the caller project when the task has no project", async () => {
  const repo = roleTestRepo();
  for (const blocked of [true, false]) {
    const h = await roleDelegateHost({
      repo,
      trackerProject: null,
      policy: roleTestPolicy({ routes: { r: { preset: "p", provider: "acp-opencode", trust: "trusted-local" } } }),
      workGraph: blocked ? "off" : "strict",
      modes: { [projectA]: blocked ? "strict" : "off" },
    });
    installPack(h.store, "fixture-pack", {}, projectA);
    for (const [index, surface] of surfaces.entries()) {
      const result = await h.invoke(surface, `PLUG-${130 + index}`, { role: "fixture-pack" });
      if (blocked) {
        assertDelegateCode(result, "graph-required");
      } else {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(h.store.get(result.delegationId)?.project_id, projectA);
      }
    }
  }
});

test("PLUG-540 (CR6) the graph receives the spec-writer default and a failed plan leaves no graph records", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo, workGraph: "strict", trackerProject: projectA });
  await installBundledRole(h.store, "spec-writer");
  for (const [index, surface] of surfaces.entries()) {
    const key = `PLUG-${140 + index}`;
    assertDelegateCode(await h.invoke(surface, key), "invalid-arguments");
    assert.equal(h.store.getTask(key), null);
    queueRoleTask(h.store, key, projectA, "spec");
    const result = await h.invoke(surface, key, { role: "spec-writer" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.level, "spec");
    assert.equal(h.store.get(result.delegationId)?.no_code, 0);
  }

  const shadow = await roleDelegateHost({ workGraph: "shadow", trackerProject: null });
  const transitions = () => shadow.db.prepare("SELECT * FROM task_transitions").all();
  const events = shadow.store.listEvents();
  for (const surface of surfaces) {
    assertDelegateCode(await shadow.invoke(surface, taskKey540, { role: "missing-pack" }), "role-pack-not-found");
  }
  assert.equal(shadow.store.getTask(taskKey540), null);
  assert.deepEqual(shadow.store.delegationsByTask(taskKey540), []);
  assert.deepEqual(transitions(), []);
  assert.deepEqual(shadow.store.listEvents(), events);
});

test("PLUG-540 (CR6) both handlers refuse unauthorized callers before planning, watchdog or database writes", async (t) => {
  const options = { trackerProject: projectA, workGraph: "strict" };
  const makeHistory = (store: DelegationStore) => {
    queueRoleTask(store, taskKey540, "");
    return finishedRoleRound(store, taskKey540, projectB);
  };
  const control = await roleDelegateHost(options);
  const controlId = makeHistory(control.store);
  assert.equal(control.store.activeByTaskKey(taskKey540), undefined);
  assert.equal(
    (await settleTaskProject(
      { store: control.store, bbCli: control.bbCli },
      { taskKey: taskKey540, caller: "delegate" },
    )).projectId,
    projectA,
  );
  assert.deepEqual(control.taskReads, [taskKey540]);
  assert.equal(control.store.get(controlId)?.project_id, projectA);

  const h = await roleDelegateHost(options);
  const id = makeHistory(h.store);
  assert.equal(h.store.getTask(taskKey540)?.project_id, "");
  assert.equal(h.store.activeByTaskKey(taskKey540), undefined);
  const pack = installPack(h.store, "fixture-pack");
  const coordPack = installPack(h.store, "coord-pack", { extends: "orchestrator" });
  h.store.setThreadRole("executor-caller", "executor", "owner");
  h.store.setThreadRole("none-caller", "none", "owner");
  h.store.setThreadRole("child-caller", "orchestrator", "owner", { packId: "coord-pack", rev: coordPack.revId });
  h.threadFacts.set("child-caller", { parentThreadId: coordinator });
  h.store.coordinatorWatchdogEnsure("none-caller");
  const snapshot = () => JSON.stringify([
    h.db.prepare("SELECT * FROM delegations ORDER BY id").all(),
    h.db.prepare("SELECT * FROM thread_roles ORDER BY thread_id").all(),
    h.db.prepare("SELECT * FROM coordinator_watchdog_state ORDER BY coordinator_thread_id").all(),
    h.db.prepare("SELECT * FROM task_queue ORDER BY task_key").all(),
    h.db.prepare("SELECT * FROM task_transitions").all(),
    h.store.listEvents(),
  ]);
  assert.ok(pack.revId > 0);
  const before = snapshot();
  const mark = t.mock.method(h.watchdog, "markCoordinatorAction");
  const lookup = t.mock.method(h.store, "activeRolePacks");
  const queueRead = t.mock.method(h.store, "getTask");
  const setRole = t.mock.method(h.store, "setThreadRole");
  const move = t.mock.method(h.store, "moveTaskProject");
  const beforeCalls = h.calls.length;
  for (const [threadId, role, code] of [
    ["executor-caller", "executor", "not-a-coordinator"],
    ["none-caller", "none", "no-role"],
    ["child-caller", "none", "no-role"],
  ] as const) {
    const caller = { threadId, parentThreadId: null, title: null, originPluginId: null, projectId: projectA };
    const probes = { delegationByThreadId: () => undefined, hasFreshDispatching: () => false, roleByThreadId: () => role };
    let expected;
    try {
      assertCallerMayDelegate(caller, probes, T_EN);
      assert.fail("the fixture must be unauthorized");
    } catch (error) {
      expected = toErrorBody(error);
    }
    assert.equal(expected.code, code);
    for (const surface of surfaces) {
      for (const role of ["fixture-pack", "missing-pack"]) {
        const denied = await h.invoke(surface, taskKey540, { role }, threadId);
        assert.deepEqual(denied, { ok: false, error: expected });
      }
    }
  }
  assert.equal(h.calls.length, beforeCalls, "neither the policy preset catalog nor the tracker was queried");
  assert.deepEqual(h.taskReads, []);
  assert.deepEqual(h.projectReads, []);
  for (const probe of [mark, lookup, queueRead, setRole, move]) assert.equal(probe.mock.callCount(), 0);
  assert.equal(snapshot(), before);
  assert.equal(h.store.get(id)?.project_id, projectB);

  const order: string[] = [];
  mark.mock.mockImplementation(() => { order.push("watchdog"); });
  queueRead.mock.mockImplementation(() => {
    order.push("graph");
    return null;
  });
  for (const surface of surfaces) {
    order.length = 0;
    assertDelegateCode(await h.invoke(surface, taskKey540, { level: "high" }, "child-caller"), "graph-required");
    assert.deepEqual(order, ["watchdog", "graph", "graph"], "legacy mark precedes project resolution and the strict gate");
  }
});

test("PLUG-540 (CR6) an authorized call marks activity exactly once before a refused role plan", async (t) => {
  const h = await roleDelegateHost();
  h.store.setThreadRole(coordinator, "orchestrator", "owner");
  const start = h.store.activeRolePacks.bind(h.store);
  const mark = h.watchdog.markCoordinatorAction;
  const order: string[] = [];
  t.mock.method(h.watchdog, "markCoordinatorAction", (id: string) => {
    order.push("watchdog");
    mark(id);
  });
  t.mock.method(h.store, "activeRolePacks", (scopes: string[]) => {
    order.push("pack");
    return start(scopes);
  });
  for (const surface of surfaces) {
    order.length = 0;
    assertDelegateCode(await h.invoke(surface, taskKey540, { role: "missing-pack" }), "role-pack-not-found");
    assert.deepEqual(order, ["watchdog", "pack"]);
    assert.ok(h.store.coordinatorWatchdogGet(coordinator)?.last_activity_at);
  }
});

test("PLUG-540 (CR6) legacy argument and policy refusals precede conflicts in both handlers", async () => {
  const strict = await roleDelegateHost({ workGraph: "strict" });
  const invalid = await roleDelegateHost({ policy: "" });
  const valid = await roleDelegateHost();
  for (const surface of surfaces) {
    assertDelegateCode(await strict.invoke(surface, taskKey540), "invalid-arguments");
    assert.deepEqual(strict.taskReads, []);
    const conflict = { level: "high", route: "r", preset: "p" };
    assertDelegateCode(await valid.invoke(surface, "unknown-task", conflict), "task-not-found");
    const noPolicy = await invalid.invoke(surface, taskKey540, { level: "high" });
    assert.ok(noPolicy.error?.code, JSON.stringify(noPolicy));
    assert.deepEqual(await invalid.invoke(surface, taskKey540, conflict), noPolicy);
    assertDelegateCode(await valid.invoke(surface, taskKey540, conflict), "incompatible-flags");
  }
  for (const h of [strict, invalid, valid]) {
    assert.deepEqual(h.store.delegationsByTask(taskKey540), []);
    assert.deepEqual(h.spawnCalls, []);
  }
});

test("PLUG-540 (CR6) legacy planner loads only the tracker-linked project's policy", async () => {
  const { store, db } = makeStore();
  const order: string[] = [];
  const load = parsePolicy(roleTestPolicy());
  const plan = await resolveDelegatePlan({
    taskKey: taskKey540,
    level: "high",
    caller: { threadId: coordinator, projectId: projectA, parentThreadId: null, title: null, originPluginId: null },
  }, {
    store,
    t: T_EN,
    bbCli: {
      async run() {
        order.push("tracker");
        return { exitCode: 0, stdout: JSON.stringify({ project: { linkedBbProjectId: projectB } }), stderr: "" };
      },
    },
    loadPolicy: async () => assert.fail("the per-project loader must be used"),
    loadPolicyForProject: async (projectId) => {
      order.push(String(projectId));
      if (projectId === projectA) return { ...parsePolicy(""), projectId, source: "global" };
      return { ...load, projectId: projectId ?? null, source: "global" };
    },
  });
  assert.equal(plan.projectId, projectB);
  assert.deepEqual(order, ["tracker", projectB]);
  db.close();
});

test("PLUG-540 (CR6) unresolved anchors fail before insert or spawn and unpinned rounds keep NULLs", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo, environmentKind: "project-default" });
  const pack = installPack(h.store, "fixture-pack");
  for (const surface of surfaces) {
    const refused = await h.invoke(surface, taskKey540, { role: "fixture-pack", from: "missing-ref" });
    assertDelegateCode(refused, "role-pack-base-unresolved");
    assert.deepEqual(h.store.delegationsByTask(taskKey540), []);
    assert.deepEqual(h.spawnCalls, []);
  }
  const first = await h.invoke("cli", taskKey540, { level: "high" });
  assert.equal(first.ok, true, JSON.stringify(first));
  const row = h.store.get(first.delegationId)!;
  assert.deepEqual(
    [row.role_pack, row.role_pack_rev, row.role_pack_base_sha, row.role_pack_target_url, row.role_pack_target_branch],
    [null, null, null, null, null],
  );
  h.store.setStatus(row.id, "done");
  const result = await h.invoke("tool", taskKey540, { role: "fixture-pack", from: "starting-point" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(h.store.get(result.delegationId)?.role_pack_rev, pack.revId);
  const startingSha = repo.git("rev-parse", "starting-point");
  assert.notEqual(startingSha, repo.sha);
  assert.equal(h.store.get(result.delegationId)?.role_pack_base_sha, startingSha);
  assert.deepEqual(h.spawnCalls[1]?.environment, {
    type: "host", hostId: "fixture-host",
    workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: startingSha } },
  });
});

test("PLUG-540 (CR6) a ready plan controls the row and does not reload the plan", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  const pack = installPack(h.store, "fixture-pack", {}, projectB);
  const load = parsePolicy(roleTestPolicy());
  assert.ok(load.policy);
  const caller = { threadId: coordinator, projectId: projectA, parentThreadId: null, title: null, originPluginId: null };
  const plan = await resolveDelegatePlan(
    { taskKey: taskKey540, role: "fixture-pack", caller },
    { store: h.store, bbCli: h.bbCli, loadPolicy: async () => load },
  );
  const result = await runDelegate({
    taskKey: "unknown-task", role: "missing-pack", level: "high", caller, plan,
  }, {
    store: h.store,
    bbCli: h.bbCli,
    threads: h.host.bb.sdk.threads as unknown as DelegateThreads,
    loadPolicy: async () => assert.fail("the ready plan supplies the policy"),
    policyForProject: () => load.policy,
    probes: { delegationByThreadId: () => undefined, hasFreshDispatching: () => false },
    primaryHostId: async () => "fixture-host",
    localHostId: () => "fixture-host",
    cmd: createCmd(),
    repoRoot: repo.repo,
  });
  const row = h.store.get(result.delegationId)!;
  assert.deepEqual([row.task_key, row.level, row.project_id, row.role_pack_rev], [taskKey540, "review", projectB, pack.revId]);
  assert.ok(!h.taskReads.includes("unknown-task"));
});

test("PLUG-540 (CR6) a continued git-none round gets one prohibition and no executable Git step in either language", async () => {
  const repo = roleTestRepo();
  for (const language of ["ru", "en"] as const) {
    const h = await roleDelegateHost({ repo, language });
    const first = installPack(h.store, "fixture-pack");
    finishedRoleRound(h.store, taskKey540, projectB, repo.sha);
    const result = await h.invoke("cli", taskKey540, { role: "fixture-pack" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.store.get(result.delegationId)?.round, 2);
    assert.equal(h.store.get(result.delegationId)?.continue_from, repo.sha);
    const prompt = h.spawnCalls[0]!.prompt;
    const noGit = createT(language)("del.rolePackNoGit");
    const parts = prompt.split(noGit);
    assert.equal(parts.length, 2);
    for (const text of parts) {
      assert.doesNotMatch(text, /Git memo fixture|git merge|--ff-only|git pull|git fetch/);
      assert.ok(!text.includes(repo.sha));
    }
    assert.equal(h.store.get(result.delegationId)?.role_pack_rev, first.revId);
    h.store.setStatus(result.delegationId, "done");
    const next = installPack(h.store, "fixture-pack", { description: "Updated revision" });
    const second = await h.invoke("tool", taskKey540, { role: "fixture-pack" });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(h.store.get(second.delegationId)?.role_pack_rev, next.revId);
  }
});

test("PLUG-540 (CR7) QA and DevOps reach the same strict spec gate as a built-in executor", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  const load = parsePolicy(roleTestPolicy());
  for (const pack of ["qa-tester", "devops-engineer", "spec-writer"]) await installBundledRole(h.store, pack);
  const deps: DelegateDeps = {
    store: h.store, bbCli: h.bbCli, threads: h.host.bb.sdk.threads as unknown as DelegateThreads,
    loadPolicy: async () => load,
    probes: { delegationByThreadId: () => undefined, hasFreshDispatching: () => false },
    primaryHostId: async () => "fixture-host",
    localHostId: () => "fixture-host",
    repoRoot: repo.repo, cmd: createCmd(), workGraphMode: "strict",
  };
  const input = {
    taskKey: taskKey540, projectId: projectB, level: "high",
    caller: { threadId: coordinator, projectId: projectA, parentThreadId: null, title: null, originPluginId: null },
  };
  let expected: unknown;
  await assert.rejects(runDelegate(input, deps), (error) => {
    const body = toErrorBody(error);
    assert.equal(body.code, "spec-gate-violation");
    expected = body;
    return true;
  });
  for (const role of ["qa-tester", "devops-engineer"]) {
    await assert.rejects(runDelegate({ ...input, role }, deps), (error) => {
      assert.deepEqual(toErrorBody(error), expected);
      return true;
    });
  }
  assert.deepEqual(h.store.delegationsByTask(taskKey540), []);
  assert.deepEqual(h.spawnCalls, []);
  const spec = await runDelegate({ ...input, level: undefined, role: "spec-writer" }, deps);
  assert.equal(spec.level, "spec");
  assert.equal(h.store.get(spec.delegationId)?.no_code, 0);
});

test("PLUG-540 (CR9) all eight bundled presets dispatch at their defaults and set no_code by archetype", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  for (const [index, [role, level, noCode]] of [
    ["spec-writer", "spec", 0], ["qa-tester", "high", 0], ["devops-engineer", "high", 0],
    ["security-auditor", "review", 1], ["ux-auditor", "review", 1],
    ["business-analyst", "architect", 1], ["marketer", "research", 1], ["seo-specialist", "research", 1],
  ].entries()) {
    const installed = await installBundledRole(h.store, String(role));
    const result = await h.invoke(surfaces[index % 2]!, `PLUG-${160 + index}`, { role: String(role) });
    assert.equal(result.ok, true, JSON.stringify(result));
    const row = h.store.get(result.delegationId)!;
    assert.deepEqual([row.level, row.no_code, row.role_pack_rev], [level, noCode, installed.revId]);
  }
});

async function roleQueueFixture() {
  const repo = roleTestRepo();
  const policyText = roleTestPolicy({
    levels: { ...roleTestLevels, research: { ...roleTestLevels.research, rolePack: "marketer" } },
  });
  const load = parsePolicy(policyText, new Set(["p"]));
  assert.ok(load.policy);
  const h = await roleDelegateHost({
    repo, trackerProject: projectA, workGraph: "strict", policy: policyText,
  });
  const pack = await installBundledRole(h.store, "marketer");
  h.store.insertTask({
    taskKey: taskKey540, projectId: projectA, coordinatorThreadId: coordinator,
    route: "research", level: "research", confirmationMode: "auto",
  });
  return { ...h, repo, load, policy: load.policy, pack };
}

test("PLUG-540 (CR6) a run-queue dispatcher injected in the test pins the policy level's role pack", async () => {
  const h = await roleQueueFixture();
  const cmd = createCmd();
  await runRunQueue({
    store: h.store,
    policy: h.policy,
    workGraphMode: "strict",
    repoRoot: h.repo.repo,
    cmd,
    dispatchNode: async (task, node) => {
      assert.equal(node, "research");
      return runDelegate({
        taskKey: task.task_key,
        projectId: task.project_id,
        level: workgraphLevelForNode(h.policy, task, node),
        caller: {
          threadId: task.coordinator_thread_id,
          projectId: task.project_id,
          parentThreadId: null,
          title: null,
          originPluginId: null,
        },
      }, {
        store: h.store,
        bbCli: h.bbCli,
        threads: h.host.bb.sdk.threads as unknown as DelegateThreads,
        loadPolicy: async () => h.load,
        probes: { delegationByThreadId: () => undefined, hasFreshDispatching: () => false },
        primaryHostId: async () => "fixture-host",
        localHostId: () => "fixture-host",
        cmd,
        repoRoot: h.repo.repo,
        workGraphMode: "strict",
      });
    },
  });
  const row = h.store.activeByTaskKey(taskKey540);
  assert.ok(row, JSON.stringify({
    queue: h.store.getTask(taskKey540), transitions: h.store.listTransitions(taskKey540), logs: h.host.harness.logEntries,
  }));
  assert.deepEqual([row.level, row.no_code, row.role_pack, row.role_pack_rev], ["research", 1, "marketer", h.pack.revId]);
  assert.equal(h.spawnCalls.length, 1);
});

test("PLUG-540 (CR6) the server queue advances with a policy pack and no dispatcher", async () => {
  // Covers the wiring of both the service tick and the CLI entry point.
  const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
  assert.doesNotMatch(server, /\bdispatchNode\b/);

  const h = await roleQueueFixture();
  const run = await h.host.harness.runCli(["run-queue", "--once", "--json"], { cwd: h.repo.repo });
  assert.equal(run.exitCode, 0, run.stdout + run.stderr);
  const task = h.store.getTask(taskKey540);
  assert.equal(task?.node, "research");
  assert.equal(task?.status, "running");
  assert.deepEqual(h.store.delegationsByTask(taskKey540), []);
  assert.deepEqual(h.spawnCalls, []);
});

test("PLUG-540 (CR6) a helper at a policy-bound level keeps the built-in helper role", async () => {
  const h = await roleDelegateHost({
    policy: roleTestPolicy({ levels: { ...roleTestLevels, high: { ...roleTestLevels.high, rolePack: "qa-tester" } } }),
  });
  h.threadFacts.set(coordinator, { environmentId: "fixture-environment" });
  await installBundledRole(h.store, "qa-tester");
  const response = await h.host.harness.callAgentTool("orchestrator_helper", {
    prompt: "Summarize this fixture", level: "high",
  }, { threadId: coordinator });
  const result = JSON.parse(String(response));
  assert.equal(result.level, "high", JSON.stringify(result));
  assert.equal(h.store.threadRole(result.threadId)?.role, "helper");
  assert.equal(h.store.threadRolePack(result.threadId), undefined);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.store.listActive().length, 0);
});

test("PLUG-540 (CR6) missing defaults choose the first eligible level and paths packs keep the round instructions", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  const pack = installPack(h.store, "fixture-pack", {
    extends: "executor", git: "paths", allowedPaths: ["tests/**"], defaultLevel: "absent-level",
  });
  const load = parsePolicy(roleTestPolicy({
    levels: { "release-audit": roleTestLevels["release-audit"], high: roleTestLevels.high, spec: roleTestLevels.spec },
  }));
  assert.ok(load.policy);
  const fallback = resolveDelegateRolePack({
    store: h.store, policy: load.policy, projectId: projectB, role: "fixture-pack", reviewMap: (level) => ({ level }),
  });
  assert.equal(fallback.level, "high");
  assert.equal(fallback.pack?.revId, pack.revId);
  for (const id of ["pack:", "Foo", "pack:Foo", "a", "executor"]) {
    assert.equal(codeOf(() => normalizeRolePackArg(id)), "role-pack-not-found", id);
  }

  finishedRoleRound(h.store, taskKey540, projectB, repo.sha);
  const result = await h.invoke("cli", taskKey540, { level: "high", role: "fixture-pack" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(h.spawnCalls[0]!.prompt, /Git memo fixture/);
  assert.match(h.spawnCalls[0]!.prompt, /git merge --ff-only/);
  assert.ok(h.spawnCalls[0]!.prompt.includes(repo.sha));
  assert.equal(h.store.get(result.delegationId)?.no_code, 0);
});

test("PLUG-540 (CR7) the first worker hook uses and issues the pinned auditor after policy drift", async () => {
  const repo = roleTestRepo();
  const h = await roleDelegateHost({ repo });
  await installBundledRole(h.store, "security-auditor");
  const result = await h.invoke("tool", taskKey540, { role: "security-auditor" });
  assert.equal(result.ok, true, JSON.stringify(result));
  const worker = result.threadId as string;
  // Simulate the real first-message hook winning the race with the late
  // finishDispatchSteps role write, after the policy was edited.
  h.db.prepare("DELETE FROM thread_roles WHERE thread_id = ?").run(worker);
  await h.host.harness.behavior.setSettings({ policy: roleTestPolicy({
    levels: { ...roleTestLevels, review: { ...roleTestLevels.review, role: "executor" } },
  }) });
  const hook = h.host.harness.registrations.hooks["message.dispatch"];
  assert.ok(hook);
  await hook(makeMessageDispatchHookContext({
    thread: { id: worker, status: "pending", title: h.spawnCalls[0]!.title, originPluginId: "orchestrator" },
    project: { id: projectB },
  }));
  assert.equal(h.store.threadRole(worker)?.role, "auditor");
  assert.ok(h.host.harness.logEntries.some((entry) => entry.message.includes("role-pack-level-drift")));
  const provider = h.host.harness.registrations.agentConfigurationProvider;
  assert.ok(provider);
  const config = provider(makePluginAgentConfigurationContext({
    thread: { id: worker },
    project: { id: projectB },
    pluginMetadata: { role: "auditor", rolePack: "security-auditor" },
  }));
  assert.ok(config.instructions?.endsWith(T_EN("role.mand.auditor")));
});

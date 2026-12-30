import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test, { beforeEach, after } from "node:test";
import fs, { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import {
  createFakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { type CmdRunner, createCmd } from "../src/cmd.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";
import { createPlugin } from "../server.js";
import {
  assertGraphAllowsDirectAction,
  checkAndPrepareTaskBranch,
  archiveAndCleanupTaskBranch,
  computeTaskBranch,
  isOwnerCalling,
  normalizeWorkGraphMode,
  runRunQueue,
  runResume,
  runEnqueue,
  runApprove,
  type RunQueueDeps,
  type ShadowEvalMemoEntry,
  DEFAULT_ALLOWED_ENV_VARS,
  buildChecksEnvironment,
  runTddFailFirstVerification,
  extractAcceptanceCommands,
  formatDesignCheckPacket,
  isTargetedCheckCommand,
  validateCheckCommand,
  validateContractCommand,
  commitAcceptanceContract,
  didFilterMatchZeroTests,
  executeChecks,
  hasTestFilter,
  reorderFlagsBeforeFiles,
} from "../src/workgraph.js";
import { parsePolicy } from "../src/policy.js";
import { immutableReviewVerdict, validRoleVerdictInText } from "../src/release.js";

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
delete process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) {
    process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
  } else {
    delete process.env.BB_THREAD_ID;
  }
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  limits: { maxActive: 5 },
  levels: {
    simple: { chain: ["simple"] },
    complex: { chain: ["simple"] },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode" },
  },
});

function fakeCli(respond?: (args: string[]) => BbCliResult | undefined): {
  cli: BbCli;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    cli: {
      run: async (args) => {
        calls.push(args);
        const custom = respond?.(args);
        if (custom) return custom;
        const key = args.join(" ");
        if (key.startsWith("tasks preset list"))
          return ok(JSON.stringify({ presets: [{ name: "simple", id: "p1" }] }));
        if (key.startsWith("tasks preset show"))
          return ok(
            JSON.stringify({
              preset: {
                ...((): { providerId: string; modelId: string | null; reasoningLevel: string | null } => {
                  const pn = args.find((a) => ["simple"].includes(a)) ?? "";
                  const providerId = pn.includes("auditor") || pn === "complex" || pn === "reserve-1" || pn === "strict"
                    ? "acp-devin"
                    : pn.includes("fallback") || pn === "reserve-2" || pn.includes("alt")
                      ? "agy"
                      : "acp-opencode";
                  return providerId === "acp-devin"
                    ? { providerId, modelId: "swe-2-1-medium", reasoningLevel: "max" }
                    : { providerId, modelId: "m1", reasoningLevel: "medium" };
                })(),
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            }),
          );
        if (key.startsWith("tasks show"))
          return ok(
            JSON.stringify({
              task: {
                id: "task-1",
                key: args[2] ?? "PLUG-1",
                title: "Test Task Slug Feature",
                status: "in_progress",
              },
              project: { name: "p", linkedBbProjectId: "proj_bb" },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
          );
        if (key.startsWith("projects list"))
          return ok(
            JSON.stringify({
              projects: [
                {
                  id: "proj_bb",
                  name: "p",
                  repoRoot: "/tmp/fake-repo",
                  hosts: [{ hostId: "local", repoPath: "/tmp/fake-repo" }],
                },
              ],
            }),
          );
        if (key.startsWith("thread show"))
          return ok(
            JSON.stringify({
              thread: {
                parentThreadId: "thr_coord",
                parentNotifications: "auto",
                visibility: "hidden",
              },
            }),
          );
        if (key.startsWith("thread output"))
          return ok(JSON.stringify({ output: "" }));
        if (key.startsWith("thread tell"))
          return ok();
        return ok();
      },
    },
  };
}

function fakeCmd(
  overrides?: (file: string, args: string[]) => BbCliResult | undefined,
): { cmd: CmdRunner; calls: { file: string; args: string[] }[] } {
  const calls: { file: string; args: string[] }[] = [];
  return {
    calls,
    cmd: {
      run: async (file, args) => {
        calls.push({ file, args });
        const res = overrides?.(file, args);
        if (res) return res;
        const key = `${file} ${args.join(" ")}`;
        if (key.includes("rev-parse --show-toplevel")) {
          return ok("/tmp/fake-repo");
        }
        if (
          key.includes("rev-parse --verify origin/main") ||
          key.includes("rev-parse --verify refs/remotes/origin/main")
        ) {
          return ok("0000000000000000000000000000000000000001");
        }
        if (file === "git" && args[0] === "rev-parse" && args.includes("--verify")) {
          const rev = args.at(-1) ?? "";
          const commit = rev.replace(/\^\{commit\}$/, "");
          if (/^[0-9a-f]{40}$/i.test(commit)) return ok(commit);
          // default: refs don't exist
          return { exitCode: 1, stdout: "", stderr: "fatal: Needed a single revision" };
        }
        if (key.includes("rev-parse --verify")) {
          // default: refs don't exist
          return { exitCode: 1, stdout: "", stderr: "fatal: Needed a single revision" };
        }
        if (file === "git" && args[0] === "hash-object") {
          return ok("acc-blob-sha-1234567890");
        }
        if (file === "git" && args[0] === "read-tree") {
          return ok();
        }
        if (file === "git" && args[0] === "update-index") {
          return ok();
        }
        if (file === "git" && args[0] === "write-tree") {
          return ok("acc-tree-sha-1234567890");
        }
        if (file === "git" && args[0] === "commit-tree") {
          return ok("acc-commit-sha-1234567890");
        }
        if (file === "git" && args[0] === "update-ref") {
          return ok();
        }
        if (file === "git" && args[0] === "rev-parse" && args[1]?.startsWith("refs/heads/")) {
          return ok("acc-parent-sha-1234567890");
        }
        if (key.includes("ls-remote")) {
          return ok("");
        }
        return ok();
      },
    },
  };
}

// PLUG-480 review #4879: reject/resume prove the code tip only in a task
// repository confirmed by the coordinator binding (no process.cwd/ctx.cwd
// fallback).  These helpers confirm "/tmp/fake-repo" for thr_coord.
function fakeRepoIdentity(file: string, args: string[]): BbCliResult | undefined {
  if (file === "git" && args.includes("--git-common-dir")) return ok("/tmp/fake-repo/.git");
  return undefined;
}

function confirmFakeRepo(host: { bb: { storage: { database(): unknown } } }, projectId = "proj_1"): void {
  new CoordinatorWorktreeStore(host.bb.storage.database() as any).register({
    projectId,
    coordinatorThreadId: "thr_coord",
    envId: "env_fake",
    hostId: "host_test",
    repoRoot: "/tmp/fake-repo",
    worktreePath: "/tmp/fake-repo",
    branch: "main",
  }, 100);
}

async function hostWith(
  settings: Record<string, string | boolean> = {},
  cli: BbCli = fakeCli().cli,
  cmdRunner: CmdRunner = fakeCmd().cmd,
) {
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-wg-"),
    settings: {
      policy: POLICY_TEXT,
      language: "ru",
      workGraph: "shadow",
      ...settings,
    },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
    sdk: {
      projects: {
        list: async () => [
          {
            id: "proj_bb",
            name: "p",
            sources: [{ type: "local_path", path: "/tmp/fake-repo", hostId: "local", isDefault: true }],
          },
        ],
      },
      system: {
        config: async () => ({ primaryHostId: "local" }),
      },
    } as any,
  });
  await createPlugin(host.bb, {
    bbCli: cli,
    cmd: cmdRunner,
  });
  const origRunCli = host.harness.runCli.bind(host.harness);
  host.harness.runCli = (argv, ctx = {}) => {
    return origRunCli(argv, { cwd: "/tmp/fake-repo", ...ctx });
  };
  return host;
}

// ── 1. Schema & Check Constraints (§27.1) ─────────────────────────────

test("task_queue and task_transitions check constraints and defaults", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // Insert valid task
  const task = store.insertTask({
    taskKey: "PLUG-10",
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    priority: 150,
  });

  assert.equal(task.task_key, "PLUG-10");
  assert.equal(task.route, "feature");
  assert.equal(task.level, "complex");
  assert.equal(task.node, "start");
  assert.equal(task.status, "queued");
  assert.equal(task.priority, 150);
  assert.equal(task.confirmation_mode, "manual");
  assert.equal(task.spec_attempts, 0);
  assert.equal(task.code_attempts, 0);

  // Initial transition recorded
  const transitions = store.listTransitions("PLUG-10");
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0]!.from_node, "start");
  assert.equal(transitions[0]!.to_node, "start");
  assert.equal(transitions[0]!.from_status, "queued");
  assert.equal(transitions[0]!.to_status, "queued");
  assert.equal(transitions[0]!.reason, "enqueue");

  // Invalid route rejected by CHECK constraint
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO task_queue (
            task_key, project_id, coordinator_thread_id, route, level,
            node, status, entered_at, created_at, updated_at
          ) VALUES ('PLUG-INV-1', 'p', 'c', 'invalid_route', 'complex', 'start', 'queued', 1, 1, 1)`,
        )
        .run(),
    /CHECK constraint failed/,
  );

  // Invalid level rejected
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO task_queue (
            task_key, project_id, coordinator_thread_id, route, level,
            node, status, entered_at, created_at, updated_at
          ) VALUES ('PLUG-INV-2', 'p', 'c', 'feature', 'ultra_complex', 'start', 'queued', 1, 1, 1)`,
        )
        .run(),
    /CHECK constraint failed/,
  );

  // Invalid node rejected
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO task_queue (
            task_key, project_id, coordinator_thread_id, route, level,
            node, status, entered_at, created_at, updated_at
          ) VALUES ('PLUG-INV-3', 'p', 'c', 'feature', 'complex', 'invalid_node', 'queued', 1, 1, 1)`,
        )
        .run(),
    /CHECK constraint failed/,
  );

  // Invalid status rejected
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO task_queue (
            task_key, project_id, coordinator_thread_id, route, level,
            node, status, entered_at, created_at, updated_at
          ) VALUES ('PLUG-INV-4', 'p', 'c', 'feature', 'complex', 'start', 'invalid_status', 1, 1, 1)`,
        )
        .run(),
    /CHECK constraint failed/,
  );

  // Duplicate task_key rejected by PRIMARY KEY
  assert.throws(
    () =>
      store.insertTask({
        taskKey: "PLUG-10",
        projectId: "proj_1",
        coordinatorThreadId: "thr_coord",
        route: "feature",
        level: "complex",
      }),
    /UNIQUE constraint failed/,
  );
});

// ── 2. CAS Deterministic Transitions (§27.1 п.2, §28.1) ───────────────

test("transitionTask executes atomic CAS and logs in task_transitions", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  store.insertTask(
    {
      taskKey: "PLUG-20",
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
    },
    1000,
  );

  // Step 1: start/queued -> design/running
  const res1 = store.transitionTask(
    {
      taskKey: "PLUG-20",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "design",
      toStatus: "running",
      actor: "run-queue",
      reason: "dispatch-design",
      now: 1100,
    },
    1100,
  );

  assert.equal(res1.ok, true);
  assert.equal(res1.task!.node, "design");
  assert.equal(res1.task!.status, "running");
  assert.equal(res1.task!.entered_at, 1100);
  assert.equal(res1.task!.updated_at, 1100);

  // Conflict test: parallel CAS with wrong expectedNode
  const conflictRes = store.transitionTask(
    {
      taskKey: "PLUG-20",
      expectedNode: "start", // Stale expectation!
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "parallel-worker",
      reason: "conflict-attempt",
      now: 1200,
    },
    1200,
  );

  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict, true);
  // Row did not change
  assert.equal(store.getTask("PLUG-20")!.node, "design");

  // Step 2: design/running -> spec/running with acceptance_sha update
  const res2 = store.transitionTask(
    {
      taskKey: "PLUG-20",
      expectedNode: "design",
      expectedStatus: "running",
      toNode: "spec",
      toStatus: "running",
      actor: "architect",
      reason: "acceptance-committed",
      now: 1300,
      updates: {
        acceptance_sha: "sha_acceptance_1",
      },
    },
    1300,
  );

  assert.equal(res2.ok, true);
  assert.equal(res2.task!.node, "spec");
  assert.equal(res2.task!.acceptance_sha, "sha_acceptance_1");

  // Transitions log has 3 entries: enqueue, design, spec
  const transitions = store.listTransitions("PLUG-20");
  assert.equal(transitions.length, 3);
  assert.equal(transitions[1]!.from_node, "start");
  assert.equal(transitions[1]!.to_node, "design");
  assert.equal(transitions[1]!.actor, "run-queue");
  assert.equal(transitions[2]!.from_node, "design");
  assert.equal(transitions[2]!.to_node, "spec");
  assert.equal(transitions[2]!.actor, "architect");
});

// ── 3. Branch Slug & Helper Functions ─────────────────────────────────

test("computeTaskBranch generates deterministic normalized slug", () => {
  // Route feature with title
  const b1 = computeTaskBranch("PLUG-100", "feature", "Support OAuth2 Login & Flow!");
  assert.equal(b1, "bb/plug-100-support-oauth2-login-flow");

  // Long title clamped to 30 chars
  const b2 = computeTaskBranch(
    "PLUG-101",
    "fix",
    "A Very Long Feature Title That Exceeds Thirty Characters In Length",
  );
  assert.equal(b2, "bb/plug-101-a-very-long-feature-title-that");
  assert.ok(b2!.length <= 30 + "bb/plug-101-".length);

  // Title without latin letters falls back to route
  const b3 = computeTaskBranch("PLUG-102", "simple", "Проверка русских символов");
  assert.equal(b3, "bb/plug-102-simple");

  // Route research has no branch
  const b4 = computeTaskBranch("PLUG-103", "research", "Market Analysis");
  assert.equal(b4, null);
});

test("isOwnerCalling checks BB_THREAD_ID and context", () => {
  // Clean env, no threadId
  const prevEnv = process.env.BB_THREAD_ID;
  try {
    delete process.env.BB_THREAD_ID;
    assert.equal(isOwnerCalling(), true);
    assert.equal(isOwnerCalling({ threadId: "" }), true);
    assert.equal(isOwnerCalling({ threadId: "thr_agent" } as any), false);

    process.env.BB_THREAD_ID = "thr_agent_env";
    assert.equal(isOwnerCalling(), false);
    assert.equal(isOwnerCalling({} as any), false);
  } finally {
    delete process.env.BB_THREAD_ID;
  }
});

test("normalizeWorkGraphMode parses settings", () => {
  assert.equal(normalizeWorkGraphMode("off"), "off");
  assert.equal(normalizeWorkGraphMode("shadow"), "shadow");
  assert.equal(normalizeWorkGraphMode("strict"), "strict");
  assert.equal(normalizeWorkGraphMode("SHADOW"), "shadow");
  assert.equal(normalizeWorkGraphMode("unknown"), "off");
  assert.equal(normalizeWorkGraphMode(undefined), "off");
});

// ── 4. CLI Queue Commands: enqueue, dequeue, defer, reject, resume, approve, release-note, run-queue ─

test("CLI enqueue creates new task with branch and defaults", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  const res = await host.harness.runCli([
    "enqueue",
    "PLUG-200",
    "--route",
    "feature",
    "--level",
    "complex",
    "--priority",
    "80",
    "--release-note",
    "feat: initial release note",
    "--json",
  ]);

  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.task.task_key, "PLUG-200");
  assert.equal(data.task.route, "feature");
  assert.equal(data.task.level, "complex");
  assert.equal(data.task.status, "queued");
  assert.equal(data.task.priority, 80);
  assert.equal(data.task.release_note, "feat: initial release note");
  assert.match(data.task.branch, /^bb\/plug-200-/);
});

test("CLI enqueue rejects code route with spec or architect level", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  const res = await host.harness.runCli([
    "enqueue",
    "PLUG-201",
    "--route",
    "feature",
    "--level",
    "spec",
    "--json",
  ]);

  assert.equal(res.exitCode, 1);
  const err = JSON.parse(res.stdout);
  assert.equal(err.error.code, "invalid-level");

  // Invalid level string
  const resBadLevel = await host.harness.runCli([
    "enqueue",
    "PLUG-201",
    "--level",
    "foo",
    "--json",
  ]);
  assert.equal(resBadLevel.exitCode, 1);
  assert.equal(JSON.parse(resBadLevel.stdout).error.code, "invalid-arguments");

  // Invalid priority string
  const resBadPri = await host.harness.runCli([
    "enqueue",
    "PLUG-201",
    "--priority",
    "abc",
    "--json",
  ]);
  assert.equal(resBadPri.exitCode, 1);
  assert.equal(JSON.parse(resBadPri.stdout).error.code, "invalid-arguments");

  // docs route with complex level rejected
  const resDocsComplex = await host.harness.runCli([
    "enqueue",
    "PLUG-201",
    "--route",
    "docs",
    "--level",
    "complex",
    "--json",
  ]);
  assert.equal(resDocsComplex.exitCode, 1);
  assert.equal(JSON.parse(resDocsComplex.stdout).error.code, "invalid-level");
});

test("§32.6 (PLUG-400): CLI enqueue accepts --level high for feature and docs routes", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  const resFeature = await host.harness.runCli([
    "enqueue",
    "PLUG-401",
    "--route",
    "feature",
    "--level",
    "high",
    "--json",
  ]);
  assert.equal(resFeature.exitCode, 0);
  const dataFeature = JSON.parse(resFeature.stdout);
  assert.equal(dataFeature.ok, true);
  assert.equal(dataFeature.task.task_key, "PLUG-401");
  assert.equal(dataFeature.task.level, "high");
  assert.equal(dataFeature.task.route, "feature");

  // docs route accepts high (rules like medium, §32.6 п. 3)
  const resDocs = await host.harness.runCli([
    "enqueue",
    "PLUG-402",
    "--route",
    "docs",
    "--level",
    "high",
    "--json",
  ]);
  assert.equal(resDocs.exitCode, 0);
  const dataDocs = JSON.parse(resDocs.stdout);
  assert.equal(dataDocs.ok, true);
  assert.equal(dataDocs.task.task_key, "PLUG-402");
  assert.equal(dataDocs.task.level, "high");
  assert.equal(dataDocs.task.route, "docs");
});

test("CLI enqueue prevents double active enqueue", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-202", "--route", "feature", "--json"]);

  const res = await host.harness.runCli([
    "enqueue",
    "PLUG-202",
    "--route",
    "feature",
    "--json",
  ]);

  assert.equal(res.exitCode, 1);
  const err = JSON.parse(res.stdout);
  assert.equal(err.error.code, "task-already-enqueued");
});

test("CLI enqueue owner-only flags are rejected from agent thread", async () => {
  const prevEnv = process.env.BB_THREAD_ID;
  try {
    process.env.BB_THREAD_ID = "thr_agent";
    const host = await hostWith({ workGraph: "shadow" });

    // --mode rejected
    const resMode = await host.harness.runCli([
      "enqueue",
      "PLUG-203",
      "--mode",
      "auto",
      "--json",
    ]);
    assert.equal(resMode.exitCode, 1);
    assert.equal(JSON.parse(resMode.stdout).error.code, "permission-denied");
    assert.match(
      JSON.parse(resMode.stdout).error.message,
      /--mode flag is restricted to owner/,
    );

    // --acceptance rejected
    const resAcc = await host.harness.runCli([
      "enqueue",
      "PLUG-204",
      "--acceptance",
      "acceptance text",
      "--json",
    ]);
    assert.equal(resAcc.exitCode, 1);
    assert.equal(JSON.parse(resAcc.stdout).error.code, "permission-denied");
  } finally {
    delete process.env.BB_THREAD_ID;
  }
});

test("CLI enqueue with unmerged branch requires --force-reset-branch", async () => {
  const fake = fakeCmd((file, args) => {
    const k = args.join(" ");
    if (k.includes("rev-parse --verify refs/heads/bb/plug-205")) {
      return ok("sha_local_unmerged");
    }
    if (k.includes("merge-base --is-ancestor")) {
      // not an ancestor!
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return undefined;
  });

  const host = await hostWith({ workGraph: "shadow" }, fakeCli().cli, fake.cmd);

  // Without force reset -> error unmerged-branch-exists
  const resFail = await host.harness.runCli([
    "enqueue",
    "PLUG-205",
    "--route",
    "feature",
    "--json",
  ]);
  assert.equal(resFail.exitCode, 1);
  assert.equal(JSON.parse(resFail.stdout).error.code, "unmerged-branch-exists");

  // With force reset -> passes and archives
  const resOk = await host.harness.runCli([
    "enqueue",
    "PLUG-205",
    "--route",
    "feature",
    "--force-reset-branch",
    "--json",
  ]);
  assert.equal(resOk.exitCode, 0);
  assert.equal(JSON.parse(resOk.stdout).ok, true);

  // Tag archive created
  const tagCall = fake.calls.find(
    (c) =>
      c.args.includes("tag") &&
      c.args.some((a) => a.includes("archive/PLUG-205-force-reset-")),
  );
  assert.ok(tagCall, "archive tag should be created on force reset");
});

test("CLI dequeue owner-only, cancels task and archives branch", async () => {
  const fake = fakeCmd((file, args) => {
    const k = args.join(" ");
    if (k.includes("rev-parse --verify refs/heads/bb/plug-206")) {
      return ok("sha_local_to_cancel");
    }
    return undefined;
  });

  const host = await hostWith({ workGraph: "shadow" }, fakeCli().cli, fake.cmd);
  await host.harness.runCli(["enqueue", "PLUG-206", "--json"]);

  // Dequeue with thread ID (agent) -> permission denied
  const prevEnv = process.env.BB_THREAD_ID;
  try {
    process.env.BB_THREAD_ID = "thr_agent";
    const resAgent = await host.harness.runCli([
      "dequeue",
      "PLUG-206",
      "--reason",
      "test",
      "--json",
    ]);
    assert.equal(resAgent.exitCode, 1);
    assert.equal(JSON.parse(resAgent.stdout).error.code, "permission-denied");
  } finally {
    delete process.env.BB_THREAD_ID;
  }

  // Dequeue as owner -> success
  const resOwner = await host.harness.runCli([
    "dequeue",
    "PLUG-206",
    "--reason",
    "owner cancelled",
    "--json",
  ]);
  assert.equal(resOwner.exitCode, 0);
  const data = JSON.parse(resOwner.stdout);
  assert.equal(data.task.status, "cancelled");

  // Tag archive created for cancelled task
  const cancelTag = fake.calls.find(
    (c) =>
      c.args.includes("tag") &&
      c.args.some((a) => a.includes("archive/PLUG-206-cancelled-")),
  );
  assert.ok(cancelTag, "archive tag should be created on dequeue");

  // Re-enqueue from cancelled on fix route without acceptance -> rejected!
  const resReenqueueNoAcc = await host.harness.runCli([
    "enqueue",
    "PLUG-206",
    "--route",
    "fix",
    "--json",
  ]);
  assert.equal(resReenqueueNoAcc.exitCode, 1);
  assert.equal(
    JSON.parse(resReenqueueNoAcc.stdout).error.code,
    "acceptance-missing",
  );
});

test("CLI defer and resume from deferred", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-207", "--json"]);

  // Defer requires reason
  const resNoReason = await host.harness.runCli(["defer", "PLUG-207", "--json"]);
  assert.equal(resNoReason.exitCode, 1);
  assert.equal(JSON.parse(resNoReason.stdout).error.code, "invalid-arguments");

  // Defer as owner
  const resDefer = await host.harness.runCli([
    "defer",
    "PLUG-207",
    "--reason",
    "postponed to next sprint",
    "--json",
  ]);
  assert.equal(resDefer.exitCode, 0);
  assert.equal(JSON.parse(resDefer.stdout).task.status, "deferred");
  assert.equal(JSON.parse(resDefer.stdout).task.deferred_by, "owner");

  // Resume from deferred (queued on start)
  const resResume = await host.harness.runCli(["resume", "PLUG-207", "--json"]);
  assert.equal(resResume.exitCode, 0);
  assert.equal(JSON.parse(resResume.stdout).task.status, "queued");
  assert.equal(JSON.parse(resResume.stdout).task.node, "start");
  assert.equal(JSON.parse(resResume.stdout).task.deferred_by, null);

  // Advance to owner_gate and defer on fix route, then update acceptance via enqueue
  await host.harness.runCli([
    "enqueue",
    "FIX-207",
    "--route",
    "fix",
    "--acceptance",
    "initial-contract",
    "--json",
  ]);
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  store.transitionTask({
    taskKey: "FIX-207",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "deferred",
    actor: "owner",
    reason: "hold",
    updates: {
      deferred_by: "owner",
      deferred_reason: "hold",
    },
  });

  // Updating acceptance at owner_gate/deferred atomically transitions to waiting_approval
  const resAccept = await host.harness.runCli([
    "enqueue",
    "FIX-207",
    "--acceptance",
    "updated-acceptance-contract",
    "--json",
  ]);
  assert.equal(resAccept.exitCode, 0);
  const acceptTask = JSON.parse(resAccept.stdout).task;
  assert.equal(acceptTask.status, "waiting_approval");
  assert.equal(acceptTask.node, "owner_gate");
  assert.equal(acceptTask.deferred_by, null);
  assert.equal(acceptTask.deferred_reason, null);

  // Verify transition is logged in task_transitions
  const trans = store.listTransitions("FIX-207");
  const updateTrans = trans.find((t) => t.reason === "update-acceptance");
  assert.ok(updateTrans, "update-acceptance transition must be recorded in task_transitions");
  assert.equal(updateTrans.from_status, "deferred");
  assert.equal(updateTrans.to_status, "waiting_approval");

  // Chain test: start/queued -> defer -> resume -> advance to owner_gate -> reject -> resume
  // Must return to owner_gate/waiting_approval, NEVER owner_gate/queued!
  await host.harness.runCli([
    "enqueue",
    "CHAIN-1",
    "--route",
    "fix",
    "--acceptance",
    "contract",
    "--json",
  ]);
  await host.harness.runCli(["defer", "CHAIN-1", "--reason", "pause", "--json"]);
  await host.harness.runCli(["resume", "CHAIN-1", "--json"]);
  // Advance to owner_gate / waiting_approval
  store.transitionTask({
    taskKey: "CHAIN-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "system",
    reason: "entered_owner_gate",
  });
  // Reject at owner_gate -> moves to deferred
  await host.harness.runCli(["reject", "CHAIN-1", "--reason", "needs-fix", "--json"]);
  const chainDeferred = store.getTask("CHAIN-1")!;
  assert.equal(chainDeferred.node, "owner_gate");
  assert.equal(chainDeferred.status, "deferred");
  // Resume from deferred at owner_gate must be waiting_approval, not queued!
  const chainResumed = await host.harness.runCli(["resume", "CHAIN-1", "--json"]);
  assert.equal(chainResumed.exitCode, 0);
  const chainData = JSON.parse(chainResumed.stdout).task;
  assert.equal(chainData.node, "owner_gate");
  assert.equal(chainData.status, "waiting_approval");
  const payloadParsed = chainData.payload ? JSON.parse(chainData.payload) : {};
  assert.equal(payloadParsed.previous_status, undefined);
});

test("CLI reject at owner_gate for feature and docs routes", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-208", "--route", "feature", "--json"]);

  // Directly advance store to owner_gate / waiting_approval for testing
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  store.transitionTask({
    taskKey: "PLUG-208",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "system",
    reason: "test-advance",
  });

  // Reject with target design
  const resReject = await host.harness.runCli([
    "reject",
    "PLUG-208",
    "--target",
    "design",
    "--reason",
    "redesign required",
    "--json",
  ]);
  assert.equal(resReject.exitCode, 0);
  const data = JSON.parse(resReject.stdout);
  assert.equal(data.task.node, "design");
  assert.equal(data.task.status, "running");
});

test("CLI approve at owner_gate transitions to code (feature) or release (docs)", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-209", "--route", "feature", "--json"]);

  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  store.transitionTask({
    taskKey: "PLUG-209",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "system",
    reason: "test-advance",
  });

  // Approve
  const resApprove = await host.harness.runCli([
    "approve",
    "PLUG-209",
    "--comment",
    "specs look great",
    "--json",
  ]);
  assert.equal(resApprove.exitCode, 0);
  const data = JSON.parse(resApprove.stdout);
  assert.equal(data.task.node, "code");
  assert.equal(data.task.status, "running");

  // Transitions log reflects approval
  const transitions = store.listTransitions("PLUG-209");
  const last = transitions[transitions.length - 1]!;
  assert.equal(last.from_node, "owner_gate");
  assert.equal(last.to_node, "code");
  assert.equal(last.actor, "owner");
  assert.equal(last.reason, "specs look great");
});

test("CLI release-note only works when waiting_release_note", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-210", "--json"]);

  // Fails when task is queued
  const resFail = await host.harness.runCli([
    "release-note",
    "PLUG-210",
    "v1.0.0 released",
    "--json",
  ]);
  assert.equal(resFail.exitCode, 1);
  assert.equal(JSON.parse(resFail.stdout).error.code, "invalid-status");

  // Advance to waiting_release_note
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  store.transitionTask({
    taskKey: "PLUG-210",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "release",
    toStatus: "waiting_release_note",
    actor: "system",
    reason: "need-note",
  });

  const resOk = await host.harness.runCli([
    "release-note",
    "PLUG-210",
    "v1.0.0 released with features",
    "--json",
  ]);
  assert.equal(resOk.exitCode, 0);
  const data = JSON.parse(resOk.stdout);
  assert.equal(data.task.release_note, "v1.0.0 released with features");
  assert.equal(data.task.status, "running");
});

test("CLI resume from blocked resets counters according to target", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "PLUG-211", "--route", "feature", "--json"]);

  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);

  // Set counters and blocked status at checks
  store.transitionTask({
    taskKey: "PLUG-211",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "checks",
    toStatus: "blocked",
    actor: "checks-runner",
    reason: "3 failed test rounds",
    updates: {
      code_attempts: 3,
      check_attempts: 3,
      code_review_rounds: 1,
    },
  });

  // Resume to release from unverified checks -> rejected!
  const resInvalid = await host.harness.runCli([
    "resume",
    "PLUG-211",
    "--target",
    "release",
    "--json",
  ]);
  assert.equal(resInvalid.exitCode, 1);
  assert.equal(JSON.parse(resInvalid.stdout).error.code, "target-invalid");

  // Resume to code -> resets code_attempts, check_attempts
  const resResume = await host.harness.runCli([
    "resume",
    "PLUG-211",
    "--target",
    "code",
    "--json",
  ]);
  assert.equal(resResume.exitCode, 0);
  const data = JSON.parse(resResume.stdout);
  assert.equal(data.task.node, "code");
  assert.equal(data.task.status, "running");
  assert.equal(data.task.code_attempts, 0);
  assert.equal(data.task.check_attempts, 0);

  // Resume without --target from spec/blocked on docs route -> targets spec (not code)
  await host.harness.runCli(["enqueue", "DOCS-1", "--route", "docs", "--json"]);
  store.transitionTask({
    taskKey: "DOCS-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "spec",
    toStatus: "blocked",
    actor: "spec-runner",
    reason: "3 failed spec rounds",
    updates: {
      spec_attempts: 3,
    },
  });
  const resDocsResume = await host.harness.runCli([
    "resume",
    "DOCS-1",
    "--json",
  ]);
  assert.equal(resDocsResume.exitCode, 0);
  const docsData = JSON.parse(resDocsResume.stdout);
  assert.equal(docsData.task.node, "spec");
  assert.equal(docsData.task.status, "running");
  assert.equal(docsData.task.spec_attempts, 0);
});

test("CLI run-queue --once reports queue statistics and dependencies", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "DEP-1", "--json"]);
  await host.harness.runCli([
    "enqueue",
    "TASK-MAIN",
    "--depends-on",
    "DEP-1",
    "--json",
  ]);

  const res = await host.harness.runCli(["run-queue", "--once", "--json"]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.queuedCount, 2);
  // DEP-1 has no dependencies so readyCount = 1, TASK-MAIN depends on DEP-1 which is queued (not done)
  assert.equal(data.readyCount, 1);
});

test("Strict workGraph mode blocks direct delegate, merge, release", async () => {
  const host = await hostWith({ workGraph: "strict" });

  // 1. Direct delegate of un-enqueued task fails with graph-required
  const resDelUnk = await host.harness.runCli([
    "delegate",
    "UNENQUEUED-1",
    "--level",
    "simple",
    "--json",
  ]);
  assert.equal(resDelUnk.exitCode, 1);
  assert.equal(JSON.parse(resDelUnk.stdout).error.code, "graph-required");

  // 2. Direct delegate of active queued task fails with graph-managed
  await host.harness.runCli(["enqueue", "PLUG-220", "--json"]);
  const resDelActive = await host.harness.runCli([
    "delegate",
    "PLUG-220",
    "--level",
    "simple",
    "--json",
  ]);
  assert.equal(resDelActive.exitCode, 1);
  assert.equal(JSON.parse(resDelActive.stdout).error.code, "graph-managed");
  assert.match(
    JSON.parse(resDelActive.stdout).error.message,
    /управляется графом/,
  );

  // 3. Direct merge of un-enqueued task fails with graph-required
  const resMerge = await host.harness.runCli([
    "merge",
    "UNENQUEUED-2",
    "--json",
  ]);
  assert.equal(resMerge.exitCode, 1);
  assert.equal(JSON.parse(resMerge.stdout).error.code, "graph-required");

  // 4. Direct release of un-enqueued task fails with graph-required
  const resRelease = await host.harness.runCli([
    "release",
    "UNENQUEUED-3",
    "--json",
  ]);
  assert.equal(resRelease.exitCode, 1);
  assert.equal(JSON.parse(resRelease.stdout).error.code, "graph-required");
});

test("When workGraph is off, queue commands reject with graph-disabled", async () => {
  const host = await hostWith({ workGraph: "off" });
  const res = await host.harness.runCli(["enqueue", "PLUG-230", "--json"]);
  assert.equal(res.exitCode, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "graph-disabled");
});

test("Archive tags create true git refs refs/tags/archive/<KEY>-... in real repository", async () => {
  const originDir = makeTempDir("real-git-origin-");
  const repoDir = makeTempDir("real-git-repo-");
  const cmd = createCmd();
  await cmd.run("git", ["init", "--bare", originDir]);
  await cmd.run("git", ["init", repoDir]);
  await cmd.run("git", ["-C", repoDir, "config", "user.name", "Tester"]);
  await cmd.run("git", ["-C", repoDir, "config", "user.email", "tester@test.com"]);
  await cmd.run("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "init"]);
  await cmd.run("git", ["-C", repoDir, "branch", "-M", "main"]);
  await cmd.run("git", ["-C", repoDir, "remote", "add", "origin", originDir]);
  await cmd.run("git", ["-C", repoDir, "push", "-u", "origin", "main"]);
  await cmd.run("git", ["-C", repoDir, "checkout", "-b", "bb/plug-real-branch"]);
  await cmd.run("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "feature-work"]);
  await cmd.run("git", ["-C", repoDir, "checkout", "main"]);

  // Force-reset archiving
  const resReset = await checkAndPrepareTaskBranch(
    cmd,
    repoDir,
    "bb/plug-real-branch",
    "PLUG-REAL",
    "main",
    true,
  );
  assert.equal(resReset.ok, true);
  assert.equal(resReset.action, "force-reset-archived");

  // Verify true refs with git for-each-ref
  const refsReset = await cmd.run("git", ["-C", repoDir, "for-each-ref", "--format=%(refname)"]);
  const allRefsReset = refsReset.stdout.split("\n").filter(Boolean);
  const foundResetTag = allRefsReset.find((r) => r.startsWith("refs/tags/archive/PLUG-REAL-force-reset-"));
  assert.ok(foundResetTag, `must have true ref refs/tags/archive/PLUG-REAL-force-reset-...; found: ${allRefsReset.join(", ")}`);
  assert.ok(!allRefsReset.some((r) => r.includes("refs/tags/refs/tags/")), "must NOT have duplicated refs/tags/ prefix");

  // Dequeue archiving
  await cmd.run("git", ["-C", repoDir, "checkout", "-b", "bb/plug-real-dequeue"]);
  await cmd.run("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "dequeue-work"]);
  await cmd.run("git", ["-C", repoDir, "checkout", "main"]);
  await archiveAndCleanupTaskBranch(cmd, repoDir, "bb/plug-real-dequeue", "PLUG-REAL");

  const refsDequeue = await cmd.run("git", ["-C", repoDir, "for-each-ref", "--format=%(refname)"]);
  const allRefsDequeue = refsDequeue.stdout.split("\n").filter(Boolean);
  const foundCancelTag = allRefsDequeue.find((r) => r.startsWith("refs/tags/archive/PLUG-REAL-cancelled-"));
  assert.ok(foundCancelTag, `must have true ref refs/tags/archive/PLUG-REAL-cancelled-...; found: ${allRefsDequeue.join(", ")}`);
  assert.ok(!allRefsDequeue.some((r) => r.includes("refs/tags/refs/tags/")), "must NOT have duplicated refs/tags/ prefix");
});

test("Git network/remote errors during branch check throw git-failed", async () => {
  const fake = fakeCmd((file, args) => {
    const k = args.join(" ");
    if (k.includes("ls-remote")) {
      return { exitCode: 128, stdout: "", stderr: "fatal: remote origin unreachable" };
    }
    return undefined;
  });

  await assert.rejects(
    async () => {
      await checkAndPrepareTaskBranch(
        fake.cmd,
        "/tmp/fake-repo",
        "bb/test-err",
        "PLUG-ERR",
        "main",
        false,
      );
    },
    (err: any) => err.code === "git-failed" && /remote origin unreachable/.test(err.message),
  );
});

test("Squash-merged PR without commit in merge-base is verified via PR state and deleted", async () => {
  const prHeadSha = "deadbeef1234567890abcdef1234567890abcdef";
  const fake = fakeCmd((file, args) => {
    const k = `${file} ${args.join(" ")}`;
    if (k.includes("rev-parse --verify refs/heads/bb/squash-branch")) {
      return ok(prHeadSha);
    }
    if (k.includes("ls-remote")) {
      return ok("");
    }
    if (k.includes("merge-base --is-ancestor deadbeef origin/main")) {
      // Squash merge: commit is NOT an ancestor of origin/main
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (k.includes("gh pr list")) {
      return ok(
        JSON.stringify([
          {
            number: 42,
            state: "MERGED",
            headRefOid: prHeadSha,
          },
        ]),
      );
    }
    return undefined;
  });

  const res = await checkAndPrepareTaskBranch(
    fake.cmd,
    "/tmp/fake-repo",
    "bb/squash-branch",
    "PLUG-SQ",
    "main",
    false,
  );
  assert.equal(res.ok, true);
  assert.equal(res.action, "deleted-merged");

  // But if extra commit was pushed after PR was merged -> merge is NOT confirmed
  const fakeExtra = fakeCmd((file, args) => {
    const k = `${file} ${args.join(" ")}`;
    if (k.includes("rev-parse --verify refs/heads/bb/squash-branch")) {
      return ok("newcommit9999");
    }
    if (k.includes("ls-remote")) return ok("");
    if (k.includes("merge-base --is-ancestor newcommit9999 origin/main")) return { exitCode: 1, stdout: "", stderr: "" };
    if (k.includes("gh pr list")) {
      return ok(
        JSON.stringify([
          {
            number: 42,
            state: "MERGED",
            headRefOid: prHeadSha, // older sha than newcommit9999
          },
        ]),
      );
    }
    if (k.includes("merge-base --is-ancestor newcommit9999 deadbeef")) {
      // new commit is NOT ancestor of PR head
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return undefined;
  });

  await assert.rejects(
    async () => {
      await checkAndPrepareTaskBranch(
        fakeExtra.cmd,
        "/tmp/fake-repo",
        "bb/squash-branch",
        "PLUG-SQ",
        "main",
        false,
      );
    },
    (err: any) => err.code === "unmerged-branch-exists",
  );
});

test("--acceptance resolves relative file against caller cwd and fails on missing path", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  const testDir = makeTempDir("acc-cwd-");
  const accFile = path.join(testDir, "contract.md");
  writeFileSync(accFile, "# Acceptance Criteria\nAll tests pass.");

  // Missing path fails with acceptance-missing
  const resMissing = await host.harness.runCli([
    "enqueue",
    "ACC-MISS",
    "--route",
    "fix",
    "--acceptance",
    "./nonexistent-contract.md",
    "--json",
  ], { cwd: testDir });
  assert.equal(resMissing.exitCode, 1);
  assert.equal(JSON.parse(resMissing.stdout).error.code, "acceptance-missing");
  assert.match(JSON.parse(resMissing.stdout).error.message, /nonexistent-contract\.md/);

  // Existing relative path resolves correctly
  const resOk = await host.harness.runCli([
    "enqueue",
    "ACC-OK",
    "--route",
    "fix",
    "--acceptance",
    "./contract.md",
    "--json",
  ], { cwd: testDir });
  assert.equal(resOk.exitCode, 0);
  const task = JSON.parse(resOk.stdout).task;
  const payload = JSON.parse(task.payload);
  assert.match(payload.acceptance_text, /All tests pass/);
});

test("Owner-only CLI commands reject caller with threadId in ctx", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "OWN-1", "--route", "feature", "--json"]);

  // 1. approve
  const resApprove = await host.harness.runCli(["approve", "OWN-1", "--json"], {
    threadId: "thr_agent",
  });
  assert.equal(resApprove.exitCode, 1);
  assert.equal(JSON.parse(resApprove.stdout).error.code, "permission-denied");

  // 2. defer
  const resDefer = await host.harness.runCli(["defer", "OWN-1", "--reason", "r", "--json"], {
    threadId: "thr_agent",
  });
  assert.equal(resDefer.exitCode, 1);
  assert.equal(JSON.parse(resDefer.stdout).error.code, "permission-denied");

  // 3. dequeue
  const resDequeue = await host.harness.runCli(["dequeue", "OWN-1", "--reason", "r", "--json"], {
    threadId: "thr_agent",
  });
  assert.equal(resDequeue.exitCode, 1);
  assert.equal(JSON.parse(resDequeue.stdout).error.code, "permission-denied");

  // 4. enqueue --mode
  const resMode = await host.harness.runCli(["enqueue", "OWN-MODE", "--mode", "manual", "--json"], {
    threadId: "thr_agent",
  });
  assert.equal(resMode.exitCode, 1);
  assert.equal(JSON.parse(resMode.stdout).error.code, "permission-denied");

  // 5. enqueue --acceptance
  const resAcc = await host.harness.runCli(["enqueue", "OWN-ACC", "--acceptance", "text", "--json"], {
    threadId: "thr_agent",
  });
  assert.equal(resAcc.exitCode, 1);
  assert.equal(JSON.parse(resAcc.stdout).error.code, "permission-denied");
});

test("Repeat defer on already deferred task rejects with invalid-status", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "DEF-REP", "--json"]);
  const res1 = await host.harness.runCli(["defer", "DEF-REP", "--reason", "hold1", "--json"]);
  assert.equal(res1.exitCode, 0);

  const res2 = await host.harness.runCli(["defer", "DEF-REP", "--reason", "hold2", "--json"]);
  assert.equal(res2.exitCode, 1);
  assert.equal(JSON.parse(res2.stdout).error.code, "invalid-status");
  assert.match(JSON.parse(res2.stdout).error.message, /уже отложена/);
});

test("reject requires --reason argument", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  await host.harness.runCli(["enqueue", "REJ-NOREASON", "--json"]);
  const res = await host.harness.runCli(["reject", "REJ-NOREASON", "--json"]);
  assert.equal(res.exitCode, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "missing-reason");
});

test("Blocker 1: commitAcceptanceContract failure stalls task without fake sha", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const { cmd } = fakeCmd((file, args) => {
    if (file === "git" && args[0] === "hash-object") {
      return { exitCode: 1, stdout: "", stderr: "fatal: git error" };
    }
    return undefined;
  });
  const store = new DelegationStore(host.bb.storage.database());
  store.insertTask({
    taskKey: "FAIL-ACC",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
    payload: JSON.stringify({ acceptance_text: "contract text" }),
  });
  await runRunQueue({ store, workGraphMode: "strict", cmd });
  const t = store.getTask("FAIL-ACC")!;
  assert.equal(t.status, "stalled");
  const transitions = store.listTransitions("FAIL-ACC");
  const lastTr = transitions[transitions.length - 1];
  assert.match(lastTr.reason, /git-failed/);
  assert.equal(t.acceptance_sha, null);
});

test("Blocker 2: resume --target from release/stalled requires pr_closed reason", async () => {
  const host = await hostWith({ workGraph: "shadow" });
  const store = new DelegationStore(host.bb.storage.database());
  await host.harness.runCli(["enqueue", "RES-PR", "--json"]);

  // Stalled with different reason (e.g. script failure)
  store.transitionTask({
    taskKey: "RES-PR",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "release",
    toStatus: "stalled",
    actor: "test",
    reason: "release failed",
    updates: { payload: JSON.stringify({ stalled_reason: "release_failed_script" }) },
  });

  const resOther = await host.harness.runCli(["resume", "RES-PR", "--target", "code", "--json"]);
  assert.equal(resOther.exitCode, 1);
  assert.equal(JSON.parse(resOther.stdout).error.code, "target-invalid");
  assert.match(JSON.parse(resOther.stdout).error.message, /pr_closed/);

  // Stalled with pr_closed
  store.updateTask("RES-PR", {
    payload: JSON.stringify({ stalled_reason: "pr_closed" }),
  });
  const resPr = await host.harness.runCli(["resume", "RES-PR", "--target", "code", "--json"]);
  assert.equal(resPr.exitCode, 0);
  const task = store.getTask("RES-PR")!;
  assert.equal(task.node, "code");
  assert.equal(task.status, "running");
});

test("Round 2 Blocker 1: active delegation #2 prevents advancing on stale delegation #1", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();
  store.insertTask({
    taskKey: "STALE-1",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now - 5000);
  // Transition task to code
  store.transitionTask({
    taskKey: "STALE-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now: now - 4000,
  }, now - 4000);

  // Delegation 1 (finished long ago with done)
  const d1 = store.insert({
    taskKey: "STALE-1",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  store.setStatus(d1.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET created_at = ?, result_sha = ?, result_commits = ? WHERE id = ?").run(now - 5000, "sha-stale-1", 1, d1.id);

  // Delegation 2 (currently active/dispatching)
  const d2 = store.insert({
    taskKey: "STALE-1",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  host.bb.storage.database().prepare("UPDATE delegations SET created_at = ? WHERE id = ?").run(now - 1000, d2.id);

  // Run run-queue: must NOT advance code using d1's stale sha
  await runRunQueue({ store, workGraphMode: "strict" });
  const t = store.getTask("STALE-1")!;
  assert.equal(t.node, "code");
  assert.equal(t.status, "running");
  assert.equal(t.result_sha, null);
});

test("Round 2 Blocker 2: review done without verdict does not auto-OK, code done without sha does not fake sha", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  // Test A: Code done without result_sha triggers code_question_or_no_report without fake sha
  store.insertTask({
    taskKey: "NOSHA-1",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "NOSHA-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);
  const dCode = store.insert({
    taskKey: "NOSHA-1",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  // Worker finished without committing any sha
  store.setStatus(dCode.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET result_sha = NULL, result_commits = 0 WHERE id = ?").run(dCode.id);

  await runRunQueue({ store, workGraphMode: "strict" });
  const tCode = store.getTask("NOSHA-1")!;
  assert.equal(tCode.node, "code");
  assert.equal(tCode.status, "running");
  assert.equal(tCode.result_sha, null);
  const codeTr = store.listTransitions("NOSHA-1").at(-1)!;
  assert.match(codeTr.reason, /without artifact/);

  // Test B: Review done without verdict does not auto-OK
  store.insertTask({
    taskKey: "NOVERD-1",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "NOVERD-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "review",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);
  const dRev = store.insert({
    taskKey: "NOVERD-1",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review",
    preset: "review",
    provider: "opencode",
  });
  // Reviewer finished without JSON verdict line
  store.setStatus(dRev.id, "done");

  await runRunQueue({ store, workGraphMode: "strict" });
  const tRev = store.getTask("NOVERD-1")!;
  assert.equal(tRev.node, "review");
  assert.equal(tRev.status, "running");
  assert.notEqual(tRev.node, "release");
});

test("Round 2 Blocker 3: stalled delegation on checks/release does not spam transitions", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "NOFAIL-1",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "NOFAIL-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "release",
    toStatus: "running",
    actor: "run-queue",
    reason: "to-release",
    now,
  }, now);

  const d = store.insert({
    taskKey: "NOFAIL-1",
    coordinatorThreadId: "thr_coord",
    level: "release",
    route: "release",
    preset: "release",
    provider: "opencode",
  });
  store.setStatus(d.id, "stalled");

  const countBefore = store.listTransitions("NOFAIL-1").length;
  await runRunQueue({ store, workGraphMode: "strict" });
  const countAfter = store.listTransitions("NOFAIL-1").length;
  // Should NOT write any dummy design_failed transition
  assert.equal(countAfter, countBefore);
});

test("Round 3 Blocker 2 & Non-blockers 6-7: fallback verdict parsing with thread output and JSON fields", async () => {
  const customCli: BbCli = {
    run: async (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("tasks show")) {
        // Return comments without verdict to trigger fallback to thread output
        return ok(
          JSON.stringify({
            comments: [
              {
                kind: "agent",
                threadId: "thr_rev_1",
                body: "Running review checks in progress...",
              },
            ],
          }),
        );
      }
      if (key.includes("thread output thr_rev_1")) {
        // Return JSON verdict in thread output with target: design and formatted JSON
        return ok(
          JSON.stringify({
            output: 'Review finished with changes needed:\n{ "verdict": "CHANGES", "blockers": 2, "target": "design" }\nDone.',
          }),
        );
      }
      return ok();
    },
  };

  const host = await hostWith({ workGraph: "strict" }, customCli);
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "VERD-FALLBACK",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "VERD-FALLBACK",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "design_check",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);

  const d = store.insert({
    taskKey: "VERD-FALLBACK",
    coordinatorThreadId: "thr_coord",
    level: "architect",
    route: "feature",
    preset: "architect",
    provider: "opencode",
  });
  store.setStatus(d.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run("thr_rev_1", d.id);

  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli });
  const t = store.getTask("VERD-FALLBACK")!;
  // target: "design" routes CHANGES to design node
  assert.equal(t.node, "design");
  assert.equal(t.status, "running");
});

test("Round 3 Blocker 3 & 4: no-verdict and code no-sha transitions are nudged once and not spammed", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "NUDGE-ONCE",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "NUDGE-ONCE",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);

  const d = store.insert({
    taskKey: "NUDGE-ONCE",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  store.setStatus(d.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET result_sha = NULL, result_commits = 0 WHERE id = ?").run(d.id);

  // Tick 1: should record 1 transition for code_question_or_no_report
  await runRunQueue({ store, workGraphMode: "strict" });
  const count1 = store.listTransitions("NUDGE-ONCE").length;
  assert.ok(count1 > 1); // start transition + code_question transition

  // Tick 2: delegation is already nudged, must NOT write duplicate self-transitions
  await runRunQueue({ store, workGraphMode: "strict" });
  const count2 = store.listTransitions("NUDGE-ONCE").length;
  assert.equal(count2, count1, "Repeated tick must not spam self-transitions");
});

test("Round 3 Blocker 5: resume from stalled does not immediately re-stall on next tick", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "RESUME-STALL",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now - 5000);
  store.transitionTask({
    taskKey: "RESUME-STALL",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now: now - 4000,
  }, now - 4000);

  // Delegation fails
  const d = store.insert({
    taskKey: "RESUME-STALL",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  store.setStatus(d.id, "stalled");

  // Tick 1: task transitions to stalled because of failed delegation
  await runRunQueue({ store, workGraphMode: "strict" });
  let t = store.getTask("RESUME-STALL")!;
  assert.equal(t.status, "stalled");

  // User resumes the task back to running
  await runResume("RESUME-STALL", undefined, {
    store,
    ctx: { cwd: "/tmp/fake-repo" } as any,
    workGraphMode: "strict",
    now: () => now,
  });
  t = store.getTask("RESUME-STALL")!;
  assert.equal(t.status, "running");

  // Tick 2: runRunQueue must NOT immediately re-stall from the old delegation!
  await runRunQueue({ store, workGraphMode: "strict" });
  t = store.getTask("RESUME-STALL")!;
  assert.equal(t.status, "running", "Task should remain running after resume, not re-stall");
});

test("Round 4 Blocker 1: review done without verdict receives nudge, and late verdict response advances task", async () => {
  let threadOutput = "";
  const customCli: BbCli = {
    run: async (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("tasks show")) {
        return ok(JSON.stringify({ comments: [] }));
      }
      if (key.includes("thread output thr_rev_late")) {
        return ok(JSON.stringify({ output: threadOutput }));
      }
      return ok();
    },
  };

  const host = await hostWith({ workGraph: "strict" }, customCli);
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "LATE-VERD",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "LATE-VERD",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "review",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);

  const d = store.insert({
    taskKey: "LATE-VERD",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review",
    preset: "review",
    provider: "opencode",
  });
  store.setStatus(d.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run("thr_rev_late", d.id);

  // Tick 1: reviewer finished without verdict -> nudge transition, stays in review
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli });
  let t = store.getTask("LATE-VERD")!;
  assert.equal(t.node, "review");
  assert.equal(t.status, "running");

  // Reviewer now replies with verdict OK
  threadOutput = 'Completed review successfully:\n{ "verdict": "OK", "blockers": 0 }\nAll tests pass.';

  // Tick 2: runRunQueue must read late verdict and advance task to release
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli });
  t = store.getTask("LATE-VERD")!;
  assert.equal(t.node, "release");
  assert.equal(t.status, "running");
});

test("Round 4 Blocker 2: failEvent triggers for quota and cancelled delegations", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  // Test A: Quota delegation
  store.insertTask({
    taskKey: "QUOTA-TASK",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "QUOTA-TASK",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);
  const dQuota = store.insert({
    taskKey: "QUOTA-TASK",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  store.setStatus(dQuota.id, "quota");

  await runRunQueue({ store, workGraphMode: "strict" });
  const tQuota = store.getTask("QUOTA-TASK")!;
  assert.equal(tQuota.status, "stalled");

  // Test B: Cancelled delegation
  store.insertTask({
    taskKey: "CANCEL-TASK",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  }, now);
  store.transitionTask({
    taskKey: "CANCEL-TASK",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);
  const dCancel = store.insert({
    taskKey: "CANCEL-TASK",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "opencode",
  });
  store.setStatus(dCancel.id, "cancelled");

  await runRunQueue({ store, workGraphMode: "strict" });
  const tCancel = store.getTask("CANCEL-TASK")!;
  assert.equal(tCancel.status, "stalled");
});

test("Round 4 Blocker 3: design node extracts architect report and commits acceptance contract; missing report nudges", async () => {
  let architectReport = "";
  const customCli: BbCli = {
    run: async (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("tasks show")) {
        return ok(JSON.stringify({ comments: [] }));
      }
      if (key.includes("thread output thr_arch_1")) {
        return ok(JSON.stringify({ output: architectReport }));
      }
      return ok();
    },
  };

  const { cmd } = fakeCmd();
  const host = await hostWith({ workGraph: "strict" }, customCli, cmd);
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  store.insertTask({
    taskKey: "ARCH-REPORT",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    branch: "bb/ARCH-REPORT-feature",
  }, now);
  store.transitionTask({
    taskKey: "ARCH-REPORT",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "design",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);

  const d = store.insert({
    taskKey: "ARCH-REPORT",
    coordinatorThreadId: "thr_coord",
    level: "architect",
    route: "feature",
    preset: "architect",
    provider: "opencode",
  });
  store.setStatus(d.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run("thr_arch_1", d.id);

  // Case A: done without report -> triggers design_question_or_no_report
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli, cmd });
  let t = store.getTask("ARCH-REPORT")!;
  assert.equal(t.node, "design");
  assert.equal(t.status, "running");
  const tr = store.listTransitions("ARCH-REPORT").at(-1)!;
  assert.match(tr.reason, /question without report/);

  // Case B: architect delivers report
  architectReport = "# Acceptance Contract\n\n1. Project must build\n2. Tests must pass\n";
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli, cmd });
  t = store.getTask("ARCH-REPORT")!;
  assert.equal(t.node, "spec");
  assert.equal(t.status, "running");
  assert.ok(t.acceptance_sha);
});

test("Round 5 Blocker 1: design_check preserves blockers count and prevents OK when blockers > 0", async () => {
  let threadOutput = "";
  const customCli: BbCli = {
    run: async (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("tasks show")) {
        return ok(JSON.stringify({ comments: [] }));
      }
      if (key.includes("thread output thr_arch_chk")) {
        return ok(JSON.stringify({ output: threadOutput }));
      }
      return ok();
    },
  };

  const host = await hostWith({ workGraph: "strict" }, customCli);
  const store = new DelegationStore(host.bb.storage.database());
  const now = Date.now();

  // Test A: verdict OK with blockers: 2 must NOT advance to release, but route to code (round 1)
  store.insertTask({
    taskKey: "DC-BLOCKERS",
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    payload: JSON.stringify({ spec_path: "docs/specs/dc.md", spec_sha: "dc_sha" }),
  }, now);
  store.transitionTask({
    taskKey: "DC-BLOCKERS",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "design_check",
    toStatus: "running",
    actor: "run-queue",
    reason: "start",
    now,
  }, now);

  const d1 = store.insert({
    taskKey: "DC-BLOCKERS",
    coordinatorThreadId: "thr_coord",
    level: "architect",
    route: "feature",
    preset: "architect",
    provider: "opencode",
  });
  store.setStatus(d1.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run("thr_arch_chk", d1.id);

  threadOutput = 'Design check finished:\n{ "verdict": "OK", "blockers": 2 }\nNeeds fix.';
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli });

  let t = store.getTask("DC-BLOCKERS")!;
  // Must NOT be release! Must be code due to blockers > 0
  assert.equal(t.node, "code");
  assert.equal(t.status, "running");
  assert.equal(t.design_check_rounds, 1);

  // Test B: verdict OK with blockers: 0 advances to release
  store.transitionTask({
    taskKey: "DC-BLOCKERS",
    expectedNode: "code",
    expectedStatus: "running",
    toNode: "design_check",
    toStatus: "running",
    actor: "test",
    reason: "back to design_check",
    now: Date.now(),
  }, Date.now());

  const d2 = store.insert({
    taskKey: "DC-BLOCKERS",
    coordinatorThreadId: "thr_coord",
    level: "architect",
    route: "feature",
    preset: "architect",
    provider: "opencode",
  });
  store.setStatus(d2.id, "done");
  host.bb.storage.database().prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run("thr_arch_chk", d2.id);

  threadOutput = 'Design check finished:\n{ "verdict": "OK", "blockers": 0 }\nAll clean.';
  await runRunQueue({ store, workGraphMode: "strict", bbCli: customCli });

  t = store.getTask("DC-BLOCKERS")!;
  assert.equal(t.node, "release");
  assert.equal(t.status, "running");
});

test("§34.3 (ADR-0037): buildChecksEnvironment allows only whitelisted env vars and rejects secret keys in extraEnvVars", () => {
  const fakeEnv = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    USER: "alice",
    SECRET_TOKEN: "super-secret-123",
    AWS_SECRET_KEY: "secret-key",
    CI: "true",
  };

  const clean = buildChecksEnvironment(["APP_PORT", "DATABASE_URL"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any);
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.HOME, "/home/user");
  assert.equal(clean.CI, "true");
  assert.equal(clean.SECRET_TOKEN, undefined);
  assert.equal(clean.AWS_SECRET_KEY, undefined);

  // Forbidden extra env vars
  assert.throws(
    () => buildChecksEnvironment(["GITHUB_TOKEN"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any),
    (e: any) => e.code === "checks-invalid-env" && e.message.includes("TOKEN"),
  );
  assert.throws(
    () => buildChecksEnvironment(["AWS_KEY"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any),
    (e: any) => e.code === "checks-invalid-env" && e.message.includes("KEY"),
  );
  assert.throws(
    () => buildChecksEnvironment(["DB_PASSWORD"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any),
    (e: any) => e.code === "checks-invalid-env" && e.message.includes("PASSWORD"),
  );
  assert.throws(
    () => buildChecksEnvironment(["APP_SECRET"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any),
    (e: any) => e.code === "checks-invalid-env" && e.message.includes("SECRET"),
  );
  assert.throws(
    () => buildChecksEnvironment(["USER_CREDENTIAL"], DEFAULT_ALLOWED_ENV_VARS, fakeEnv as any),
    (e: any) => e.code === "checks-invalid-env" && e.message.includes("CREDENTIAL"),
  );
});

test("§34.4 (ADR-0037): Queue stall alarm sets node_alarm_at on enqueue and triggers alarm in run-queue", async () => {
  const host = createFakePluginHost();
  const db = host.bb.storage.database();
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  const t0 = 1000000;
  const enq = await runEnqueue(
    { taskKey: "STALL-1", route: "research", level: "research", dependsOn: "BLOCKER-1" },
    {
      store,
      ctx: { projectId: "p1" },
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "STALL-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      repoRoot: "/fake/repo",
      now: () => t0,
    },
  );
  assert.equal(enq.ok, true);
  const t = store.getTask("STALL-1")!;
  assert.equal(t.status, "queued");
  assert.equal(t.node_alarm_at, t0 + 30 * 60_000);

  // Fast-forward time past alarm
  const t1 = t0 + 31 * 60_000;
  await runRunQueue({ store, workGraphMode: "strict", now: () => t1, maxActiveTasks: 0 }); // 0 slots so it stays queued
  const updated = store.getTask("STALL-1")!;
  assert.equal(updated.status, "queued");
  const p = JSON.parse(updated.payload!);
  assert.equal(p.queued_stalled, true);

  const events = store.listEvents("task.alarm_triggered");
  assert.ok(events.some((e) => e.payload?.includes("queued-stalled") && e.payload?.includes("STALL-1")));
});

test("§34.5 (ADR-0037): TDD Fail-First Verification detects vacuous contracts", async () => {
  const taskVacuous: any = {
    task_key: "VAC-1",
    payload: JSON.stringify({ mock_acceptance_vacuous: true }),
  };
  const resVac = await runTddFailFirstVerification({}, taskVacuous, "sha1");
  assert.equal(resVac.failedAsExpected, false);
  assert.ok(resVac.output?.includes("acceptance-contract-vacuous"));

  const taskRed: any = {
    task_key: "RED-1",
    payload: JSON.stringify({ mock_acceptance_red: true }),
  };
  const resRed = await runTddFailFirstVerification({}, taskRed, "sha1");
  assert.equal(resRed.failedAsExpected, true);
});

test("§34.6 (ADR-0037): formatDesignCheckPacket creates structured markdown", () => {
  const packet = formatDesignCheckPacket({
    taskKey: "ARCH-1",
    acceptanceText: "- Test 1\n- Test 2",
    netDiff: "+ line added",
    checksRunJson: '{"exitCode":0}',
    reviewVerdict: "OK",
  });
  assert.ok(packet.includes("ARCH-1"));
  assert.ok(packet.includes("## 1. Договор приёмки"));
  assert.ok(packet.includes("## 2. Нетто-дифф реализации"));
  assert.ok(packet.includes("## 3. Протокол машинных проверок"));
  assert.ok(packet.includes("## 4. Отчёт код-ревью"));
  assert.ok(packet.includes('{"verdict":"OK"|"CHANGES"'));
});

test("§34.5 (ADR-0037): Rule 81 end-to-end via runRunQueue on spec_review with vacuous contract", async () => {
  const host = createFakePluginHost();
  const db = host.bb.storage.database();
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  await runEnqueue(
    { taskKey: "FEAT-VAC-1", route: "feature" },
    {
      store,
      ctx: { projectId: "p1" },
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "FEAT-VAC-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      repoRoot: "/fake/repo",
    },
  );
  store.transitionTask({
    taskKey: "FEAT-VAC-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "spec_review",
    toStatus: "running",
    actor: "test",
    reason: "test jump to spec_review",
    updates: { acceptance_sha: "acc-sha-123" },
  });

  const del = store.insert({
    taskKey: "FEAT-VAC-1",
    projectId: "p1",
    coordinatorThreadId: "coord-1",
    level: "review",
    route: "review-route",
    preset: "p-review",
    provider: "test-prov",
    round: 1,
  });
  store.setStatus(del.id, "done");
  store.updateTask("FEAT-VAC-1", {
    payload: JSON.stringify({
      spec_review_verdict: "OK",
      spec_review_blockers: 0,
    }),
  });

  let tddCalls = 0;
  // 1st time: TDD verification detects vacuous contract -> Rule 81 returns to design
  await runRunQueue({
    store,
    workGraphMode: "strict",
    policy: { version: 1, levels: {}, routes: {}, maxReviewRounds: 3 },
    runTddCheck: async () => {
      tddCalls++;
      return { ok: true, failedAsExpected: false, output: "acceptance-contract-vacuous" };
    },
  });

  assert.equal(tddCalls, 1);
  const taskAfterRule81 = store.getTask("FEAT-VAC-1")!;
  assert.equal(taskAfterRule81.node, "design");
  assert.equal(taskAfterRule81.status, "running");
  assert.equal(taskAfterRule81.design_check_rounds, 1);

  // Advance design -> spec -> spec_review again with design_check_rounds: 2
  store.updateTask("FEAT-VAC-1", {
    design_check_rounds: 2,
    payload: JSON.stringify({
      spec_review_verdict: "OK",
      spec_review_blockers: 0,
    }),
  });
  store.transitionTask({
    taskKey: "FEAT-VAC-1",
    expectedNode: "design",
    expectedStatus: "running",
    toNode: "spec_review",
    toStatus: "running",
    actor: "test",
    reason: "fast forward to spec_review round 3",
  });

  // 2nd time: reaches ceiling design_check_rounds = 3 -> transitions to blocked
  await runRunQueue({
    store,
    workGraphMode: "strict",
    policy: { version: 1, levels: {}, routes: {}, maxReviewRounds: 3 },
    runTddCheck: async () => ({ ok: true, failedAsExpected: false, output: "acceptance-contract-vacuous" }),
  });

  const taskBlocked = store.getTask("FEAT-VAC-1")!;
  assert.equal(taskBlocked.status, "blocked");
  assert.equal(taskBlocked.design_check_rounds, 3);
});

test("§34.5 (ADR-0037): Rule 82 end-to-end via runRunQueue on fix route and owner_gate handling", async () => {
  const host = createFakePluginHost();
  const db = host.bb.storage.database();
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // 1. Enqueue in manual mode with a mock cmd that simulates branch creation
  const mockCmd = {
    run: async (cmd: string, args: string[]) => ({
      exitCode: 0,
      stdout: "1234567\n",
      stderr: "",
    }),
  } as any;

  await runEnqueue(
    { taskKey: "FIX-VAC-1", route: "fix", mode: "manual", acceptance: "- initial vacuous acceptance" },
    {
      store,
      ctx: { projectId: "p1" },
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "FIX-VAC-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      cmd: mockCmd,
      repoRoot: "/fake/repo",
    },
  );

  const initialTask = store.getTask("FIX-VAC-1")!;
  assert.equal(initialTask.status, "queued");

  // 2. runRunQueue takes task, runs TDD check, detects vacuous contract -> triggers Rule 82
  await runRunQueue({
    store,
    workGraphMode: "strict",
    cmd: mockCmd,
    repoRoot: "/fake/repo",
    runTddCheck: async () => ({ ok: true, failedAsExpected: false, output: "acceptance-contract-vacuous" }),
  });

  const taskAfterRule82 = store.getTask("FIX-VAC-1")!;
  assert.equal(taskAfterRule82.node, "owner_gate");
  assert.equal(taskAfterRule82.status, "waiting_approval");
  assert.equal(taskAfterRule82.check_attempts, 1);
  const p1 = JSON.parse(taskAfterRule82.payload!);
  assert.equal(p1.vacuous_contract, true);
  assert.equal(p1.gate_stage, "pre_code");

  // 3. runApprove while vacuous_contract is true must throw
  await assert.rejects(
    async () => runApprove("FIX-VAC-1", "approve anyway", { store, ctx: { projectId: "p1" }, workGraphMode: "strict" }),
    (e: any) => e.code === "acceptance-contract-vacuous",
  );

  // 4. Update acceptance via runEnqueue: still vacuous -> triggers Rule 82 on owner_gate, attempts = 2
  await runEnqueue(
    { taskKey: "FIX-VAC-1", acceptance: "- second try still vacuous" },
    {
      store,
      ctx: { projectId: "p1" },
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "FIX-VAC-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      cmd: mockCmd,
      repoRoot: "/fake/repo",
      runTddCheck: async () => ({ ok: true, failedAsExpected: false }),
    },
  );
  const taskSecondVac = store.getTask("FIX-VAC-1")!;
  assert.equal(taskSecondVac.node, "owner_gate");
  assert.equal(taskSecondVac.status, "waiting_approval");
  assert.equal(taskSecondVac.check_attempts, 2);
  const p2 = JSON.parse(taskSecondVac.payload!);
  assert.equal(p2.vacuous_contract, true);

  // 5. Update acceptance with failing tests (failedAsExpected: true) -> clears vacuous_contract
  await runEnqueue(
    { taskKey: "FIX-VAC-1", acceptance: "- proper failing tests" },
    {
      store,
      ctx: { projectId: "p1" },
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "FIX-VAC-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      cmd: mockCmd,
      repoRoot: "/fake/repo",
      runTddCheck: async () => ({ ok: true, failedAsExpected: true, output: "tests failed as expected" }),
    },
  );
  const taskFixed = store.getTask("FIX-VAC-1")!;
  assert.equal(taskFixed.node, "owner_gate");
  assert.equal(taskFixed.status, "waiting_approval");
  const p3 = JSON.parse(taskFixed.payload!);
  assert.equal(p3.vacuous_contract, undefined);

  // 6. Now runApprove succeeds and moves to code
  const approved = await runApprove("FIX-VAC-1", "approved", {
    store,
    ctx: { projectId: "p1" },
    workGraphMode: "strict",
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.task.node, "code");
  assert.equal(approved.task.status, "running");
});

test("§34.3 & §34.4 (ADR-0037): parsePolicy parses checks config and queueStallMinutes bounds", () => {
  const pValid = parsePolicy(JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    timing: { queueStallMinutes: 120 },
    checks: {
      timeout_seconds: 900,
      allowedEnvVars: ["PATH", "HOME", "CUSTOM_VAR"],
      extraEnvVars: ["LOCAL_ENV"],
      commands: ["npm test", "npm run lint"],
    },
    levels: { dev: { role: "executor", chain: ["r1"] } },
    routes: { r1: { preset: "p1", provider: "agy" } },
  }));
  assert.equal(pValid.errors.length, 0);
  assert.equal(pValid.warnings.length, 0);
  assert.equal(pValid.policy?.timing?.queueStallMinutes, 120);
  assert.equal(pValid.policy?.checks?.timeout_seconds, 900);
  assert.deepEqual(pValid.policy?.checks?.commands, ["npm test", "npm run lint"]);

  const pOutOfBounds = parsePolicy(JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    timing: { queueStallMinutes: 0 },
    checks: { timeout_seconds: 10 },
    levels: { dev: { role: "executor", chain: ["r1"] } },
    routes: { r1: { preset: "p1", provider: "agy" } },
  }));
  assert.ok(pOutOfBounds.warnings.some((i) => i.path === "timing.queueStallMinutes"));
  assert.ok(pOutOfBounds.warnings.some((i) => i.path === "checks.timeout_seconds"));
});

test("§34.5 (ADR-0037): extractAcceptanceCommands extracts commands from dedicated block and ignores prose/bare runners", () => {
  const md = `---
tdd_commands:
  - npm test tests/from-frontmatter.test.ts
---

# Acceptance Contract

Критерий: после завершения правки \`npm test\` зелёный.
Также проверяется \`npm run lint\` в тексте.

## Тесты договора приёмки

\`\`\`bash
npm test tests/feature.test.ts
npm test
npm run lint
cargo test --config build.rustc-wrapper=dangerous
\`\`\`

\`\`\`python
print("hello")
\`\`\`
`;
  const commands = extractAcceptanceCommands(md);
  assert.deepEqual(commands, [
    "npm test tests/from-frontmatter.test.ts",
    "npm test tests/feature.test.ts",
  ]);
});

test("§34.5 (ADR-0037): runTddFailFirstVerification skips without acceptanceSha or executable items", async () => {
  const resNoSha = await runTddFailFirstVerification({}, { task_key: "K1" } as any, null);
  assert.equal(resNoSha.failedAsExpected, true);
  assert.ok(resNoSha.output?.includes("no acceptance sha"));

  const resNoItems = await runTddFailFirstVerification(
    { cmd: createCmd(), repoRoot: "/tmp" },
    { task_key: "K2" } as any,
    "dummy-sha",
  );
  assert.equal(resNoItems.failedAsExpected, true);
  assert.ok(resNoItems.output?.includes("no explicit acceptance test commands"));
});

test("§31.3 & §34.5 (ADR-0037): validateCheckCommand rejects script-shell and config wrapper flags", () => {
  const res1 = extractAcceptanceCommands("```bash\nnpm test --script-shell=/bin/sh tests/foo.test.ts\n```");
  assert.deepEqual(res1, []);

  const res2 = extractAcceptanceCommands("```bash\ncargo test --config build.rustc-wrapper=evil tests/foo.rs\n```");
  assert.deepEqual(res2, []);
});

test("§34.3 (ADR-0037): buildChecksEnvironment and parsePolicy reject secret tokens in allowedEnvVars", () => {
  assert.throws(
    () => buildChecksEnvironment([], ["PATH", "GITHUB_TOKEN"]),
    (e: any) => e.code === "checks-invalid-env",
  );

  const parsed = parsePolicy(JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    checks: {
      allowedEnvVars: ["PATH", "GITHUB_TOKEN"],
      extraEnvVars: ["AWS_SECRET_KEY"],
    },
    levels: { dev: { role: "executor", chain: ["r1"] } },
    routes: { r1: { preset: "p1", provider: "agy" } },
  }));
  assert.ok(parsed.warnings.some((w) => w.path === "checks.allowedEnvVars"));
  assert.ok(parsed.warnings.some((w) => w.path === "checks.extraEnvVars"));
});

test("§34.5 (ADR-0037 / Reviewer Б1-б): isTargetedCheckCommand filters bare runners via positive rule", () => {
  // Bare runners without targets/filters must be rejected
  assert.equal(isTargetedCheckCommand("npm test"), false);
  assert.equal(isTargetedCheckCommand("npm run test"), false);
  assert.equal(isTargetedCheckCommand("npm run test:unit"), false);
  assert.equal(isTargetedCheckCommand("npm test --silent"), false);
  assert.equal(isTargetedCheckCommand("pytest"), false);
  assert.equal(isTargetedCheckCommand("pytest -q"), false);
  assert.equal(isTargetedCheckCommand("cargo test"), false);
  assert.equal(isTargetedCheckCommand("cargo test --release"), false);
  assert.equal(isTargetedCheckCommand("go test"), false);
  assert.equal(isTargetedCheckCommand("go test ./..."), false);
  assert.equal(isTargetedCheckCommand("npm run lint"), false);
  assert.equal(isTargetedCheckCommand("npm run lint src/foo.ts"), false);

  // Targeted commands with file arguments or filter flags must be accepted
  assert.equal(isTargetedCheckCommand("npm test tests/fix.test.ts"), true);
  assert.equal(isTargetedCheckCommand("npm test -- tests/fix.test.ts"), true);
  assert.equal(isTargetedCheckCommand("npm test --silent tests/fix.test.ts"), true);
  assert.equal(isTargetedCheckCommand("pytest tests/test_bug.py::test_x"), true);
  assert.equal(isTargetedCheckCommand("pytest -q tests/test_bug.py"), true);
  assert.equal(isTargetedCheckCommand("pytest -k test_feature"), true);
  assert.equal(isTargetedCheckCommand("cargo test test_feature"), true);
  assert.equal(isTargetedCheckCommand("go test ./... -run TestBug"), true);
});

test("§34.5 (ADR-0037 / Reviewer Non-blocker 5): extractAcceptanceCommands parses inline array and nested subsections", () => {
  // Inline frontmatter array
  const mdInline = `---
tdd_commands: ["npm test tests/a.test.ts", "pytest -k test_b"]
---
`;
  assert.deepEqual(extractAcceptanceCommands(mdInline), [
    "npm test tests/a.test.ts",
    "pytest -k test_b",
  ]);

  // Section with ### subsection does not close the dedicated section
  const mdSubSection = `
## Тесты договора приёмки

### Модульные тесты
\`\`\`bash
npm test tests/sub.test.ts
\`\`\`

### Интеграционные тесты
\`\`\`bash
npm test tests/integration.test.ts
\`\`\`

## Описание реализации
\`\`\`bash
npm test tests/ignored.test.ts
\`\`\`
`;
  assert.deepEqual(extractAcceptanceCommands(mdSubSection), [
    "npm test tests/sub.test.ts",
    "npm test tests/integration.test.ts",
  ]);
});

test("§31.3 & §34.5 (ADR-0037 / Reviewer Non-blocker 5): validateCheckCommand allows standard config but rejects wrapper", () => {
  // Standard test runner configs are allowed
  const okConfig = validateCheckCommand("npm test -- --config vitest.config.ts");
  assert.equal(okConfig.valid, true);

  const okCustomConfig = validateCheckCommand("npm test -c jest.config.js");
  assert.equal(okCustomConfig.valid, true);

  // Dangerous configs with rustc-wrapper or runner are rejected
  const badConfig = validateCheckCommand("cargo test --config build.rustc-wrapper=evil");
  assert.equal(badConfig.valid, false);
  assert.ok(badConfig.reason?.includes("forbidden-flag"));

  const badScriptShell = validateCheckCommand("npm test --script-shell=/bin/sh");
  assert.equal(badScriptShell.valid, false);
  assert.ok(badScriptShell.reason?.includes("forbidden-flag"));
});

test("§34.5 (ADR-0037 / Reviewer Б1-в): executeChecks prioritizes overrideCommands and enforces acceptance contract on post-code checks", async () => {
  const executed: string[] = [];
  const fakeCmd: CmdRunner = {
    run: async (bin, args) => {
      executed.push([bin, ...args].join(" "));
      return { exitCode: 0, stdout: "pass", stderr: "" };
    },
  };

  // 1. overrideCommands takes highest priority, ignoring payload.checks_commands
  const taskWithChecks: any = {
    task_key: "TEST-1",
    payload: JSON.stringify({
      checks_commands: ["npm run lint"],
    }),
  };
  await executeChecks(
    { cmd: fakeCmd, repoRoot: "/tmp" },
    taskWithChecks,
    ["npm test", "npm run lint"],
    undefined,
    ["npm test tests/override.test.ts"],
  );
  assert.equal(executed.length, 1);
  assert.ok(executed[0].includes("tests/override.test.ts"));

  // 2. Normal post-code checks fails if acceptance test file was not created
  executed.length = 0;
  const tmpRepo = makeTempDir("bb-checks-test-");
  const taskWithMissingTdd: any = {
    task_key: "TEST-2",
    payload: JSON.stringify({
      tdd_commands: ["npm test tests/missing.test.ts"],
      checks_commands: ["npm test tests/real-check.test.ts"],
    }),
  };
  const failRes = await executeChecks(
    { cmd: fakeCmd, repoRoot: tmpRepo },
    taskWithMissingTdd,
    ["npm test"],
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert.ok(
    failRes.output?.includes(
      'acceptance test file "tests/missing.test.ts" was not created by executor',
    ),
  );

  // 3. Normal post-code checks executes both checks_commands and tdd_commands when test file exists
  const testsDir = path.join(tmpRepo, "tests");
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, "missing.test.ts"), "");
  executed.length = 0;
  const passRes = await executeChecks(
    { cmd: fakeCmd, repoRoot: tmpRepo },
    taskWithMissingTdd,
    ["npm test"],
  );
  assert.equal(passRes.ok, true);
  assert.equal(executed.length, 2);
  assert.ok(executed[0].includes("tests/real-check.test.ts"));
  assert.ok(executed[1].includes("tests/missing.test.ts"));
});

test("§34.5 (ADR-0037 / Reviewer Б1-а): runTddFailFirstVerification skips check when test file is new (does not exist on base commit)", async () => {
  const tmpRepo = makeTempDir("bb-tdd-repo-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });
    writeFileSync(path.join(tmpRepo, "README.md"), "# Repo\n");
    await cmd.run("git", ["add", "README.md"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "initial commit"], { cwd: tmpRepo });

    const normKey = "TDD-NEW";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    const fs = await import("node:fs");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
npm test tests/new-feature.test.js
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "acceptance contract"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // On accSha, tests/new-feature.test.js does NOT exist.
    // Prior behavior was: notRun: true -> stalled!
    // New behavior: failedAsExpected: true, output notes skipped new test file!
    const res = await runTddFailFirstVerification(
      { cmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
    );
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, true);
    assert.equal(res.notRun, undefined);
    assert.ok(res.output?.includes("new test file(s) to be created during code phase"));
    assert.ok(res.output?.includes("tests/new-feature.test.js"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 (ADR-0037 / Reviewer Non-blocker 1): runTddFailFirstVerification strips pytest selectors and ignores go package globs", async () => {
  const tmpRepo = makeTempDir("bb-tdd-repo-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const fs = await import("node:fs");
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "test_bug.py"), "def test_x(): pass\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test"], { cwd: tmpRepo });

    const normKey = "TDD-SEL";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
pytest tests/test_bug.py::test_x
go test ./... -run TestBug
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "contract with selectors"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // Mock runner that returns non-zero for checks so tdd verifies failedAsExpected
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        return { exitCode: 1, stdout: "tests failed as expected", stderr: "" };
      },
    };

    const res = await runTddFailFirstVerification(
      { cmd: mockCmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
      ["pytest", "go test ./..."],
    );
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, true);
    assert.equal(res.notRun, undefined);
    assert.ok(res.output?.includes("tdd fail-first verified"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 (ADR-0037 / Reviewer Б1-а): Mixed contract (new file + existing file) does not trigger acceptance_vacuous", async () => {
  const tmpRepo = makeTempDir("bb-mixed-contract-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const fs = await import("node:fs");
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.ts"), "def test_sort(): pass\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test"], { cwd: tmpRepo });

    const normKey = "TDD-MIXED";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
npm test tests/sort.test.ts
npm test tests/new-feature.test.ts
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "mixed contract"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // Mock runner where existing test passes (exit 0)
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        return { exitCode: 0, stdout: "1 passed, 1 total", stderr: "" };
      },
    };

    const res = await runTddFailFirstVerification(
      { cmd: mockCmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
      ["npm test"],
    );
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, true);
    assert.equal(res.outcome, "skipped_new_test");
    assert.ok(res.newTestFiles?.includes("tests/new-feature.test.ts"));
    assert.ok(res.output?.includes("new test file(s) to be created during code phase"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 (ADR-0037 / Reviewer Б1-а): New test case in existing file with filter matching 0 tests returns skipped_new_test", async () => {
  const tmpRepo = makeTempDir("bb-zero-tests-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const fs = await import("node:fs");
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.ts"), "def test_sort(): pass\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test"], { cwd: tmpRepo });

    const normKey = "TDD-ZERO";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
npm test -- tests/sort.test.ts --test-name-pattern=handles-empty
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "filtered test case"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // Mock runner returning 0 tests passed / no tests found
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        return { exitCode: 0, stdout: "No tests found. 0 passed, 0 total", stderr: "" };
      },
    };

    const res = await runTddFailFirstVerification(
      { cmd: mockCmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
      ["npm test"],
    );
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, true);
    assert.equal(res.outcome, "skipped_new_test");
    assert.ok(res.output?.includes("0 tests matched on base commit"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 (ADR-0037 / Reviewer Non-blockers 1, 2, 3): validateContractCommand and isTargetedCheckCommand whitelist", async () => {
  // 1. Non-blocker 1: flag arguments not treated as target
  assert.equal(isTargetedCheckCommand("npm test -- --test-concurrency 1"), false);
  assert.equal(isTargetedCheckCommand("pytest -n 4"), false);
  assert.equal(isTargetedCheckCommand("cargo test --jobs 4"), false);
  assert.equal(isTargetedCheckCommand("pytest -p no:cacheprovider"), false);

  // 2. Non-blocker 2: filter values not treated as files
  assert.equal(isTargetedCheckCommand("pytest -k test_bug"), true);

  // 3. Non-blocker 3: validateContractCommand whitelist
  const allowedApiWrapper = validateContractCommand("cargo test --test api_wrapper");
  assert.equal(allowedApiWrapper.valid, true);

  const allowedFilter = validateContractCommand("pytest -k test_bug tests/test_sort.py -v");
  assert.equal(allowedFilter.valid, true);

  const forbiddenConfig = validateContractCommand("cargo test --config build.rustflags=-Clinker=/tmp/x foo");
  assert.equal(forbiddenConfig.valid, false);
  assert.ok(forbiddenConfig.reason?.includes("forbidden-flag"));

  const forbiddenNodeOptions = validateContractCommand("npm test --node-options=--require=/tmp/x.js tests/a.test.js");
  assert.equal(forbiddenNodeOptions.valid, false);
  assert.ok(forbiddenNodeOptions.reason?.includes("forbidden-flag"));
});

test("§34.5 (ADR-0037 / Reviewer Non-blocker 4): runEnqueue updates task with acceptance_sha in store", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  store.insertTask({
    taskKey: "ENQ-1",
    projectId: "p1",
    coordinatorThreadId: "t1",
    level: "simple",
    route: "simple",
    confirmationMode: "auto",
  });
  store.updateTask("ENQ-1", {
    node: "owner_gate",
    status: "waiting_approval",
    branch: "bb/enq-1",
  });

  const cmd: CmdRunner = {
    run: async (bin, args) => {
      if (args[0] === "hash-object") return { exitCode: 0, stdout: "blob123\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "refs/heads/bb/enq-1") return { exitCode: 0, stdout: "parentSha123\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1]?.includes(":")) return { exitCode: 1, stdout: "", stderr: "" };
      if (args[0] === "read-tree") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "update-index") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "write-tree") return { exitCode: 0, stdout: "tree123\n", stderr: "" };
      if (args[0] === "commit-tree") return { exitCode: 0, stdout: "commitAccSha123\n", stderr: "" };
      if (args[0] === "update-ref") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const res = await runEnqueue(
    {
      taskKey: "ENQ-1",
      acceptance: "## Acceptance Tests\n```bash\nnpm test tests/foo.test.ts\n```",
    },
    {
      store,
      cmd,
      ctx: { caller: "owner", projectId: "p1" } as any,
      workGraphMode: "strict",
      confirmedProject: { status: "confirmed", taskKey: "ENQ-1", projectId: "p1", attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      runTddCheck: async () => ({
        ok: true,
        failedAsExpected: true,
        outcome: "red_confirmed",
        output: "failed on base",
      }),
    },
  );

  assert.equal(res.ok, true);
  const updated = store.getTask("ENQ-1");
  assert.equal(updated?.acceptance_sha, "commitAccSha123");
  assert.equal(updated?.branch, "bb/enq-1");
  const payload = JSON.parse(updated!.payload!);
  assert.equal(payload.tdd_outcome, "red_confirmed");
});

test("§34.5 (ADR-0037 / Reviewer Non-blocker 4 & 5): startQueuedTask with isOnlyAcceptanceCommit and avoids duplicate commit", async () => {
  const tmpRepo = makeTempDir("bb-acc-only-");
  const cmd = createCmd();
  await cmd.run("git", ["init"], { cwd: tmpRepo });
  await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
  await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

  // Base commit on main
  const fs = await import("node:fs");
  writeFileSync(path.join(tmpRepo, "README.md"), "# Hello\n");
  await cmd.run("git", ["add", "README.md"], { cwd: tmpRepo });
  await cmd.run("git", ["commit", "-m", "init"], { cwd: tmpRepo });
  await cmd.run("git", ["branch", "-M", "main"], { cwd: tmpRepo });

  const branch = "bb/test-only-acc";
  await cmd.run("git", ["branch", branch, "main"], { cwd: tmpRepo });

  const normKey = "TEST-ONLY-ACC";
  const content = "Kind: mechanical\nBasis: Routine test maintenance\n\n## Тесты договора приёмки\n```bash\nnpm test tests/new.test.ts\n```\n";
  const accSha1 = await commitAcceptanceContract(cmd, tmpRepo, branch, normKey, content);

  // Non-blocker 5: Calling commitAcceptanceContract again with identical content returns the same SHA without committing again!
  const accSha2 = await commitAcceptanceContract(cmd, tmpRepo, branch, normKey, content);
  assert.equal(accSha2, accSha1);

  // Set up store and task where branch contains only acceptance_sha
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.insertTask({
    taskKey: normKey,
    projectId: "p1",
    coordinatorThreadId: "t1",
    level: "simple",
    route: "simple",
    confirmationMode: "auto",
  });
  store.updateTask(normKey, {
    branch,
    acceptance_sha: accSha1,
    payload: JSON.stringify({
      acceptance_text: content,
    }),
  });

  // Call runRunQueue: startQueuedTask should recognize isOnlyAcceptanceCommit and advance task from start to code (not jump to review)
  const qRes = await runRunQueue({
    store,
    cmd,
    repoRoot: tmpRepo,
    mergeBaseBranch: "main",
    workGraphMode: "strict",
  });

  assert.equal(qRes.ok, true);
  const taskAfter = store.getTask(normKey);
  // Transitioned to running on code
  assert.equal(taskAfter?.node, "code");
  assert.equal(taskAfter?.status, "running");
  assert.equal(taskAfter?.acceptance_sha, accSha1);
});

test("§34.5 / Reviewer Б1-в-1: executeChecks runs in detached worktree at result_sha when repoRoot is on main", async () => {
  const tmpRepo = makeTempDir("bb-checks-wt-");
  const cmd = createCmd();
  await cmd.run("git", ["init"], { cwd: tmpRepo });
  await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
  await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

  // Base commit on main
  writeFileSync(path.join(tmpRepo, "README.md"), "# Main Base\n");
  await cmd.run("git", ["add", "README.md"], { cwd: tmpRepo });
  await cmd.run("git", ["commit", "-m", "initial on main"], { cwd: tmpRepo });
  await cmd.run("git", ["branch", "-M", "main"], { cwd: tmpRepo });

  // Create task branch and commit new test file
  const branch = "bb/plug-315-task-b1";
  await cmd.run("git", ["checkout", "-b", branch], { cwd: tmpRepo });
  const testsDir = path.join(tmpRepo, "tests");
  fs.mkdirSync(testsDir, { recursive: true });
  writeFileSync(path.join(testsDir, "new-feature.test.js"), "console.log('pass');\n");
  await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
  await cmd.run("git", ["commit", "-m", "executor created new test file"], { cwd: tmpRepo });
  const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
  const resultSha = rev.stdout.trim();

  // Switch repoRoot back to main where tests/new-feature.test.js does NOT exist!
  await cmd.run("git", ["checkout", "main"], { cwd: tmpRepo });
  assert.equal(fs.existsSync(path.join(tmpRepo, "tests", "new-feature.test.js")), false);

  const task: any = {
    task_key: "PLUG-B1V1",
    branch,
    payload: JSON.stringify({
      result_sha: resultSha,
      tdd_commands: ["npm test tests/new-feature.test.js"],
      checks_commands: ["npm test tests/new-feature.test.js"],
    }),
  };

  // Mock runner for npm test
  const executedCwds: string[] = [];
  const mockCmd: CmdRunner = {
    run: async (bin, args, opts) => {
      if (bin === "git") {
        return cmd.run(bin, args, opts);
      }
      executedCwds.push(opts?.cwd || "");
      return { exitCode: 0, stdout: "pass 1\n# tests 1", stderr: "" };
    },
  };

  const checkRes = await executeChecks(
    { cmd: mockCmd, repoRoot: tmpRepo },
    task,
    ["npm test"],
  );

  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.acceptanceVerified, true);
  assert.equal(executedCwds.length, 1);
  // Verify that command was executed inside detached worktree, not in tmpRepo main checkout
  assert.notEqual(executedCwds[0], tmpRepo);
  assert.ok(executedCwds[0].includes("bb-chk-PLUG-B1V1"));
  // Verify detached worktree was cleaned up
  assert.equal(fs.existsSync(executedCwds[0]), false);
});

test("§34.5 / Reviewer Б1-в-2: executeChecks fails when contract command matches 0 tests (e.g. TAP 1..0)", async () => {
  const tmpRepo = makeTempDir("bb-zero-check-");
  try {
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.js"), "def test(): pass\n");

    const task: any = {
      task_key: "PLUG-B1V2",
      payload: JSON.stringify({
        tdd_commands: ["npm test -- --test-name-pattern=handles-empty tests/sort.test.js"],
        checks_commands: ["npm test -- --test-name-pattern=handles-empty tests/sort.test.js"],
      }),
    };

    // Mock runner returning exitCode 0 but genuine 0 tests matched
    const mockCmd: CmdRunner = {
      run: async () => ({
        exitCode: 0,
        stdout: "TAP version 13\n1..0\n# tests 0\n# pass 0\n",
        stderr: "",
      }),
    };

    const checkRes = await executeChecks(
      { cmd: mockCmd, repoRoot: tmpRepo },
      task,
      ["npm test"],
    );

    assert.equal(checkRes.ok, false);
    assert.equal(checkRes.exitCode, 1);
    assert.ok(checkRes.output?.includes("matched 0 tests (test was not created or executed)"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Б3: didFilterMatchZeroTests and executeChecks do NOT fail on multi-file runs with 1..0 if total tests passed", async () => {
  const tmpRepo = makeTempDir("bb-multifile-check-");
  try {
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.js"), "console.log('test');\n");

    // Output from Node.js with 2 files where file 2 has 1..0 but total pass is 2
    const multiFileOutput = "TAP version 13\n# file 1\nok 1 - test 1\nok 2 - test 2\n# file 2\n1..0\n# tests 2\n# pass 2\n";
    assert.equal(didFilterMatchZeroTests(multiFileOutput), false);

    // Multi-package Go output where one pkg has [no tests to run] but another passed
    const multiPkgGo = "?   my/pkg1  [no tests to run]\n--- PASS: TestBug (0.01s)\nok  my/pkg2  0.02s\n";
    assert.equal(didFilterMatchZeroTests(multiPkgGo), false);

    // Multi-binary Cargo output where doc-tests ran 0 but unit tests passed
    const multiBinaryCargo = "running 2 tests\ntest test_a ... ok\ntest test_b ... ok\ntest result: ok. 2 passed; 0 failed\n   Doc-tests\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed\n";
    assert.equal(didFilterMatchZeroTests(multiBinaryCargo), false);

    const task: any = {
      task_key: "PLUG-B3",
      payload: JSON.stringify({
        tdd_commands: ["npm test -- tests/sort.test.js"],
        checks_commands: ["npm test -- tests/sort.test.js"],
      }),
    };

    const mockCmd: CmdRunner = {
      run: async () => ({
        exitCode: 0,
        stdout: multiFileOutput,
        stderr: "",
      }),
    };

    const checkRes = await executeChecks(
      { cmd: mockCmd, repoRoot: tmpRepo },
      task,
      ["npm test"],
    );

    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.exitCode, 0);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Non-blocker 1: executeChecks returns notRun when detached worktree creation fails", async () => {
  const tmpRepo = makeTempDir("bb-wt-fail-");
  try {
    const task: any = {
      task_key: "PLUG-WTFAIL",
      branch: "bb/plug-wtfail",
      payload: JSON.stringify({
        result_sha: "sha12345",
        checks_commands: ["npm test"],
      }),
    };

    const mockCmd: CmdRunner = {
      run: async (bin, args) => {
        if (bin === "git") {
          if (args.includes("rev-parse") && args.includes("HEAD")) {
            return { exitCode: 0, stdout: "head1111\n", stderr: "" };
          }
          if (args.includes("rev-parse") && args.includes("sha12345")) {
            return { exitCode: 0, stdout: "sha12345\n", stderr: "" };
          }
          if (args.includes("worktree") && args.includes("add")) {
            return { exitCode: 128, stdout: "", stderr: "fatal: invalid reference: sha12345" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const res = await executeChecks(
      { cmd: mockCmd, repoRoot: tmpRepo },
      task,
      ["npm test"],
    );

    assert.equal(res.ok, false);
    assert.equal(res.notRun, true);
    assert.ok(res.output?.includes("failed to create isolated worktree for checks"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Б4: runTddFailFirstVerification catches vacuous contract even with test filter", async () => {
  const tmpRepo = makeTempDir("bb-vacuous-filter-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.js"), "def test_ok(): pass\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test"], { cwd: tmpRepo });

    const normKey = "TDD-VAC";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
npm test -- --test-name-pattern=test_ok tests/sort.test.js
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "contract targeting existing passing test"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // Mock runner returning exitCode 0 and positive passed test (1 passed)
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        return { exitCode: 0, stdout: "TAP version 13\nok 1 - test_ok\n# tests 1\n# pass 1\n", stderr: "" };
      },
    };

    const res = await runTddFailFirstVerification(
      { cmd: mockCmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
      ["npm test"],
    );

    // Blocker Б4: must NOT be skipped_new_test! Must be marked vacuous!
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, false);
    assert.equal(res.outcome, "vacuous");
    assert.ok(res.output?.includes("договор приёмки уже полностью проходит"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Б1-а-2 & Б1-а-3: runTddFailFirstVerification handles filtered commands and multi-command contracts", async () => {
  const tmpRepo = makeTempDir("bb-multi-contract-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "sort.test.js"), "def test_sort(): pass\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test"], { cwd: tmpRepo });

    const normKey = "TDD-MULTI";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract
## Тесты договора приёмки
\`\`\`bash
npm test -- --test-name-pattern=new_case tests/sort.test.js
npm test tests/sort.test.js
\`\`\`
`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "multi command contract"], { cwd: tmpRepo });
    const rev = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha = rev.stdout.trim();

    // Command 1: new_case filter -> returns 1..0 (0 tests matched, exit 0)
    // Command 2: regression test -> returns 1..1 (1 test matched, exit 0)
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        const fullCmd = [bin, ...args].join(" ");
        if (fullCmd.includes("new_case")) {
          return { exitCode: 0, stdout: "TAP version 13\n1..0\n# tests 0\n# pass 0\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "TAP version 13\n1..1\n# pass 1\n", stderr: "" };
      },
    };

    const res = await runTddFailFirstVerification(
      { cmd: mockCmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha,
      ["npm test"],
    );

    // Blocker Б1-а-3: Multi-command contract is NOT vacuous! It returns skipped_new_test with failedAsExpected: true
    assert.equal(res.ok, true);
    assert.equal(res.failedAsExpected, true);
    assert.equal(res.outcome, "skipped_new_test");
    assert.ok(res.output?.includes("0 tests matched on base commit"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Б1-а-2 & Б7: validateCheckCommand preserves owner flags and only reorders test filter flags for Node", () => {
  // node --test style: filter flags after file moved before file
  const valNode = validateCheckCommand("npm test -- tests/sort.test.js --test-name-pattern=handles-empty");
  assert.equal(valNode.valid, true);
  assert.deepEqual(valNode.args, ["test", "--", "--test-name-pattern=handles-empty", "tests/sort.test.js"]);

  // node --test style with -t flag
  const valNodeT = validateCheckCommand("npm test -- tests/sort.test.js -t handles-empty");
  assert.equal(valNodeT.valid, true);
  assert.deepEqual(valNodeT.args, ["test", "--", "-t", "handles-empty", "tests/sort.test.js"]);

  // node with non-filter flags: flags are NOT moved or separated!
  const valNodeReporter = validateCheckCommand("npm test -- tests/a.test.js --test-reporter tap");
  assert.equal(valNodeReporter.valid, true);
  assert.deepEqual(valNodeReporter.args, ["test", "--", "tests/a.test.js", "--test-reporter", "tap"]);

  // Blocker Б7: pytest flags like -m slow are UNTOUCHED and NOT separated!
  const valPytestM = validateCheckCommand("pytest tests/test_x.py -m slow");
  assert.equal(valPytestM.valid, true);
  assert.equal(valPytestM.binary, "pytest");
  assert.deepEqual(valPytestM.args, ["tests/test_x.py", "-m", "slow"]);

  // pytest --tb short is UNTOUCHED!
  const valPytestTb = validateCheckCommand("pytest tests/t.py --tb short");
  assert.equal(valPytestTb.valid, true);
  assert.equal(valPytestTb.binary, "pytest");
  assert.deepEqual(valPytestTb.args, ["tests/t.py", "--tb", "short"]);

  // Blocker Б7: cargo test commands are UNTOUCHED!
  const valCargoRelease = validateCheckCommand("cargo test --release");
  assert.equal(valCargoRelease.valid, true);
  assert.equal(valCargoRelease.binary, "cargo");
  assert.deepEqual(valCargoRelease.args, ["test", "--release"]);

  const valCargoFeatures = validateCheckCommand("cargo test foo --features x");
  assert.equal(valCargoFeatures.valid, true);
  assert.equal(valCargoFeatures.binary, "cargo");
  assert.deepEqual(valCargoFeatures.args, ["test", "foo", "--features", "x"]);

  // Blocker Б7: go test commands with flags are UNTOUCHED!
  const valGoTimeout = validateCheckCommand("go test ./... -timeout 120s");
  assert.equal(valGoTimeout.valid, true);
  assert.equal(valGoTimeout.binary, "go");
  assert.deepEqual(valGoTimeout.args, ["test", "./...", "-timeout", "120s"]);

  const valGoCount = validateCheckCommand("go test ./pkg -count 1 -run TestX", ["go test*"]);
  assert.equal(valGoCount.valid, true);
  assert.equal(valGoCount.binary, "go");
  assert.deepEqual(valGoCount.args, ["test", "./pkg", "-count", "1", "-run", "TestX"]);

  // hasTestFilter helper
  assert.equal(hasTestFilter("npm test -- tests/sort.test.js --test-name-pattern=handles-empty"), true);
  assert.equal(hasTestFilter("npm test tests/sort.test.js"), false);
  assert.equal(hasTestFilter("pytest tests/test_sort.py::test_empty"), true);
});

test("§34.5 / Reviewer Б5 & Б6: didFilterMatchZeroTests accurately distinguishes zero-matches in Node 22 and Go", () => {
  // Blocker Б5: Node 22 spec reporter with 0 matches only outputs checkmark on file path!
  const nodeZeroMatchSpec = "✔ /tmp/sort.test.js (58.376889ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\n";
  assert.equal(didFilterMatchZeroTests(nodeZeroMatchSpec), true);

  // Node 22 with real matching test outputs checkmark on test name!
  const nodeRealMatchSpec = "✔ handles-empty (1.150445ms)\n✔ /tmp/file2.test.js (58.376889ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\n";
  assert.equal(didFilterMatchZeroTests(nodeRealMatchSpec), false);

  // Blocker Б6: Go with 0 matches outputs ok ... [no tests to run]!
  const goZeroMatch = "ok  ex.com/a  0.002s [no tests to run]\n";
  assert.equal(didFilterMatchZeroTests(goZeroMatch), true);

  // Go with multiple packages all having [no tests to run]
  const goMultiZeroMatch = "ok  pkg1  0.010s [no tests to run]\nok  pkg2  0.012s [no tests to run]\n";
  assert.equal(didFilterMatchZeroTests(goMultiZeroMatch), true);

  // Go with one package matching a real test
  const goRealMatch = "=== RUN   TestNew\n--- PASS: TestNew (0.01s)\nPASS\nok  pkg1  0.020s\nok  pkg2  0.010s [no tests to run]\n";
  assert.equal(didFilterMatchZeroTests(goRealMatch), false);
});

test("§34.5 / Reviewer Non-blocker 1 & Б5: End-to-end verification with REAL node --test runner", async () => {
  const tmpRepo = makeTempDir("bb-real-node-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(
      path.join(testsDir, "sort.test.js"),
      `const test = require("node:test");\ntest("handles-empty", () => {});\n`,
    );
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "existing test file"], { cwd: tmpRepo });

    const normKey = "REAL-NODE";
    const accDir = path.join(tmpRepo, "docs", "specs", "acceptance");
    fs.mkdirSync(accDir, { recursive: true });

    // 1. Contract with new test case (non-existent test in existing file)
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract\n## Тесты договора приёмки\n\`\`\`bash\nnode --test --test-name-pattern=brand-new-case tests/sort.test.js\n\`\`\`\n`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "contract for new test case"], { cwd: tmpRepo });
    const rev1 = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha1 = rev1.stdout.trim();

    // Run TDD fail-first verification using REAL node --test command!
    const tddRes1 = await runTddFailFirstVerification(
      { cmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha1,
      ["node --test"],
    );

    // Blocker Б5: must be skipped_new_test on real Node 22, NOT vacuous!
    assert.equal(tddRes1.ok, true);
    assert.equal(tddRes1.failedAsExpected, true);
    assert.equal(tddRes1.outcome, "skipped_new_test");
    assert.ok(tddRes1.output?.includes("0 tests matched on base commit"));

    // 2. Contract targeting an existing passing test: must be vacuous!
    writeFileSync(
      path.join(accDir, `${normKey}.md`),
      `# Contract\n## Тесты договора приёмки\n\`\`\`bash\nnode --test --test-name-pattern=handles-empty tests/sort.test.js\n\`\`\`\n`,
    );
    await cmd.run("git", ["add", "docs/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "contract for existing test"], { cwd: tmpRepo });
    const rev2 = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const accSha2 = rev2.stdout.trim();

    const tddRes2 = await runTddFailFirstVerification(
      { cmd, repoRoot: tmpRepo },
      { task_key: normKey } as any,
      accSha2,
      ["node --test"],
    );

    // Vacuous contract correctly rejected!
    assert.equal(tddRes2.ok, true);
    assert.equal(tddRes2.failedAsExpected, false);
    assert.equal(tddRes2.outcome, "vacuous");

    // 3. Post-code executeChecks on commit without brand-new-case must fail with matched 0 tests!
    const postCodeRes = await executeChecks(
      { cmd, repoRoot: tmpRepo, worktreeDir: tmpRepo },
      {
        task_key: normKey,
        payload: JSON.stringify({
          checks_commands: ["node --test --test-name-pattern=brand-new-case tests/sort.test.js"],
          tdd_commands: ["node --test --test-name-pattern=brand-new-case tests/sort.test.js"],
        }),
      } as any,
      ["node --test"],
    );

    assert.equal(postCodeRes.ok, false);
    assert.equal(postCodeRes.exitCode, 1);
    assert.ok(postCodeRes.output?.includes("matched 0 tests (test was not created or executed)"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("§34.5 / Reviewer Б8: executeChecks uses task.branch when task.result_sha has stale commit from past release", async () => {
  const tmpRepo = makeTempDir("bb-stale-sha-");
  try {
    const cmd = createCmd();
    await cmd.run("git", ["init"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.name", "Tester"], { cwd: tmpRepo });
    await cmd.run("git", ["config", "user.email", "tester@bb.dev"], { cwd: tmpRepo });

    // Commit 1 on main (initial release)
    writeFileSync(path.join(tmpRepo, "README.md"), "# Initial\n");
    await cmd.run("git", ["add", "README.md"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "stale release commit"], { cwd: tmpRepo });
    const revOld = await cmd.run("git", ["rev-parse", "HEAD"], { cwd: tmpRepo });
    const staleResultSha = revOld.stdout.trim();

    // Create branch and commit new change
    const branch = "bb/plug-b8";
    await cmd.run("git", ["checkout", "-b", branch], { cwd: tmpRepo });
    const testsDir = path.join(tmpRepo, "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    writeFileSync(path.join(testsDir, "feature.test.js"), "console.log('pass');\n");
    await cmd.run("git", ["add", "tests/"], { cwd: tmpRepo });
    await cmd.run("git", ["commit", "-m", "new commit on branch"], { cwd: tmpRepo });

    // Switch repoRoot back to main where tests/feature.test.js does NOT exist
    await cmd.run("git", ["checkout", "master"], { cwd: tmpRepo }).catch(async () => {
      await cmd.run("git", ["checkout", "main"], { cwd: tmpRepo });
    });

    const task: any = {
      task_key: "PLUG-B8",
      branch,
      result_sha: staleResultSha, // stale release SHA
      payload: JSON.stringify({
        // payload.result_sha is not set (e.g. after pr_changes_requested)
        tdd_commands: ["npm test tests/feature.test.js"],
        checks_commands: ["npm test tests/feature.test.js"],
      }),
    };

    const executedCwds: string[] = [];
    const mockCmd: CmdRunner = {
      run: async (bin, args, opts) => {
        if (bin === "git") {
          return cmd.run(bin, args, opts);
        }
        executedCwds.push(opts?.cwd || "");
        return { exitCode: 0, stdout: "ok 1 - feature\n# pass 1", stderr: "" };
      },
    };

    const res = await executeChecks(
      { cmd: mockCmd, repoRoot: tmpRepo },
      task,
      ["npm test"],
    );

    // Blocker Б8: must succeed because checks run on branch where feature.test.js exists, NOT on staleResultSha!
    assert.equal(res.ok, true);
    assert.equal(res.acceptanceVerified, true);
    assert.equal(executedCwds.length, 1);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});



// ── §31.9 п.5 (PLUG-441 заход 9): двухшаговое восстановление через production CLI reject ──

for (const fromNode of ["spec_review", "code"] as const) {
  test(`§31.9 п.5 PLUG-441: CLI reject --target spec from ${fromNode} clears stale verdict and prints delegate --level spec`, async () => {
    const key = fromNode === "spec_review" ? "PLUG-RS1" : "PLUG-RS2";
    const host = await hostWith({ workGraph: "strict" });
    const db = (host.bb.storage as any).database();
    const store = new DelegationStore(db);
    store.insertTask({
      taskKey: key,
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    } as any);
    store.updateTask(key, {
      node: fromNode,
      status: "running",
      payload: JSON.stringify({
        spec_review_verdict: "OK",
        spec_review_blockers: 0,
        spec_gate_error: "spec-gate-violation: test",
        spec_gate_hint: `bb orchestrator reject ${key} --target spec --reason spec-review-missing`,
      }),
    } as any);
    const specSha = "a".repeat(40);
    store.saveSpecContract({
      taskKey: key,
      projectId: "proj_1",
      kind: "behavior_change",
      specPath: `docs/specs/${key}.md`,
      specSha,
      approvalId: `appr:proj_1:${key}:${specSha}:1`,
    });

    // Текстовый вывод: готовая команда шага 2 с реальным ключом, без плейсхолдеров.
    const res = await host.harness.runCli(
      ["reject", key, "--target", "spec", "--reason", "spec-review-missing"],
      { threadId: "thr_coord" } as any,
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const nextCommand = `bb orchestrator delegate ${key} --level spec`;
    assert.ok(
      res.stdout.includes(
        `задача ${key} возвращена в узел spec (причина: spec-review-missing); запусти спецификацию: ${nextCommand}`,
      ),
      `stdout must contain step-2 command; got: ${res.stdout}`,
    );
    assert.ok(!/<KEY>|<SHA>|approve/.test(res.stdout), `no placeholders/approve: ${res.stdout}`);

    const task = store.getTask(key)!;
    assert.equal(task.node, "spec");
    assert.equal(task.status, "running");
    const payload = JSON.parse(task.payload ?? "{}");
    assert.equal(payload.spec_review_verdict, undefined);
    assert.equal(payload.spec_review_blockers, undefined);
    assert.equal(payload.spec_gate_error, undefined);
    assert.equal(payload.spec_gate_hint, undefined);
    const contract = store.getSpecContract(key);
    assert.ok(contract, "spec contract row must remain (revoked, not deleted)");
    assert.equal(contract.approval_id, null, "spec contract approval must be revoked");
    assert.equal(contract.spec_sha, null, "spec contract spec_sha must be revoked");
  });
}

test("§31.9 п.5 PLUG-441: CLI reject --target spec --json returns next_command", async () => {
  const key = "PLUG-RS3";
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, { node: "spec_review", status: "running" } as any);
  const res = await host.harness.runCli(
    ["reject", key, "--target", "spec", "--reason", "spec-review-changes", "--json"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.task.node, "spec");
  assert.equal(data.next_command, `bb orchestrator delegate ${key} --level spec`);
});

test("PLUG-432: post-code reject from review opens amendment cycle and returns pre-sha command", async () => {
  const key = "SPEC-CYCLE-1";
  const host = await hostWith({ workGraph: "strict" }, fakeCli().cli, fakeCmd(fakeRepoIdentity).cmd);
  confirmFakeRepo(host);
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const resultSha = "a".repeat(40);
  const previousSpecSha = "b".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, {
    node: "review",
    status: "running",
    result_sha: resultSha,
    spec_sha: previousSpecSha,
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "behavior_change",
    specPath: "docs/specs/spec-cycle.md",
    specSha: previousSpecSha,
    approvalId: `appr:proj_1:${key}:${previousSpecSha}:1`,
  });

  const res = await host.harness.runCli(
    ["reject", key, "--target", "spec", "--reason", "review-target-spec", "--json"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.task.node, "spec");
  assert.equal(data.next_command, `bb orchestrator delegate ${key} --level spec --from ${resultSha}`);

  const task = store.getTask(key)!;
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, resultSha);
  assert.equal(payload.previous_spec_sha, previousSpecSha);
  assert.equal(payload.spec_amend_origin, "reject");
  assert.equal(payload.spec_amend_from_node, "review");
  assert.equal(payload.spec_amend_cycles, 1);
  const contract = store.getSpecContract(key)!;
  assert.equal(contract.approval_id, null);
  assert.equal(contract.spec_sha, null);
  assert.equal(contract.spec_path, "docs/specs/spec-cycle.md");
});

test("PLUG-432: post-code reject target spec opens cycle from checks, design_check and code", async () => {
  for (const [index, node] of ["checks", "design_check", "code"].entries()) {
    const key = `SPEC-CYCLE-N${index}`;
    const host = await hostWith({ workGraph: "strict" }, fakeCli().cli, fakeCmd(fakeRepoIdentity).cmd);
    confirmFakeRepo(host);
    const db = (host.bb.storage as any).database();
    const store = new DelegationStore(db);
    const resultSha = `${String(index + 1).repeat(40)}`;
    const previousSpecSha = `${String(index + 7).repeat(40)}`;
    store.insertTask({
      taskKey: key,
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    } as any);
    store.updateTask(key, {
      node,
      status: "running",
      result_sha: resultSha,
      spec_sha: previousSpecSha,
    } as any);
    store.saveSpecContract({
      taskKey: key,
      projectId: "proj_1",
      kind: "behavior_change",
      specPath: "docs/specs/spec-cycle.md",
      specSha: previousSpecSha,
      approvalId: `appr:proj_1:${key}:${previousSpecSha}:1`,
    });
    const res = await host.harness.runCli(
      ["reject", key, "--target", "spec", "--reason", `${node}-target-spec`, "--json"],
      { threadId: "thr_coord" } as any,
    );
    assert.equal(res.exitCode, 0, `${node}: ${res.stderr}`);
    const task = store.getTask(key)!;
    assert.equal(task.node, "spec");
    const payload = JSON.parse(task.payload ?? "{}");
    assert.equal(payload.pre_spec_amend_sha, resultSha);
    assert.equal(payload.previous_spec_sha, previousSpecSha);
    assert.equal(payload.spec_amend_from_node, node);
    assert.equal(store.getSpecContract(key)?.spec_sha, null);
  }
});

test("PLUG-432: post-code reject target spec rejects blocked/deferred and active delegation", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const insert = (key: string, node: string, status: string) => {
    store.insertTask({
      taskKey: key,
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    } as any);
    store.updateTask(key, { node, status, result_sha: "a".repeat(40) } as any);
  };
  for (const [key, status] of [["SPEC-RJ-BLOCKED", "blocked"], ["SPEC-RJ-DEFERRED", "deferred"]] as const) {
    insert(key, "review", status);
    const res = await host.harness.runCli(
      ["reject", key, "--target", "spec", "--reason", "bad", "--json"],
      { threadId: "thr_coord" } as any,
    );
    assert.equal(res.exitCode, 1);
    assert.equal(JSON.parse(res.stdout).error.code, "invalid-status");
  }

  for (const [index, node] of ["code", "checks", "review", "design_check"].entries()) {
    const key = `SPEC-RJ-BUSY-${index}`;
    insert(key, node, "running");
    store.insert({
      taskKey: key,
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      level: "complex",
      route: "simple",
      preset: "simple",
      provider: "p",
    });
    const res = await host.harness.runCli(
      ["reject", key, "--target", "spec", "--reason", "busy", "--json"],
      { threadId: "thr_coord" } as any,
    );
    assert.equal(res.exitCode, 1, `${node}: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).error.code, "task-busy");
  }
});

test("PLUG-432: owner resume to code aborts amendment and restores previous contract", async () => {
  const key = "SPEC-CYCLE-2";
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const preSha = "c".repeat(40);
  const previousSpecSha = "d".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "behavior_change",
    specPath: "docs/specs/spec-cycle.md",
    adrPath: "docs/adr/0055-orchestrator-post-code-spec-amend-and-review-round-cap.md",
    specSha: previousSpecSha,
    approvalId: `appr:proj_1:${key}:${previousSpecSha}:1`,
  });
  store.revokeSpecContractApproval(key, 10);
  store.updateTask(key, {
    node: "spec",
    status: "blocked",
    result_sha: preSha,
    spec_sha: null,
    payload: JSON.stringify({
      pre_spec_amend_sha: preSha,
      previous_spec_sha: previousSpecSha,
      spec_amend_origin: "reject",
      spec_amend_from_node: "review",
      spec_amend_started_at: 20,
      spec_amend_cycles: 1,
      spec_path: "docs/specs/spec-cycle.md",
    }),
  } as any);

  const res = await host.harness.runCli(["resume", key, "--target", "code", "--json"]);
  assert.equal(res.exitCode, 0, res.stderr);
  const task = store.getTask(key)!;
  assert.equal(task.node, "code");
  assert.equal(task.status, "running");
  assert.equal(task.spec_sha, previousSpecSha);
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, undefined);
  assert.equal(payload.spec_amend_aborted_base_sha, preSha);
  assert.equal(payload.spec_amended_sha, undefined);
  assert.equal(payload.spec_amend_history?.at(-1)?.outcome, "aborted");
  const contract = store.getSpecContract(key)!;
  assert.equal(contract.spec_sha, previousSpecSha);
  assert.ok(contract.approval_id?.includes(previousSpecSha));
  assert.equal(contract.spec_path, "docs/specs/spec-cycle.md");
});

test("PLUG-432: dequeue during amendment aborts the cycle and restores the previous contract", async () => {
  const key = "SPEC-CYCLE-DQ";
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const preSha = "e".repeat(40);
  const previousSpecSha = "f".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "behavior_change",
    specPath: "docs/specs/spec-cycle.md",
    specSha: previousSpecSha,
    approvalId: `appr:proj_1:${key}:${previousSpecSha}:1`,
  });
  store.revokeSpecContractApproval(key, 10);
  store.updateTask(key, {
    node: "spec",
    status: "running",
    result_sha: preSha,
    spec_sha: null,
    payload: JSON.stringify({
      pre_spec_amend_sha: preSha,
      previous_spec_sha: previousSpecSha,
      spec_amend_origin: "reject",
      spec_amend_started_at: 20,
      spec_path: "docs/specs/spec-cycle.md",
    }),
  } as any);

  const res = await host.harness.runCli(["dequeue", key, "--reason", "owner cancelled", "--json"]);
  assert.equal(res.exitCode, 0, res.stderr);
  const task = store.getTask(key)!;
  assert.equal(task.node, "spec");
  assert.equal(task.status, "cancelled");
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, undefined);
  assert.equal(payload.spec_amend_aborted_base_sha, undefined);
  assert.equal(payload.spec_amend_history?.at(-1)?.outcome, "aborted");
  const contract = store.getSpecContract(key)!;
  assert.equal(contract.spec_sha, previousSpecSha);
  assert.ok(contract.approval_id?.includes(previousSpecSha));
});


function plug432ApproveRepo() {
  const dir = makeTempDir("p432-approve-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(dir, "docs/specs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "docs/specs/contract.md"), "# Accepted\n");
  git(["add", "."]); git(["commit", "-qm", "docs: accepted"]);
  const contractSha = git(["rev-parse", "HEAD"]);
  writeFileSync(path.join(dir, "docs/specs/contract.md"), "# Drifted\n");
  writeFileSync(path.join(dir, "src/code.ts"), "export const x = 1;\n");
  git(["add", "."]); git(["commit", "-qm", "feat: code with drift"]);
  const preSha = git(["rev-parse", "HEAD"]);
  writeFileSync(path.join(dir, "docs/specs/amendment.md"), "# Amendment\n");
  git(["add", "docs/specs/amendment.md"]); git(["commit", "-qm", "docs: amendment"]);
  const headSha = git(["rev-parse", "HEAD"]);
  return { dir, contractSha, preSha, headSha };
}

function insertManualAmendmentGateTask(store: DelegationStore, key: string, fx: ReturnType<typeof plug432ApproveRepo>) {
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "behavior_change",
    specPath: "docs/specs/contract.md",
    specSha: fx.contractSha,
    approvalId: `appr:proj_1:${key}:${fx.contractSha}:1`,
  });
  store.revokeSpecContractApproval(key, 10);
  store.updateTask(key, {
    node: "owner_gate",
    status: "waiting_approval",
    result_sha: fx.preSha,
    spec_sha: fx.headSha,
    payload: JSON.stringify({
      gate_stage: "pre_code",
      pre_spec_amend_sha: fx.preSha,
      previous_spec_sha: fx.contractSha,
      spec_sha: fx.headSha,
      spec_path: "docs/specs/contract.md",
    }),
  } as any);
}

test("PLUG-432: manual approve writes the amendment union contract and finishes the cycle", async () => {
  const fx = plug432ApproveRepo();
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const key = "P432-MANUAL-OK";
  insertManualAmendmentGateTask(store, key, fx);

  const out = await runApprove(key, undefined, {
    store,
    ctx: { cwd: fx.dir } as any,
    workGraphMode: "strict",
    cmd: createCmd(),
  } as any);
  assert.equal(out.ok, true);
  assert.equal(out.task.node, "code");
  const contract = store.getSpecContract(key)!;
  assert.equal(contract.spec_sha, fx.headSha);
  assert.equal(contract.prepared_base_sha, fx.preSha);
  assert.deepEqual(
    (contract.spec_path ?? "").split(",").filter(Boolean).sort(),
    ["docs/specs/amendment.md", "docs/specs/contract.md"].sort(),
  );
  const payload = JSON.parse(store.getTask(key)!.payload ?? "{}");
  assert.equal(payload.spec_amended_sha, fx.headSha);
  assert.equal(payload.pre_spec_amend_sha, undefined);
  assert.equal(payload.spec_amend_history?.at(-1)?.outcome, "accepted");
  assert.ok(payload.approval_id?.includes(fx.headSha));
});

test("PLUG-432: manual approve git timeout refuses before contract write or transition", async () => {
  const fx = plug432ApproveRepo();
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const key = "P432-MANUAL-TIMEOUT";
  insertManualAmendmentGateTask(store, key, fx);
  const real = createCmd();
  const flaky = {
    run: async (file: string, args: string[], opts?: unknown) => {
      if (file === "git" && args[0] === "merge-base" && args.includes(fx.contractSha) && args.includes(fx.preSha)) {
        return { exitCode: 1, stdout: "", stderr: "git timed out", timedOut: true };
      }
      return real.run(file, args, opts as any);
    },
  };

  const err = await runApprove(key, undefined, {
    store,
    ctx: { cwd: fx.dir } as any,
    workGraphMode: "strict",
    cmd: flaky,
  } as any).then(() => null, (e) => e);
  assert.equal(err?.code, "git-error");
  const task = store.getTask(key)!;
  assert.equal(task.node, "owner_gate");
  assert.equal(task.status, "waiting_approval");
  const contract = store.getSpecContract(key)!;
  assert.equal(contract.spec_sha, null);
  assert.equal(contract.approval_id, null);
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, fx.preSha);
  assert.equal(payload.spec_amended_sha, undefined);
});

test("PLUG-432: a second amendment uses the previous amended SHA and history remains capped at 10", async () => {
  const firstAmendedShaForGit = "b".repeat(40);
  const cmdRunner = fakeCmd((file, args) => {
    const identity = fakeRepoIdentity(file, args);
    if (identity) return identity;
    if (file === "git" && args[0] === "merge-base" && args[1] === "--is-ancestor") {
      const [ancestor, descendant] = args.slice(-2);
      // The fake object graph contains the amended spec commit itself, but
      // not the older synthetic code marker as its descendant.
      return ancestor === descendant && ancestor === firstAmendedShaForGit
        ? ok()
        : { exitCode: 1, stdout: "", stderr: "" };
    }
    return undefined;
  });
  const host = await hostWith({ workGraph: "strict" }, fakeCli().cli, cmdRunner.cmd);
  confirmFakeRepo(host);
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const key = "P432-SECOND";
  const preSha = "a".repeat(40);
  const firstAmendedSha = "b".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "behavior_change",
    specPath: "docs/specs/second.md",
    specSha: firstAmendedSha,
    approvalId: `appr:proj_1:${key}:${firstAmendedSha}:1`,
  });
  store.updateTask(key, {
    node: "review",
    status: "running",
    result_sha: preSha,
    spec_sha: firstAmendedSha,
    payload: JSON.stringify({
      spec_amended_sha: firstAmendedSha,
      spec_amend_history: Array.from({ length: 10 }, (_, i) => ({
        pre_spec_amend_sha: `${i}`.repeat(40), outcome: "accepted",
      })),
    }),
  } as any);
  const res = await host.harness.runCli(
    ["reject", key, "--target", "spec", "--reason", "second amendment", "--json"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(res.exitCode, 0, res.stdout);
  const task = store.getTask(key)!;
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(task.node, "spec");
  assert.equal(payload.pre_spec_amend_sha, firstAmendedSha);
  assert.equal(payload.previous_spec_sha, firstAmendedSha);
  assert.equal(payload.spec_amend_cycles, 1);
  assert.equal(payload.spec_amend_history.length, 10);
  assert.equal(store.getSpecContract(key)!.spec_sha, null);
});

test("PLUG-432: fix with an accepted spec can amend after code and escalates to feature", async () => {
  const host = await hostWith({ workGraph: "strict" }, fakeCli().cli, fakeCmd(fakeRepoIdentity).cmd);
  confirmFakeRepo(host);
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const key = "P432-FIXESC";
  const resultSha = "c".repeat(40);
  const contractSha = "d".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "fix",
    level: "simple",
    confirmationMode: "auto",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_1",
    kind: "bugfix",
    specPath: "docs/specs/fix-contract.md",
    specSha: contractSha,
    approvalId: `appr:proj_1:${key}:${contractSha}:1`,
  });
  store.updateTask(key, {
    node: "design_check",
    status: "running",
    result_sha: resultSha,
    spec_sha: contractSha,
    payload: JSON.stringify({ spec_path: "docs/specs/fix-contract.md" }),
  } as any);
  const res = await host.harness.runCli(
    ["reject", key, "--target", "spec", "--reason", "fix needs spec amendment", "--json"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(res.exitCode, 0, res.stdout);
  const task = store.getTask(key)!;
  const payload = JSON.parse(task.payload ?? "{}");
  assert.equal(task.node, "spec");
  assert.equal(task.route, "feature");
  assert.equal(payload.route_escalated, "feature");
  assert.equal(payload.pre_spec_amend_sha, resultSha);
  assert.equal(payload.previous_spec_sha, contractSha);
  assert.equal(store.getSpecContract(key)!.spec_sha, null);
});

test("PLUG-432: owner-gate reject and blocked resume to design preserve the amendment and mark design pass", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const preSha = "a".repeat(40);
  const previousSpecSha = "b".repeat(40);
  const setup = (key: string, node: string, status: string) => {
    store.insertTask({
      taskKey: key,
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "manual",
    } as any);
    store.updateTask(key, {
      node,
      status,
      result_sha: preSha,
      payload: JSON.stringify({
        gate_stage: node === "owner_gate" ? "pre_code" : undefined,
        pre_spec_amend_sha: preSha,
        previous_spec_sha: previousSpecSha,
        spec_amend_cycles: 1,
      }),
    } as any);
  };

  setup("P432-DESIGN-GATE", "owner_gate", "waiting_approval");
  const rejectRes = await host.harness.runCli(
    ["reject", "P432-DESIGN-GATE", "--target", "design", "--reason", "redesign", "--json"],
    {} as any,
  );
  assert.equal(rejectRes.exitCode, 0, rejectRes.stdout);
  let payload = JSON.parse(store.getTask("P432-DESIGN-GATE")!.payload ?? "{}");
  assert.equal(store.getTask("P432-DESIGN-GATE")!.node, "design");
  assert.equal(payload.pre_spec_amend_sha, preSha);
  assert.equal(payload.spec_amend_design_pass, true);
  assert.equal(payload.spec_amended_sha, undefined);

  setup("P432-DESIGN-RESUME", "spec", "blocked");
  const resumeRes = await host.harness.runCli(
    ["resume", "P432-DESIGN-RESUME", "--target", "design", "--json"],
    {} as any,
  );
  assert.equal(resumeRes.exitCode, 0, resumeRes.stdout + resumeRes.stderr);
  payload = JSON.parse(store.getTask("P432-DESIGN-RESUME")!.payload ?? "{}");
  assert.equal(store.getTask("P432-DESIGN-RESUME")!.node, "design");
  assert.equal(payload.pre_spec_amend_sha, preSha);
  assert.equal(payload.spec_amend_design_pass, true);
  assert.equal(payload.spec_amended_sha, undefined);
});

// ── §32.1 п.1, §31.9 п.5 (PLUG-441 заход 12): исключение strict mode для шага 2 восстановления spec ──

test("§32.1 п.1 PLUG-441: assertGraphAllowsDirectAction allows delegate --level spec in strict when node=spec, status=running and no active delegation", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);
  const key = "PLUG-ST1";

  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, { node: "spec", status: "running" } as any);

  // 1. Прямой delegate --level spec разрешён в strict (исключение шага 2)
  await assertGraphAllowsDirectAction(store, key, "strict", {
    command: "delegate",
    resolvedProjectId: "proj_1",
    level: "spec",
  });

  // 2. Другой уровень на spec/running отклонён graph-managed
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "complex",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // 3. Другая команда (merge, release) отклонена graph-managed
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "merge",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "release",
        resolvedProjectId: "proj_1",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // 4. delegate --level spec на другом узле (spec_review, code) отклонён graph-managed
  store.updateTask(key, { node: "spec_review", status: "running" } as any);
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );

  store.updateTask(key, { node: "code", status: "running" } as any);
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // 5. delegate --level spec на другом статусе (например, stalled) отклонён graph-managed
  store.updateTask(key, { node: "spec", status: "stalled" } as any);
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // 6. delegate --level spec на spec/running, пока есть активное делегирование (dispatching/running) отклонён graph-managed
  store.updateTask(key, { node: "spec", status: "running" } as any);
  const del = store.insert({
    taskKey: key,
    coordinatorThreadId: "thr_coord",
    level: "spec",
    route: "feature",
    preset: "preset_1",
    provider: "provider_1",
  });
  // status is 'dispatching'
  assert.equal(store.hasActiveDelegation(key), true);
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // status is 'running'
  store.setStatus(del.id, "running");
  assert.equal(store.hasActiveDelegation(key), true);
  await assert.rejects(
    async () =>
      await assertGraphAllowsDirectAction(store, key, "strict", {
        command: "delegate",
        resolvedProjectId: "proj_1",
        level: "spec",
      }),
    (err: any) => err.code === "graph-managed",
  );

  // status is 'done' (не активно) -> снова разрешён
  store.setStatus(del.id, "done");
  assert.equal(store.hasActiveDelegation(key), false);
  await assertGraphAllowsDirectAction(store, key, "strict", {
    command: "delegate",
    resolvedProjectId: "proj_1",
    level: "spec",
  });
});

const POLICY_WITH_SPEC = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off", "proj_1"],
  limits: { maxActive: 5 },
  levels: {
    simple: { chain: ["simple"] },
    complex: { chain: ["simple"] },
    spec: { chain: ["simple"] },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode" },
  },
});

const proj1TasksShowCli = () =>
  fakeCli((args) => {
    if (args.join(" ").startsWith("tasks show")) {
      return ok(
        JSON.stringify({
          task: {
            id: "task-1",
            key: args[2] ?? "PLUG-1",
            title: "Test Task Slug Feature",
            status: "in_progress",
          },
          project: { name: "p", linkedBbProjectId: "proj_1" },
          subtasks: [],
          attachments: [],
          comments: [],
        }),
      );
    }
    return undefined;
  }).cli;

test("§31.9 п.5 PLUG-441: End-to-end recovery through CLI reject then delegate --level spec in strict", async () => {
  const key = "PLUG-RS4";
  const host = await hostWith({ workGraph: "strict", policy: POLICY_WITH_SPEC }, proj1TasksShowCli());
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);

  let spawned = 0;
  host.harness.sdk.stub("threads.get", async () => ({
    id: "thr_coord",
    parentThreadId: null,
    title: "coordinator",
    titleFallback: null,
    originPluginId: null,
    projectId: "proj_1",
  }));
  host.harness.sdk.stub("threads.spawn", async () => ({ id: `thr_exec_${++spawned}` }));

  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, { node: "spec_review", status: "running" } as any);

  // Шаг 1: CLI reject --target spec переводит задачу в spec/running и печатает команду шага 2
  const rejRes = await host.harness.runCli(
    ["reject", key, "--target", "spec", "--reason", "spec-review-changes"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(rejRes.exitCode, 0, rejRes.stderr);
  assert.ok(rejRes.stdout.includes(`bb orchestrator delegate ${key} --level spec`));

  const taskAfterReject = store.getTask(key)!;
  assert.equal(taskAfterReject.node, "spec");
  assert.equal(taskAfterReject.status, "running");

  // Шаг 2: Выполнение команды шага 2 через CLI в strict проходит и создаёт делегирование
  const delRes = await host.harness.runCli(
    ["delegate", key, "--level", "spec"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(delRes.exitCode, 0, delRes.stderr);

  // Проверяем созданное делегирование уровня spec
  const activeDel = store.activeByTaskKey(key);
  assert.ok(activeDel, "delegation row of level spec must be created");
  assert.equal(activeDel.level, "spec");

  // Повторный вызов delegate --level spec пока активно делегирование отклонён graph-managed
  const repeatRes = await host.harness.runCli(
    ["delegate", key, "--level", "spec", "--json"],
    { threadId: "thr_coord" } as any,
  );
  assert.equal(repeatRes.exitCode, 1);
  const repeatData = JSON.parse(repeatRes.stdout);
  assert.equal(repeatData.error.code, "graph-managed");
});

test("§31.9 п.5 PLUG-441: Tool orchestrator_delegate allows --level spec in strict when node=spec, status=running", async () => {
  const key = "PLUG-RS5";
  const host = await hostWith({ workGraph: "strict", policy: POLICY_WITH_SPEC }, proj1TasksShowCli());
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);

  let spawned = 0;
  host.harness.sdk.stub("threads.get", async () => ({
    id: "thr_coord",
    parentThreadId: null,
    title: "coordinator",
    titleFallback: null,
    originPluginId: null,
    projectId: "proj_1",
  }));
  host.harness.sdk.stub("threads.spawn", async () => ({ id: `thr_exec_${++spawned}` }));

  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, { node: "spec", status: "running" } as any);

  const rawRes = (await host.harness.callAgentTool(
    "orchestrator_delegate",
    { taskKey: key, level: "spec" },
    { threadId: "thr_coord" },
  )) as string;
  const parsed = JSON.parse(rawRes);
  assert.equal(parsed.ok, true, `tool call must succeed: ${rawRes}`);
  assert.equal(parsed.level, "spec");

  // Проверяем, что в store создано активное делегирование уровня spec
  assert.ok(store.activeByTaskKey(key));
});

test("§31.9 п.5 PLUG-441: RPC ownerReject pushes step 2 command to coordinator thread", async () => {
  const key = "PLUG-RS6";
  const host = await hostWith({ workGraph: "strict" }, proj1TasksShowCli());
  const db = (host.bb.storage as any).database();
  const store = new DelegationStore(db);

  store.insertTask({
    taskKey: key,
    projectId: "proj_1",
    coordinatorThreadId: "thr_coord_99",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  store.updateTask(key, { node: "spec_review", status: "running" } as any);

  const sentMessages: { threadId: string; text: string }[] = [];
  host.harness.sdk.stub("threads.send", async (args: any) => {
    if (args.input?.[0]?.text) {
      sentMessages.push({ threadId: args.threadId, text: args.input[0].text });
    }
    return { id: "msg_1" };
  });

  const res = (await host.harness.callRpc("ownerReject", {
    taskKey: key,
    target: "spec",
    reason: "spec-review-changes",
  })) as any;

  assert.equal(res.ok, true);
  assert.equal(res.node, "spec");
  assert.equal(res.next_command, `bb orchestrator delegate ${key} --level spec`);

  // Проверяем доставку сообщения в тред координатора
  const coordMsg = sentMessages.find((m) => m.threadId === "thr_coord_99");
  assert.ok(coordMsg, "message must be pushed to coordinator thread");
  assert.ok(
    coordMsg.text.includes(`bb orchestrator delegate ${key} --level spec`),
    `coordinator message must include step 2 command, got: ${coordMsg.text}`,
  );
});

test("PLUG-432 §31.9 п. 8: review.verdict carries the optional target additively", async () => {
  const host = await hostWith({ workGraph: "strict" });
  const store = new DelegationStore((host.bb.storage as any).database());
  const parsed = validRoleVerdictInText('{"verdict":"CHANGES","blockers":1,"target":"spec"}', "auditor");
  assert.deepEqual(parsed, { verdict: "CHANGES", blockers: 1, target: "spec" });
  assert.deepEqual(validRoleVerdictInText('{"verdict":"OK","blockers":0}', "auditor"), { verdict: "OK", blockers: 0 });
  assert.deepEqual(
    validRoleVerdictInText('{"verdict":"CHANGES","blockers":1,"target":"elsewhere"}', "auditor"),
    { verdict: "CHANGES", blockers: 1 },
  );

  const ids: number[] = [];
  for (const target of ["spec", undefined] as const) {
    const d = store.insert({
      taskKey: "VERDICT-TARGET",
      projectId: "proj_1",
      coordinatorThreadId: "thr_coord",
      level: "review",
      route: "review-route",
      preset: "review-preset",
      provider: "test",
    });
    store.setStatus(d.id, "running");
    assert.equal(store.setStatusIf(d.id, "running", "done", {
      reviewVerdict: { verdict: "CHANGES", blockers: 1, ...(target ? { target } : {}) },
    }), true);
    ids.push(d.id);
  }
  const events = store.listEvents("review.verdict").map((ev) => JSON.parse(ev.payload));
  const withTarget = events.find((p) => p.delegationId === ids[0]);
  const withoutTarget = events.find((p) => p.delegationId === ids[1]);
  assert.equal(withTarget?.target, "spec");
  assert.equal("target" in (withoutTarget ?? {}), false);
  assert.equal(immutableReviewVerdict(store, store.get(ids[0]!)!, "auditor")?.target, "spec");
  assert.equal(immutableReviewVerdict(store, store.get(ids[1]!)!, "auditor")?.target, undefined);
});

// ── PLUG-535 (A2..A5): shadow_eval memoization, tracker interval, explicit run-queue ──

function createPlug535Fixture() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  let clock = 1_000_000;
  const now = () => clock;
  const setClock = (ms: number) => {
    clock = ms;
  };
  const advance = (ms: number) => {
    clock += ms;
  };

  // Spy on store.updateTask (only counted when counting is enabled, not during fixture setup)
  let countingUpdates = false;
  const updateCalls: string[] = [];
  const origUpdateTask = store.updateTask.bind(store);
  store.updateTask = ((taskKey: string, updates: any, at?: number) => {
    if (countingUpdates) updateCalls.push(taskKey);
    return origUpdateTask(taskKey, updates, at ?? clock);
  }) as typeof store.updateTask;

  const branchShas: Record<string, string> = {
    "task-demo-1": "a".repeat(40),
    "task-demo-1-v2": "c".repeat(40),
    "task-demo-2": "b".repeat(40),
  };

  const cmdCalls: { bin: string; args: string[] }[] = [];
  const cmd: CmdRunner = {
    run: async (bin, args) => {
      cmdCalls.push({ bin, args: [...args] });
      if (bin === "git" && args[0] === "rev-parse") {
        const refArg = args[args.length - 1] ?? "";
        for (const [branchName, sha] of Object.entries(branchShas)) {
          if (
            refArg === `refs/heads/${branchName}` ||
            refArg === branchName ||
            refArg === `${branchName}^{commit}`
          ) {
            return { exitCode: 0, stdout: `${sha}\n`, stderr: "" };
          }
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const bbCliCalls: string[][] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      bbCliCalls.push([...args]);
      return ok("{}");
    },
  };

  const repoCtxCalls: string[] = [];
  const resolveTaskRepoContext = async (task: { task_key: string }) => {
    repoCtxCalls.push(task.task_key);
    return { repoRoot: "/tmp/plug535-fake-repo", mergeBaseBranch: "main" };
  };

  const trackerStatuses: Record<string, string | null> = {
    "DEMO-1": "in_progress",
    "DEMO-2": "todo",
    "DEMO-3": "in_progress",
    "DEMO-4": "in_progress",
  };
  const trackerSingleCalls: string[] = [];
  const trackerBatchCalls: string[][] = [];

  const getTrackerStatus = async (key: string) => {
    trackerSingleCalls.push(key);
    return trackerStatuses[key] ?? null;
  };
  const getTrackerStatuses = async (keys: readonly string[]) => {
    trackerBatchCalls.push([...keys]);
    const out = new Map<string, string | null>();
    for (const k of keys) out.set(k, trackerStatuses[k] ?? null);
    return out;
  };

  const policyLoad = parsePolicy(
    JSON.stringify({
      version: 1,
      specBeforeCode: false,
      limits: { maxActive: 5 },
      levels: {
        complex: { chain: ["simple"] },
        simple: { chain: ["simple"] },
        review: { role: "auditor", chain: ["simple"] },
      },
      routes: {
        simple: { preset: "simple", provider: "acp-opencode" },
      },
    }),
  );

  // Task 1: code/running with completed code delegation
  store.insertTask(
    {
      taskKey: "DEMO-1",
      projectId: "p-shadow",
      coordinatorThreadId: "coord-1",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
      branch: "task-demo-1",
    },
    clock - 5_000,
  );
  origUpdateTask("DEMO-1", { node: "code", status: "running", entered_at: clock - 4_000 }, clock - 4_000);
  const del1 = store.insert({
    taskKey: "DEMO-1",
    projectId: "p-shadow",
    coordinatorThreadId: "coord-1",
    level: "complex",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(del1.id, "done");
  db.prepare(
    "UPDATE delegations SET created_at = ?, result_sha = ?, result_commits = ? WHERE id = ?",
  ).run(clock - 3_000, "1".repeat(40), 2, del1.id);

  // Task 2: start/queued (simple route -> queue_take transitions to code -> triggers shadow spec gate)
  store.insertTask(
    {
      taskKey: "DEMO-2",
      projectId: "p-shadow",
      coordinatorThreadId: "coord-1",
      route: "simple",
      level: "simple",
      confirmationMode: "auto",
      branch: "task-demo-2",
    },
    clock - 5_000,
  );

  const shadowEvalMemo = new Map<string, ShadowEvalMemoEntry>();
  const trackerSyncLastChecked = new Map<string, number>();

  const resetCounters = () => {
    updateCalls.length = 0;
    cmdCalls.length = 0;
    bbCliCalls.length = 0;
    repoCtxCalls.length = 0;
    trackerSingleCalls.length = 0;
    trackerBatchCalls.length = 0;
  };

  const baseDeps = (): RunQueueDeps => ({
    store,
    workGraphMode: "shadow",
    policy: policyLoad.policy,
    cmd,
    bbCli,
    repoRoot: "/tmp/plug535-fake-repo",
    resolveTaskRepoContext,
    getTrackerStatus,
    getTrackerStatuses,
    now,
  });

  const runBackground = async (extra?: Partial<RunQueueDeps>) => {
    countingUpdates = true;
    try {
      return await runRunQueue({
        ...baseDeps(),
        shadowEvalMemo,
        shadowEvalMinIntervalMs: 60_000,
        trackerSyncMinIntervalMs: 60_000,
        trackerSyncLastChecked,
        ...extra,
      });
    } finally {
      countingUpdates = false;
    }
  };

  const runExplicitCli = async (extra?: Partial<RunQueueDeps>) => {
    countingUpdates = true;
    try {
      return await runRunQueue({
        ...baseDeps(),
        forceShadowEval: true,
        shadowEvalMemo,
        ...extra,
      });
    } finally {
      countingUpdates = false;
    }
  };

  const stripEvaluatedAt = (ev: Record<string, unknown> | undefined) => {
    if (!ev) return ev;
    const copy = { ...ev };
    delete copy.evaluated_at;
    return copy;
  };

  return {
    db,
    store,
    origUpdateTask,
    del1,
    now,
    setClock,
    advance,
    updateCalls,
    cmdCalls,
    bbCliCalls,
    repoCtxCalls,
    trackerStatuses,
    trackerSingleCalls,
    trackerBatchCalls,
    shadowEvalMemo,
    trackerSyncLastChecked,
    resetCounters,
    baseDeps,
    runBackground,
    runExplicitCli,
    stripEvaluatedAt,
  };
}

test("PLUG-535 (A2): repeated background pass within 60s window performs zero updateTask, cmd, bbCli, repoCtx, and tracker calls", async () => {
  const f = createPlug535Fixture();

  // Pass 1: full evaluation for both tasks
  await f.runBackground();
  const t1After1 = f.store.getTask("DEMO-1")!;
  const t2After1 = f.store.getTask("DEMO-2")!;
  const eval1 = JSON.parse(t1After1.payload ?? "{}").shadow_eval;
  const eval2 = JSON.parse(t2After1.payload ?? "{}").shadow_eval;

  assert.equal(f.updateCalls.length, 2, "one updateTask per task on initial pass");
  assert.equal(eval1.evaluated_at, 1_000_000, "evaluated_at must equal deps.now");
  assert.equal(eval2.evaluated_at, 1_000_000, "evaluated_at must equal deps.now");
  assert.equal(eval1.spec_gate?.outcome, "pass");
  assert.equal(eval1.spec_gate?.base?.ref, "task-demo-1");
  assert.equal(eval2.spec_gate?.outcome, "pass");
  assert.equal(eval2.spec_gate?.base?.ref, "task-demo-2");
  assert.ok(f.cmdCalls.length > 0);
  assert.equal(f.trackerBatchCalls.length, 1);

  // Pass 2: 5s later with no changes -> completely skipped
  f.resetCounters();
  f.advance(5_000);
  await f.runBackground();

  assert.equal(f.updateCalls.length, 0, "0 updateTask calls within window");
  assert.equal(f.cmdCalls.length, 0, "0 cmd.run calls within window");
  assert.equal(f.bbCliCalls.length, 0, "0 bbCli.run calls within window");
  assert.equal(f.repoCtxCalls.length, 0, "0 resolveTaskRepoContext calls within window");
  assert.equal(f.trackerSingleCalls.length, 0, "0 getTrackerStatus calls within window");
  assert.equal(f.trackerBatchCalls.length, 0, "0 getTrackerStatuses calls within window");

  const t1After2 = f.store.getTask("DEMO-1")!;
  const t2After2 = f.store.getTask("DEMO-2")!;
  assert.equal(t1After2.payload, t1After1.payload, "DEMO-1 payload unchanged byte-for-byte");
  assert.equal(t1After2.updated_at, t1After1.updated_at, "DEMO-1 updated_at unchanged");
  assert.equal(t2After2.payload, t2After1.payload, "DEMO-2 payload unchanged byte-for-byte");
  assert.equal(t2After2.updated_at, t2After1.updated_at, "DEMO-2 updated_at unchanged");
});

test("PLUG-535 (A3): expired 60s window re-checks tracker and gate but skips updateTask when shadow_eval is unchanged, then re-arms memo", async () => {
  const f = createPlug535Fixture();

  // Pass 1 (t=1_000_000) & Pass 2 (t=1_005_000)
  await f.runBackground();
  const payload1After1 = f.store.getTask("DEMO-1")!.payload;
  const updated1After1 = f.store.getTask("DEMO-1")!.updated_at;
  f.advance(5_000);
  await f.runBackground();

  // Pass 3: 61s after Pass 1 (t=1_061_000) without changes
  f.resetCounters();
  f.setClock(1_061_000);
  await f.runBackground();

  assert.equal(f.trackerBatchCalls.length, 1, "expired eval window must force tracker check");
  assert.deepEqual([...f.trackerBatchCalls[0]!].sort(), ["DEMO-1", "DEMO-2"]);
  assert.deepEqual([...f.repoCtxCalls].sort(), ["DEMO-1", "DEMO-2"], "gate invoked once per task");
  assert.ok(f.cmdCalls.length > 0, "git invoked by gate after window expiry");
  assert.equal(f.updateCalls.length, 0, "0 updateTask calls when shadow_eval without evaluated_at is unchanged");
  assert.equal(f.store.getTask("DEMO-1")!.payload, payload1After1);
  assert.equal(f.store.getTask("DEMO-1")!.updated_at, updated1After1);

  // Pass 4: 5s later (t=1_066_000) -> memo refreshed, 0 calls again
  f.resetCounters();
  f.advance(5_000);
  await f.runBackground();

  assert.equal(f.cmdCalls.length, 0, "0 cmd calls 5s after refreshed window");
  assert.equal(f.bbCliCalls.length, 0, "0 bbCli calls 5s after refreshed window");
  assert.equal(f.repoCtxCalls.length, 0, "0 repoCtx calls 5s after refreshed window");
  assert.equal(f.trackerSingleCalls.length, 0, "0 single tracker calls 5s after refreshed window");
  assert.equal(f.trackerBatchCalls.length, 0, "0 batch tracker calls 5s after refreshed window");
  assert.equal(f.updateCalls.length, 0, "0 updateTask calls 5s after refreshed window");
});

test("PLUG-535 (A4): state mutations immediately re-evaluate only the changed task and respect terminal tracker status", async () => {
  const compareAgainstNoMemo = async (
    f: ReturnType<typeof createPlug535Fixture>,
    taskKey: string,
  ) => {
    const withMemoEval = f.stripEvaluatedAt(
      JSON.parse(f.store.getTask(taskKey)!.payload ?? "{}").shadow_eval,
    );
    await runRunQueue({ ...f.baseDeps() });
    const noMemoEval = f.stripEvaluatedAt(
      JSON.parse(f.store.getTask(taskKey)!.payload ?? "{}").shadow_eval,
    );
    assert.deepEqual(
      withMemoEval,
      noMemoEval,
      `${taskKey}: memoized shadow_eval must match no-memo evaluation (except evaluated_at)`,
    );
  };

  // (a) Delegation status change and result_sha change
  {
    const f = createPlug535Fixture();
    await f.runBackground();

    // Delegation status done -> failed
    f.resetCounters();
    f.advance(5_000);
    f.store.setStatus(f.del1.id, "failed");
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(a/status): only DEMO-1 checked in tracker");
    assert.deepEqual(f.repoCtxCalls, ["DEMO-1"], "(a/status): gate called only for DEMO-1");
    assert.deepEqual(f.updateCalls, ["DEMO-1"], "(a/status): single updateTask for DEMO-1, 0 for DEMO-2");
    await compareAgainstNoMemo(f, "DEMO-1");

    // Delegation result_sha change
    f.resetCounters();
    f.advance(5_000);
    f.db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run("2".repeat(40), f.del1.id);
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(a/sha): only DEMO-1 checked in tracker");
    assert.deepEqual(f.repoCtxCalls, ["DEMO-1"], "(a/sha): gate called only for DEMO-1");
    assert.equal(f.updateCalls.includes("DEMO-2"), false, "(a/sha): DEMO-2 untouched");
    await compareAgainstNoMemo(f, "DEMO-1");
  }

  // (b) payload.mirror mutation (mirrorStateHash invalidation)
  {
    const f = createPlug535Fixture();
    await f.runBackground();

    f.resetCounters();
    f.advance(5_000);
    const curPayload = JSON.parse(f.store.getTask("DEMO-1")!.payload ?? "{}");
    curPayload.mirror = { dispatched: true, last_verdict: { review: "OK" } };
    f.origUpdateTask("DEMO-1", { payload: JSON.stringify(curPayload) }, f.now());
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(b): only DEMO-1 checked in tracker");
    assert.deepEqual(f.repoCtxCalls, ["DEMO-1"], "(b): gate called only for DEMO-1");
    assert.equal(f.updateCalls.includes("DEMO-2"), false, "(b): DEMO-2 untouched");
    await compareAgainstNoMemo(f, "DEMO-1");
  }

  // (c) Task node change
  {
    const f = createPlug535Fixture();
    await f.runBackground();

    f.resetCounters();
    f.advance(5_000);
    f.origUpdateTask("DEMO-1", { node: "review" }, f.now());
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(c): only DEMO-1 checked in tracker");
    assert.deepEqual(f.updateCalls, ["DEMO-1"], "(c): single updateTask for DEMO-1");
    assert.equal(f.repoCtxCalls.length, 0, "(c): DEMO-2 untouched and review node needs no spec gate");
    assert.equal(
      JSON.parse(f.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval.current_node,
      "review",
    );
    await compareAgainstNoMemo(f, "DEMO-1");
  }

  // (d) Task branch change without node change
  {
    const f = createPlug535Fixture();
    await f.runBackground();

    f.resetCounters();
    f.advance(5_000);
    f.origUpdateTask("DEMO-1", { branch: "task-demo-1-v2" }, f.now());
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(d): only DEMO-1 checked in tracker");
    assert.deepEqual(f.repoCtxCalls, ["DEMO-1"], "(d): gate called only for DEMO-1");
    assert.deepEqual(f.updateCalls, ["DEMO-1"], "(d): single updateTask for DEMO-1");
    const ev = JSON.parse(f.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval;
    assert.equal(ev.spec_gate?.base?.ref, "task-demo-1-v2");
    assert.equal(ev.spec_gate?.base?.sha, "c".repeat(40));
    await compareAgainstNoMemo(f, "DEMO-1");
  }

  // (e) Counter growth (code_review_rounds)
  {
    const f = createPlug535Fixture();
    await f.runBackground();

    f.resetCounters();
    f.advance(5_000);
    f.origUpdateTask("DEMO-1", { code_review_rounds: 1 }, f.now());
    await f.runBackground();

    assert.deepEqual(f.trackerBatchCalls, [["DEMO-1"]], "(e): only DEMO-1 checked in tracker");
    assert.deepEqual(f.repoCtxCalls, ["DEMO-1"], "(e): gate called only for DEMO-1");
    assert.equal(f.updateCalls.includes("DEMO-2"), false, "(e): DEMO-2 untouched");
    await compareAgainstNoMemo(f, "DEMO-1");
  }

  // Terminal tracker status for mutated task: closes via shadow:sync, no fresh would_transition
  {
    const f = createPlug535Fixture();
    await f.runBackground();
    const oldEvalAt = JSON.parse(f.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval.evaluated_at;

    f.resetCounters();
    f.advance(5_000);
    f.origUpdateTask("DEMO-1", { branch: "task-demo-1-v2" }, f.now());
    f.trackerStatuses["DEMO-1"] = "done";
    await f.runBackground();

    const closed = f.store.getTask("DEMO-1")!;
    assert.equal(closed.status, "done", "changed task closed in tracker must transition to done");
    const lastTr = f.store.listTransitions("DEMO-1").at(-1)!;
    assert.equal(lastTr.actor, "shadow:sync");
    assert.equal(lastTr.reason, "tracker-terminal:done");
    assert.deepEqual(f.repoCtxCalls, [], "closed task must not run shadow spec gate");
    assert.deepEqual(f.updateCalls, [], "closed task must not receive fresh shadow_eval");
    assert.equal(
      JSON.parse(closed.payload ?? "{}").shadow_eval.evaluated_at,
      oldEvalAt,
      "no fresh would_transition written after tracker close",
    );
    assert.equal(f.shadowEvalMemo.has("DEMO-1"), false, "closed task evicted from shadowEvalMemo");
  }
});

test("PLUG-535 (A5): explicit run-queue checks all open shadow statuses without tracker interval, forces full eval, and updates memo", async () => {
  const f = createPlug535Fixture();

  // Add two open shadow tasks outside queued/running: waiting_approval and stalled
  f.store.insertTask(
    {
      taskKey: "DEMO-3",
      projectId: "p-shadow",
      coordinatorThreadId: "coord-1",
      route: "feature",
      level: "complex",
      confirmationMode: "manual",
    },
    f.now() - 5_000,
  );
  f.origUpdateTask("DEMO-3", { node: "owner_gate", status: "waiting_approval" }, f.now() - 4_000);

  f.store.insertTask(
    {
      taskKey: "DEMO-4",
      projectId: "p-shadow",
      coordinatorThreadId: "coord-1",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    },
    f.now() - 5_000,
  );
  f.origUpdateTask("DEMO-4", { node: "code", status: "stalled" }, f.now() - 4_000);

  // Initial background pass populates trackerSyncLastChecked for all 4 tasks and memo for DEMO-1/DEMO-2
  await f.runBackground();
  assert.equal(f.trackerBatchCalls.length, 1);
  assert.deepEqual([...f.trackerBatchCalls[0]!].sort(), ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4"]);
  const lastCheckedSnapshot = new Map(f.trackerSyncLastChecked);
  assert.equal(lastCheckedSnapshot.get("DEMO-3"), 1_000_000);
  assert.equal(lastCheckedSnapshot.get("DEMO-4"), 1_000_000);

  // 5s later: explicit CLI run-queue (forceShadowEval: true, same memo, NO trackerSyncMinIntervalMs/LastChecked)
  f.resetCounters();
  f.advance(5_000); // 1_005_000
  f.trackerStatuses["DEMO-4"] = "done";
  await f.runExplicitCli();

  assert.equal(f.trackerBatchCalls.length, 1, "explicit run-queue does one batch tracker sync");
  assert.deepEqual(
    [...f.trackerBatchCalls[0]!].sort(),
    ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4"],
    "all 4 open shadow tasks including waiting_approval and stalled must be checked without interval skip",
  );
  assert.equal(f.store.getTask("DEMO-4")!.status, "done", "stalled task closed by tracker done status");
  const demo4Tr = f.store.listTransitions("DEMO-4").at(-1)!;
  assert.equal(demo4Tr.actor, "shadow:sync");
  assert.equal(demo4Tr.reason, "tracker-terminal:done");
  assert.deepEqual(
    f.trackerSyncLastChecked,
    lastCheckedSnapshot,
    "explicit run-queue must not modify shared trackerSyncLastChecked",
  );
  assert.deepEqual([...f.repoCtxCalls].sort(), ["DEMO-1", "DEMO-2"], "gate ran for both A2 tasks");
  assert.deepEqual([...f.updateCalls].sort(), ["DEMO-1", "DEMO-2"], "one updateTask per A2 task");
  assert.equal(JSON.parse(f.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval.evaluated_at, 1_005_000);
  assert.equal(JSON.parse(f.store.getTask("DEMO-2")!.payload ?? "{}").shadow_eval.evaluated_at, 1_005_000);
  assert.equal(f.shadowEvalMemo.get("DEMO-1")?.evaluatedAt, 1_005_000);
  assert.equal(f.shadowEvalMemo.get("DEMO-2")?.evaluatedAt, 1_005_000);

  // Next background pass 5s later (1_010_000): 0 cmd, 0 bbCli, 0 updateTask, 0 tracker calls
  f.resetCounters();
  f.advance(5_000);
  await f.runBackground();

  assert.equal(f.cmdCalls.length, 0, "0 cmd calls on background pass after explicit run-queue");
  assert.equal(f.bbCliCalls.length, 0, "0 bbCli calls on background pass after explicit run-queue");
  assert.equal(f.repoCtxCalls.length, 0, "0 repoCtx calls on background pass after explicit run-queue");
  assert.equal(f.updateCalls.length, 0, "0 updateTask calls on background pass after explicit run-queue");
  assert.equal(f.trackerBatchCalls.length, 0, "0 tracker calls (waiting_approval still within 60s)");
  assert.equal(f.trackerSingleCalls.length, 0);

  // Direct call without shadowEvalMemo behaves as pre-r34.52 (full eval + write on every call)
  const fNoMemo = createPlug535Fixture();
  await runRunQueue({ ...fNoMemo.baseDeps() });
  const t1First = JSON.parse(fNoMemo.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval.evaluated_at;
  assert.equal(t1First, 1_000_000);

  fNoMemo.resetCounters();
  fNoMemo.advance(5_000);
  await runRunQueue({ ...fNoMemo.baseDeps() });
  const t1Second = JSON.parse(fNoMemo.store.getTask("DEMO-1")!.payload ?? "{}").shadow_eval.evaluated_at;
  assert.equal(t1Second, 1_005_000, "direct call without memo writes fresh evaluated_at every pass");
  assert.deepEqual([...fNoMemo.repoCtxCalls].sort(), ["DEMO-1", "DEMO-2"]);

  // Source check: CLI handler cmd === "run-queue" in server.ts passes forceShadowEval: true
  // and does not contain trackerSyncMinIntervalMs or trackerSyncLastChecked
  const here = path.dirname(fileURLToPath(import.meta.url));
  const serverSrc = fs.readFileSync(path.join(here, "..", "server.ts"), "utf8");
  const start = serverSrc.indexOf('if (cmd === "run-queue")');
  assert.ok(start >= 0, 'cmd === "run-queue" handler must exist in server.ts');
  const end = serverSrc.indexOf('if (cmd === "pool")', start);
  assert.ok(end > start, 'cmd === "pool" block must follow cmd === "run-queue"');
  const handlerBlock = serverSrc.slice(start, end);
  assert.ok(
    handlerBlock.includes("forceShadowEval: true"),
    'cmd === "run-queue" must pass forceShadowEval: true',
  );
  assert.ok(
    handlerBlock.includes("shadowEvalMemo"),
    'cmd === "run-queue" must pass shared shadowEvalMemo',
  );
  assert.ok(
    handlerBlock.includes("getTrackerStatuses"),
    'cmd === "run-queue" must pass getTrackerStatuses',
  );
  assert.equal(
    handlerBlock.includes("trackerSyncMinIntervalMs"),
    false,
    'cmd === "run-queue" must NOT pass trackerSyncMinIntervalMs',
  );
  assert.equal(
    handlerBlock.includes("trackerSyncLastChecked"),
    false,
    'cmd === "run-queue" must NOT pass trackerSyncLastChecked',
  );
});

test("EXT-TASKS-RPC (R8) a deferred key is retried when shadow eval expires or state changes", async (t) => {
  for (const stateChanged of [false, true]) {
    const f = createPlug535Fixture();
    t.after(() => f.db.close());
    const batches: string[][] = [];
    let terminal = false;
    const getTrackerStatuses: NonNullable<RunQueueDeps["getTrackerStatuses"]> = async (keys) => {
      batches.push([...keys].sort());
      const result = new Map<string, string>([["DEMO-2", "todo"]]);
      if (terminal) result.set("DEMO-1", "done");
      return result;
    };
    await f.runBackground({ getTrackerStatuses });
    assert.equal(f.store.getTask("DEMO-1")?.status, "running");
    assert.ok(f.shadowEvalMemo.has("DEMO-1"));
    assert.deepEqual(batches, [["DEMO-1", "DEMO-2"]]);

    f.advance(5_000);
    await f.runBackground({ getTrackerStatuses });
    assert.equal(batches.length, 1);
    terminal = true;
    if (stateChanged) {
      f.origUpdateTask("DEMO-1", { branch: "task-demo-1-v2" }, f.now());
    } else {
      f.advance(55_001);
    }
    await f.runBackground({ getTrackerStatuses });
    assert.deepEqual(batches[1], stateChanged ? ["DEMO-1"] : ["DEMO-1", "DEMO-2"]);
    assert.equal(f.store.getTask("DEMO-1")?.status, "done");
  }
});

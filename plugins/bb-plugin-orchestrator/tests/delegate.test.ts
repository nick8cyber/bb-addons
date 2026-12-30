import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  runDelegate,
  resolveSpecAmendBase,
  createDelegateQueue,
  dispatchToRoute,
  retrySetupSteps,
  buildSeedPrompt,
  delegatedThreadTitle,
  truncateToWidth,
  type DelegateDeps,
} from "../src/delegate.js";
import { createCmd } from "../src/cmd.js";
import { parsePolicy } from "../src/policy.js";
import { OrchestratorError } from "../src/errors.js";
import {
  DEVIN_OPUS_5_5_MODEL_ID,
  DEVIN_OPUS_5_5_REASONING_LEVELS,
  DEVIN_SUBAGENT_MODEL_ID,
  DEVIN_SUBAGENT_REASONING,
  assertDevinPreset,
  devinPresetViolation,
} from "../src/devin-preset.js";
import { createT } from "../src/i18n/index.js";
const T_EN = createT("en");
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import {
  buildAgentConfiguration,
  type ThreadFacts,
} from "../src/agent-config.js";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  limits: { maxActive: 2, perLevel: { complex: 1 } },
  levels: {
    complex: { chain: ["complex", "complex-alt"] },
    simple: { chain: ["simple"] },
  },
  routes: {
    complex: { preset: "complex", provider: "acp-devin" },
    "complex-alt": { preset: "complex-alt", provider: "agy", trust: "trusted-cloud" },
    simple: { preset: "simple", provider: "acp-devin" },
  },
});

const PRESETS = new Set(["complex", "complex-alt", "simple"]);

const COORDINATOR: ThreadFacts = {
  threadId: "thr_coord",
  parentThreadId: null,
  title: "coordinate work",
  originPluginId: null,
  projectId: "proj_main",
};

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

interface Call {
  args: string[];
}

/** §4 r30: a preset payload complete enough for the own-spawn dispatch —
 * provider, model, reasoning, permission and environment kind all set. */
const FULL_PRESET = {
  providerId: "acp-devin",
  // §2.3 (PLUG-438): an acp-devin preset carries the swe-2-1-medium + max pair.
  modelId: "swe-2-1-medium",
  reasoningLevel: "max",
  serviceTier: null,
  permissionMode: "full",
  environmentKind: "project-default",
  baseBranch: null,
  machineId: null,
  instructions: "",
};

/** A `bb tasks show --json` payload complete enough for the seed prompt. */
const taskShowJson = (key: string) =>
  JSON.stringify({
    task: {
      id: "task-1",
      key,
      title: "do it",
      description: "the task body",
      status: "todo",
    },
    project: { name: "main", linkedBbProjectId: "proj_bb" },
    subtasks: [],
    attachments: [],
    comments: [],
  });

/** `bb thread show --json` answering a correctly-bound spawned thread. */
const boundThreadJson = JSON.stringify({
  thread: {
    parentThreadId: "thr_coord",
    parentNotifications: "auto",
    visibility: "hidden",
  },
});

/** The default fake CLI: answers every command the own-spawn path issues
 * — `tasks show`, `preset show`, `attach`, `thread show` (bound) — and
 * still answers `tasks dispatch` for the fallback-path tests. */
function defaultCli(args: string[]): BbCliResult {
  const key = args.join(" ");
  if (key.startsWith("tasks show"))
    return ok(taskShowJson(args[2] ?? "PLUG-1"));
  if (key.startsWith("tasks dispatch"))
    return ok(
      JSON.stringify({ task: { id: "task-1" }, preset: {}, threadId: "thr_exec" }),
    );
  if (key.startsWith("tasks preset show")) {
    const presetName = args[3] ?? "";
    const providerId =
      presetName === "complex-alt"
          ? "agy"
          : "acp-devin";
    return ok(JSON.stringify({ preset: { ...FULL_PRESET, providerId } }));
  }
  if (key.startsWith("thread show")) return ok(boundThreadJson);
  if (key.startsWith("thread options") && key.includes("--json"))
    return ok(
      JSON.stringify({
        options: [
          {
            id: "mode",
            type: "select",
            value: "acceptEdits",
            values: [{ id: "acceptEdits" }, { id: "bypass" }],
          },
        ],
      }),
    );
  return ok();
}

function makeDeps(overrides: {
  cli?: (args: string[]) => BbCliResult | Promise<BbCliResult>;
  threadsUpdate?: () => Promise<unknown>;
  updatePluginMetadata?: () => Promise<unknown>;
  /** `threads.spawn` impl — default answers `{id:"thr_exec"}`. */
  spawn?: (args: Record<string, unknown>) => Promise<{ id?: string }>;
  /** `threads.list` answer for the label lookup. */
  list?: () => Promise<
    { id: string; title?: string | null; createdAt?: number | null }[]
  >;
  pluginMetadata?: () => Promise<Record<string, unknown> | null>;
  policyText?: string;
  held?: [string, number][];
  /** §4 r30 (в): `system.config().primaryHostId` — default "host_1". */
  primaryHostId?: () => Promise<string>;
  /** §22.2: real git runner + local host id for the base check. */
  cmd?: DelegateDeps["cmd"];
  repoRoot?: string;
  localHostId?: () => string | Promise<string>;
  /** §22.1 (ревью): leaks-snapshot callback the base check invokes. */
  leaksSnapshot?: DelegateDeps["leaksSnapshot"];
} = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  for (const [g, until] of overrides.held ?? []) store.hold(g, until, "test");
  const calls: Call[] = [];
  const cli: BbCli = {
    run: async (args) => {
      calls.push({ args });
      if (overrides.cli) return overrides.cli(args);
      return defaultCli(args);
    },
  };
  const updates: unknown[] = [];
  const stops: string[] = [];
  const spawnArgs: Record<string, unknown>[] = [];
  const metadata: { threadId: string; set: { role: string } }[] = [];
  const deps: DelegateDeps = {
    store,
    bbCli: cli,
    threads: {
      spawn: async (args) => {
        spawnArgs.push(args as unknown as Record<string, unknown>);
        if (overrides.spawn)
          return overrides.spawn(args as unknown as Record<string, unknown>);
        return { id: "thr_exec" };
      },
      list: async () => (overrides.list ? overrides.list() : []),
      getPluginMetadata: async () =>
        overrides.pluginMetadata ? overrides.pluginMetadata() : null,
      update: async (args) => {
        updates.push(args);
        if (overrides.threadsUpdate) return overrides.threadsUpdate();
        return {};
      },
      stop: async ({ threadId }) => {
        stops.push(threadId);
        return {};
      },
      updatePluginMetadata: async (args) => {
        metadata.push(args);
        if (overrides.updatePluginMetadata)
          return overrides.updatePluginMetadata();
        return {};
      },
    },
    loadPolicy: async () =>
      parsePolicy(overrides.policyText ?? POLICY_TEXT, PRESETS),
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: (s, scope) => store.hasFreshDispatching(s, scope),
      roleByThreadId: (id) => store.threadRole(id)?.role,
    },
    primaryHostId: overrides.primaryHostId ?? (async () => "host_1"),
    ...(overrides.cmd ? { cmd: overrides.cmd } : {}),
    ...(overrides.repoRoot ? { repoRoot: overrides.repoRoot } : {}),
    ...(overrides.localHostId
      ? { localHostId: overrides.localHostId }
      : {}),
    ...(overrides.leaksSnapshot
      ? { leaksSnapshot: overrides.leaksSnapshot }
      : {}),
  };
  return { deps, store, calls, updates, stops, spawnArgs, metadata, db };
}

test("happy path: record → spawn → attach → bypass → running → comment", async () => {
  const { deps, store, calls, updates, spawnArgs } = makeDeps();
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.equal(res.threadId, "thr_exec");
  assert.equal(res.status, "running");
  assert.deepEqual(res.setupErrors, []);

  const row = store.get(res.delegationId)!;
  assert.equal(row.status, "running");
  assert.equal(row.thread_id, "thr_exec");
  assert.equal(row.task_id, "task-1");
  assert.equal(row.coordinator_thread_id, "thr_coord");

  // §4 r30 (в): the spawn carries parent, hidden, auto notifications and
  // the delegationId label at creation — no tasks dispatch, no update.
  assert.equal(spawnArgs.length, 1);
  const spawn = spawnArgs[0]!;
  assert.equal(spawn.projectId, "proj_bb");
  assert.equal(spawn.parentThreadId, "thr_coord");
  assert.equal(spawn.parentNotifications, "auto");
  assert.equal(spawn.visibility, "hidden");
  assert.deepEqual(spawn.pluginMetadata, { delegationId: row.id });
  assert.equal(spawn.title, "PLUG-1 · do it");
  assert.equal(spawn.providerId, "acp-devin");
  assert.equal(spawn.model, "swe-2-1-medium");
  assert.equal(spawn.reasoningLevel, "max");
  assert.equal(spawn.permissionMode, "full");
  assert.deepEqual(spawn.environment, { type: "project-default" });
  assert.match(String(spawn.prompt), /^# PLUG-1 · do it\n/);
  assert.match(String(spawn.prompt), /## Report-back contract/);
  assert.ok(!calls.some((c) => c.args.join(" ").startsWith("tasks dispatch")));

  const cmds = calls.map((c) => c.args.join(" "));
  assert.ok(cmds.some((c) => c === "tasks show PLUG-1 --json"));
  assert.ok(cmds.some((c) => c === "tasks preset show simple --json"));
  assert.ok(cmds.some((c) => c === "tasks attach PLUG-1 --thread thr_exec"));
  assert.ok(cmds.some((c) => c === "tasks update PLUG-1 --status in_progress"));
  assert.ok(cmds.some((c) => c === "thread show thr_exec --json"));
  // bound at spawn → NO blind updates (r30: no ownership-assigned)
  assert.ok(!cmds.some((c) => c.startsWith("thread update")));
  assert.deepEqual(updates, []);
  assert.ok(cmds.some((c) => c === "thread options thr_exec --json"));
  assert.ok(cmds.some((c) => c === "thread options thr_exec --set mode=bypass"));
  assert.ok(
    cmds.some((c) =>
      c.startsWith("tasks comment PLUG-1") &&
      c.includes("Раздано") &&
      c.includes("пресет simple"),
    ),
  );
});

test("§4 r30 (в): a new-worktree preset maps machineId/baseBranch into the host env", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              ...FULL_PRESET,
              environmentKind: "new-worktree",
              machineId: "host_named",
              baseBranch: "dev",
            },
          }),
        );
      return defaultCli(args);
    },
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(spawnArgs[0]!.environment, {
    type: "host",
    hostId: "host_named",
    workspace: {
      type: "managed-worktree",
      baseBranch: { kind: "named", name: "dev" },
    },
  });
});

test("§4 r30 (в): new-worktree without machineId uses primaryHostId + default branch", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              ...FULL_PRESET,
              environmentKind: "new-worktree",
            },
          }),
        );
      return defaultCli(args);
    },
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(spawnArgs[0]!.environment, {
    type: "host",
    hostId: "host_1",
    workspace: {
      type: "managed-worktree",
      baseBranch: { kind: "default" },
    },
  });
});

test("§4 r30 (а): a task project without a linked bb project is refused", async () => {
  const { deps, store, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show"))
        return ok(
          JSON.stringify({
            task: { id: "task-1", key: "PLUG-1", title: "t", status: "todo" },
            project: { name: "main", linkedBbProjectId: null },
          }),
        );
      return defaultCli(args);
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
});

test("§4 r30 (е 3): a schema refusal on the parent fields fails closed without tasks dispatch", async () => {
  const { deps, store, calls } = makeDeps({
    spawn: async () => {
      const e = new Error(
        'HTTP 400: unrecognized field "parentNotifications" in createThread',
      ) as Error & { code: string | null; status: number };
      e.code = "invalid_request";
      e.status = 400;
      throw e;
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /spawn-schema-rejected/.test((e as OrchestratorError).message),
  );
  assert.equal(store.list().length, 0);
  assert.ok(
    !calls.some((c) => c.args.join(" ").startsWith("tasks dispatch")),
    "schema refusal → no tasks dispatch fallback",
  );
});

test("§4 r30 (е 2): a non-schema 4xx refusal is final — no dispatch fallback", async () => {
  const { deps, store, calls } = makeDeps({
    spawn: async () => {
      const e = new Error("HTTP 404: model gone") as Error & {
        code: string | null;
        status: number;
        details: { reason: string };
      };
      e.code = "model_unavailable";
      e.status = 404;
      e.details = { reason: "model removed from the provider" };
      throw e;
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /model removed/.test((e as OrchestratorError).message),
  );
  assert.equal(store.list().length, 0);
  assert.ok(
    !calls.some((c) => c.args.join(" ").startsWith("tasks dispatch")),
    "explicit refusal → no fallback",
  );
});

test("non-coordinator caller is refused with not-a-coordinator", async () => {
  const { deps, calls } = makeDeps();
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        caller: { ...COORDINATOR, threadId: "thr_exec2", parentThreadId: "thr_coord" },
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "not-a-coordinator",
  );
  assert.equal(calls.length, 0);
});

test("a caller recorded in delegations is refused", async () => {
  const { deps, store } = makeDeps();
  store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
  });
  const row = store.list()[0]!;
  store.setThreadInfo(row.id, "thr_exec2");
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        caller: { ...COORDINATOR, threadId: "thr_exec2" },
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "not-a-coordinator",
  );
});

test("maxActive limit refuses with the current counter", async () => {
  const { deps, store } = makeDeps();
  for (const key of ["PLUG-2", "PLUG-3"]) {
    store.insert({
      taskKey: key,
      coordinatorThreadId: "thr_coord",
      projectId: "proj_main",
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "p",
    });
  }
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-4", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "limit-exceeded" &&
      /2\/2/.test((e as OrchestratorError).message),
  );
});

test("perLevel limit is checked against the level counter", async () => {
  const { deps, store } = makeDeps();
  store.insert({
    taskKey: "PLUG-2",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "complex",
    route: "complex",
    preset: "complex",
    provider: "p",
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-4", level: "complex", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "limit-exceeded",
  );
});

test("a second delegation of the same task is refused", async () => {
  const { deps, store } = makeDeps();
  store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
  });
  await assert.rejects(
    runDelegate({ taskKey: "plug-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "task-already-delegated",
  );
});

test("two parallel delegates of one task: exactly one wins", async () => {
  const { deps } = makeDeps();
  const enqueue = createDelegateQueue();
  const results = await Promise.allSettled([
    enqueue(() =>
      runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    ),
    enqueue(() =>
      runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    ),
  ]);
  const oks = results.filter((r) => r.status === "fulfilled");
  const fails = results.filter((r) => r.status === "rejected");
  assert.equal(oks.length, 1);
  assert.equal(fails.length, 1);
  assert.equal(
    ((fails[0] as PromiseRejectedResult).reason as OrchestratorError).code,
    "task-already-delegated",
  );
});

test("dispatch failure deletes the record", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => {
      const e = new Error("HTTP 400: no such preset") as Error & {
        code: string | null;
        status: number;
      };
      e.code = "invalid_request";
      e.status = 400;
      throw e;
    },
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  assert.equal(store.list().length, 0);
  assert.equal(store.activeByTaskKey("PLUG-1"), undefined);
});

test("attach failure lands in setup_errors and the run still reports", async () => {
  const { deps, store } = makeDeps({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks attach"))
        return { exitCode: 1, stdout: "", stderr: "attach api down" };
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.ok(res.setupErrors.some((s) => s.step === "tasks-attach"));
  const row = store.get(res.delegationId)!;
  assert.equal(row.status, "running");
  assert.match(row.setup_errors, /tasks-attach/);
});

test("a held route makes the chain fall through to the next route", async () => {
  const future = Date.now() + 60_000;
  const { deps, calls } = makeDeps({ held: [["complex", future]] });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "complex", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.route, "complex-alt");
  assert.ok(
    calls.some((c) =>
      c.args.join(" ").includes("tasks preset show complex-alt"),
    ),
  );
});

test("all routes held → route-unavailable, nothing dispatched", async () => {
  const future = Date.now() + 60_000;
  const { deps, calls } = makeDeps({
    held: [
      ["complex", future],
      ["complex-alt", future],
    ],
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "complex", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
  );
  assert.ok(
    !calls.some((c) => c.args.join(" ").startsWith("tasks preset show")),
    "held routes refuse before the preset/dispatch path",
  );
});

test("invalid policy refuses before touching the store", async () => {
  const { deps, calls, store } = makeDeps({ policyText: "{bad" });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "policy-invalid",
  );
  assert.deepEqual(calls.map((c) => c.args), [["tasks", "show", "PLUG-1", "--json"]]);
  assert.equal(store.list().length, 0);
});

test("non-full presets skip the bypass attempt entirely", async () => {
  const { deps, calls } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...FULL_PRESET, permissionMode: "auto" },
          }),
        );
      return defaultCli(args);
    },
  });
  await runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps);
  const cmds = calls.map((c) => c.args.join(" "));
  assert.ok(!cmds.some((c) => c.includes("--set mode=bypass")));
});

test("thread_id is already recorded when attach runs", async () => {
  const { deps, store } = makeDeps();
  const seen: (string | null | undefined)[] = [];
  const prevRun = deps.bbCli.run.bind(deps.bbCli);
  deps.bbCli.run = async (args, opts) => {
    if (args.join(" ").startsWith("tasks attach")) {
      seen.push(
        store.byThreadId("thr_exec")?.status ??
          store.byThreadId("thr_exec")?.thread_id ??
          null,
      );
    }
    return prevRun(args, opts);
  };
  await runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], "dispatching"); // row exists, status still dispatching
});

test("spawn timeout keeps the record dispatching without thread_id", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => {
      throw new Error("request timed out after 75s");
    },
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-unknown",
  );
  const row = store.activeByTaskKey("PLUG-1");
  assert.equal(row?.status, "dispatching");
  assert.equal(row?.thread_id, null);
});

test("spawn 5xx keeps the record (thread may exist)", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => {
      const e = new Error("HTTP 500: internal") as Error & {
        code: string | null;
        status: number;
      };
      e.code = "internal";
      e.status = 500;
      throw e;
    },
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-unknown",
  );
  assert.equal(store.activeByTaskKey("PLUG-1")?.status, "dispatching");
});

test("spawn answer without a thread id keeps the record", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => ({}),
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-unknown",
  );
  assert.equal(store.activeByTaskKey("PLUG-1")?.status, "dispatching");
});

test("cancel during dispatch: executor stopped, result cancelled", async () => {
  const { deps, store, stops, calls } = makeDeps();
  const prevRun = deps.bbCli.run.bind(deps.bbCli);
  deps.bbCli.run = async (args, opts) => {
    // a cancel lands while the finish steps are in flight
    if (args.join(" ").startsWith("tasks attach")) {
      const row = store.list()[0]!;
      store.setStatus(row.id, "cancelled");
    }
    return prevRun(args, opts);
  };
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "cancelled");
  assert.deepEqual(stops, ["thr_exec"]);
  const row = store.get(res.delegationId)!;
  assert.equal(row.status, "cancelled");
  // no «Раздано» comment for a cancelled dispatch
  assert.ok(!calls.some((c) => c.args.join(" ").startsWith("tasks comment")));
});

test("binding repair failure lands in setup_errors", async () => {
  const { deps, store } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("thread show"))
        return ok(
          JSON.stringify({
            thread: {
              parentThreadId: "thr_coord",
              parentNotifications: "off",
              visibility: "hidden",
            },
          }),
        );
      if (key.startsWith("thread update"))
        return { exitCode: 1, stdout: "", stderr: "boom" };
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.ok(res.setupErrors.some((e) => e.step === "attach"));
  assert.match(store.get(res.delegationId)!.setup_errors, /attach/);
});

test("bypass step failure lands in setup_errors", async () => {
  let presetShows = 0;
  const { deps, store } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      // Admission and both pre-spawn reads succeed; the bypass read fails.
      if (key.startsWith("tasks preset show") && ++presetShows > 3)
        return { exitCode: 1, stdout: "", stderr: "preset gone" };
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.ok(res.setupErrors.some((e) => e.step === "bypass-mode"));
  assert.equal(store.get(res.delegationId)!.status, "running");
});

test("comment failure lands in setup_errors, run still reported", async () => {
  const { deps, store } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks comment"))
        return { exitCode: 1, stdout: "", stderr: "comments closed" };
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.ok(res.setupErrors.some((e) => e.step === "comment"));
  assert.equal(store.get(res.delegationId)!.status, "running");
});

test("a ULID resolves to the key before dedup: second delegate refused", async () => {
  const { deps } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show"))
        return ok(taskShowJson("PLUG-1"));
      return defaultCli(args);
    },
  });
  const first = await runDelegate(
    { taskKey: "01ULIDEXAMPLE00000000000", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(first.taskKey, "PLUG-1");
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "task-already-delegated",
  );
});

test("unresolvable task input is refused before any dispatch", async () => {
  const { deps, calls, store, spawnArgs } = makeDeps({
    cli: (args) =>
      args.join(" ").startsWith("tasks show")
        ? {
            exitCode: 1,
            stdout: JSON.stringify({ error: { code: "task_not_found", message: "task not found" } }),
            stderr: "task not found",
          }
        : ok(),
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "01DOESNOTEXIST0000000000000", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "task-not-found",
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
  assert.ok(!calls.some((c) => c.args.join(" ").startsWith("tasks dispatch")));
});

test("configure during the dispatch window: unlinked executor gets nothing", async () => {
  // Inside the fake `threads.spawn` — the moment BB has created the
  // executor thread but the plugin has not written thread_id yet — the
  // executor's first configure sees only the fresh-dispatching marker.
  const { deps } = makeDeps();
  const executorCtx = makePluginAgentConfigurationContext({
    thread: { id: "thr_exec", title: null, parentThreadId: null },
    origin: { pluginId: null },
    project: { id: "proj_bb" },
  });
  let seenInWindow: string[] = [];
  const prevSpawn = deps.threads.spawn.bind(deps.threads);
  deps.threads.spawn = async (args) => {
    const config = buildAgentConfiguration(executorCtx, {
      injectInstructions: true,
      instructionsText: "RULE",
      probes: deps.probes,
    });
    seenInWindow = config.tools.map(String);
    return prevSpawn(args);
  };
  await runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps);
  assert.deepEqual(seenInWindow, []);
  // After the link, the delegations.row marker keeps it an executor —
  // §19.1 + §26.4: executor tools are orchestrator_helper and orchestrator_kb.
  const config = buildAgentConfiguration(executorCtx, {
    injectInstructions: true,
    instructionsText: "RULE",
    probes: deps.probes,
  });
  assert.deepEqual(config.tools, ["orchestrator_helper", "orchestrator_kb"]);
});

test("step 4: the executor's role is recorded and mirrored to metadata", async () => {
  const { deps, store, metadata } = makeDeps();
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  const row = store.threadRole("thr_exec")!;
  assert.equal(row.role, "executor");
  assert.equal(row.source, "delegate");
  assert.deepEqual(metadata, [
    { threadId: "thr_exec", set: { role: "executor" } },
  ]);
  void res;
});

test("step 4: review level delegates an auditor, correcting a hook guess", async () => {
  const { deps, store, metadata } = makeDeps({
    policyText: JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { review: { chain: ["simple"] } },
      routes: { simple: { preset: "simple", provider: "acp-devin" } },
    }),
  });
  // The hook may already have written `executor` from the bare title.
  store.setThreadRole("thr_exec", "executor", "hook");
  await runDelegate(
    { taskKey: "PLUG-1", level: "review", caller: COORDINATOR },
    deps,
  );
  const row = store.threadRole("thr_exec")!;
  assert.equal(row.role, "auditor");
  assert.equal(row.source, "delegate");
  assert.deepEqual(metadata, [
    { threadId: "thr_exec", set: { role: "auditor" } },
  ]);
});

test("a thread with role executor gets not-a-coordinator through delegate", async () => {
  const { deps, store, calls } = makeDeps();
  store.setThreadRole("thr_exec2", "executor", "hook");
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        // executor-looking facts are absent on purpose — the role alone refuses
        caller: { ...COORDINATOR, threadId: "thr_exec2" },
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "not-a-coordinator",
  );
  assert.equal(calls.length, 0);
});

test("a thread with role orchestrator delegates despite executor markers", async () => {
  const { deps, store } = makeDeps();
  store.setThreadRole("thr_exec2", "orchestrator", "hook");
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      // custom-roles §9 п.2 (PLUG-539): a parented orchestrator row reads
      // as `none`, so the executor marker here is the task-style title.
      caller: { ...COORDINATOR, threadId: "thr_exec2", parentThreadId: null, title: "PLUG-1 · task" },
    },
    deps,
  );
  assert.equal(res.ok, true);
});

test("a failed role-metadata write lands in setup_errors and retries", async () => {
  let fail = true;
  const { deps, store, metadata } = makeDeps({
    updatePluginMetadata: async () => {
      if (fail) throw new Error("metadata endpoint down");
      return {};
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.ok(res.setupErrors.some((e) => e.step === "role-metadata"));
  assert.equal(store.get(res.delegationId)!.status, "running");
  // reconcile retries it; a success clears the recorded error
  fail = false;
  const retried = await retrySetupSteps(store.get(res.delegationId)!, deps);
  assert.deepEqual(retried, []);
  assert.equal(
    store.findSetupError(store.get(res.delegationId)!, "role-metadata"),
    undefined,
  );
  assert.equal(metadata.length, 2);
});

test("dispatch refusal naming a removed model holds the route (§5.3 r19)", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => {
      const e = new Error("HTTP 400: spawn refused") as Error & {
        code: string | null;
        status: number;
        details: { reason: string };
      };
      e.code = "invalid_params";
      e.status = 400;
      e.details = { reason: "Invalid params: model not found: m-9" };
      throw e;
    },
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  assert.ok(
    store.heldGroups(Date.now()).has("simple"),
    "route name on hold for 15 minutes",
  );
  assert.equal(store.list().length, 0); // refusal still removes the record

  // the next delegate skips the held route → route-unavailable for a
  // single-route level
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-2", level: "simple", caller: COORDINATOR }, deps),
    (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
  );
});

test("dispatch refusal without a model pattern holds nothing", async () => {
  const { deps, store } = makeDeps({
    spawn: async () => {
      const e = new Error("HTTP 400: no such preset") as Error & {
        code: string | null;
        status: number;
      };
      e.code = "invalid_params";
      e.status = 400;
      throw e;
    },
  });
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller: COORDINATOR }, deps),
  );
  assert.equal(store.heldGroups(Date.now()).size, 0);
});


// ── §2.3 r24: --route anywhere, --preset one-off, reviewByLevel ───────

test("§2.3 --route outside the level chain dispatches that route", async () => {
  const { deps, store } = makeDeps();
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "complex",
      route: "simple",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.route, "simple");
  const row = store.listActive()[0]!;
  assert.equal(row.route, "simple");
  assert.equal(row.preset, "simple");
  assert.equal(row.level, "complex");
  assert.equal(row.explicit_route, 1, "explicit --route marks the row");
});

test("§2.3 --route and --preset are mutually exclusive", async () => {
  const { deps } = makeDeps();
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        route: "simple",
        preset: "one-off",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "incompatible-flags",
  );
});

test("§2.3 --preset: one-off preset → route preset:<name>, provider recorded", async () => {
  const { deps, store, calls, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              ...FULL_PRESET,
              providerId: "acp-opencode",
              permissionMode: "auto",
            },
          }),
        );
      if (key.startsWith("thread options"))
        return ok(JSON.stringify({ options: [] }));
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "complex",
      preset: "one-off",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.route, "preset:one-off");
  const row = store.listActive()[0]!;
  assert.equal(row.route, "preset:one-off");
  assert.equal(row.preset, "one-off");
  assert.equal(row.provider, "acp-opencode");
  assert.ok(
    calls.some((c) =>
      c.args.join(" ").includes("tasks preset show one-off"),
    ),
    "the dispatch reads the one-off preset",
  );
  assert.equal(spawnArgs.length, 1);
});

test("§2.3 --preset: unknown preset refused before any dispatch", async () => {
  const { deps, calls } = makeDeps({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks preset show"))
        return { exitCode: 1, stdout: "", stderr: "preset not found" };
      if (args.join(" ").startsWith("tasks show"))
        return defaultCli(args);
      return ok();
    },
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "complex",
        preset: "ghost",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "unknown-preset",
  );
  assert.ok(
    !calls.some((c) => c.args.join(" ").startsWith("tasks dispatch")),
  );
});

test("§2.3 --preset: held group of a same-provider+model route refuses it", async () => {
  // "complex" (acp-devin, model m1) shares the one-off's provider AND
  // model → its group joins the one-off's holds; "complex" held → refuse.
  const { deps } = makeDeps({
    held: [["complex", Date.now() + 60_000]],
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...FULL_PRESET, providerId: "acp-devin", modelId: "m1" },
          }),
        );
      if (key.startsWith("tasks preset list"))
        return ok(
          JSON.stringify({
            presets: [
              { name: "one-off", providerId: "acp-devin", modelId: "m1" },
              { name: "complex", providerId: "acp-devin", modelId: "m1" },
              { name: "complex-alt", providerId: "agy", modelId: "m2" },
              { name: "simple", providerId: "acp-opencode", modelId: "m3" },
            ],
          }),
        );
      if (key.startsWith("tasks show")) return defaultCli(args);
      return ok();
    },
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "complex",
        preset: "one-off",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "route-held",
  );
});

test("§2.3 --preset: a legacy-spelled held group refuses an aliased one-off", async () => {
  // A route_holds row written under the old group name keeps the old
  // spelling; the one-off's canonical groups must match it through
  // `quotaGroupAliases` → canonicalQuotaGroup, not just raw names.
  const policy = JSON.parse(POLICY_TEXT);
  policy.quotaGroupAliases = { "tab-old": "tab-b" };
  policy.routes["review-b"] = {
    preset: "preset-b",
    provider: "prov-x",
    quotaGroup: "tab-b",
  };
  const { deps } = makeDeps({
    policyText: JSON.stringify(policy),
    held: [["tab-old", Date.now() + 60_000]],
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...FULL_PRESET, providerId: "prov-x", modelId: "m1" },
          }),
        );
      if (key.startsWith("tasks preset list"))
        return ok(
          JSON.stringify({
            presets: [
              { name: "one-off", providerId: "prov-x", modelId: "m1" },
              {
                name: "preset-b",
                providerId: "prov-x",
                modelId: "m1",
              },
            ],
          }),
        );
      return defaultCli(args);
    },
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "complex",
        preset: "one-off",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "route-held",
  );
});

test("§2.3 --preset: a same-provider route on ANOTHER model stays open", async () => {
  // Same scenario but the one-off runs model swe-2-1-medium — "complex" (m1) is a
  // different quota pool, so its hold does not block the dispatch.
  const { deps, store } = makeDeps({
    held: [["complex", Date.now() + 60_000]],
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              ...FULL_PRESET,
              providerId: "acp-devin",
              modelId: "swe-2-1-medium",
              reasoningLevel: "max",
              permissionMode: "auto",
            },
          }),
        );
      if (key.startsWith("tasks preset list"))
        return ok(
          JSON.stringify({
            presets: [
              { name: "one-off", providerId: "acp-devin", modelId: "swe-2-1-medium" },
              { name: "complex", providerId: "acp-devin", modelId: "m1" },
            ],
          }),
        );
      if (key.startsWith("thread options"))
        return ok(JSON.stringify({ options: [] }));
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "complex",
      preset: "one-off",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.route, "preset:one-off");
  assert.equal(store.listActive()[0]!.route, "preset:one-off");
});

const REVIEW_POLICY = (() => {
  const p = JSON.parse(POLICY_TEXT);
  p.levels["review-mid"] = { role: "auditor", chain: ["simple"] };
  p.levels.review = { chain: ["simple"] };
  p.reviewByLevel = { simple: "review-mid" };
  return JSON.stringify(p);
})();

test("§2.3 reviewByLevel: bare --level review maps to the executor's auditor level", async () => {
  const { deps, store, calls } = makeDeps({ policyText: REVIEW_POLICY });
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(exec.id, "done");
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.level, "review-mid");
  assert.match(
    res.note ?? "",
    /review → review-mid по сложности исполнения simple/,
  );
  const row = store.listActive()[0]!;
  assert.equal(row.level, "review-mid");
  assert.ok(
    calls.some((c) =>
      c.args.join(" ").includes("review → review-mid по сложности исполнения simple"),
    ),
    "the task comment should carry the mapping note",
  );
  // The auditor level binds the auditor role.
  assert.equal(store.threadRole("thr_exec")?.role, "auditor");
});

test("§2.3 reviewByLevel: executor level missing from the map → stays review", async () => {
  // PLUG-182: the LATEST executor delegation decides — `complex` is not
  // in the map, so the review stays on `review`, not the older match.
  const { deps, store } = makeDeps({ policyText: REVIEW_POLICY });
  for (const lvl of ["simple", "complex"]) {
    const row = store.insert({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: lvl,
      route: "simple",
      preset: "simple",
      provider: "acp-opencode",
    });
    store.setStatus(row.id, "done");
  }
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.level, "review");
  assert.equal(res.note, undefined);
});

test("§2.3 reviewByLevel: a newer auditor delegation does not hide the executor", async () => {
  // The map looks at the latest EXECUTOR delegation — an auditor
  // delegation in between does not change the mapped level.
  const { deps, store } = makeDeps({ policyText: REVIEW_POLICY });
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(exec.id, "done");
  const audit = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review-mid",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(audit.id, "done");
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.level, "review-mid");
  assert.match(
    res.note ?? "",
    /review → review-mid по сложности исполнения simple/,
  );
});

test("§2.3 reviewByLevel: a release-audit delegation is not the executor", async () => {
  // PLUG-186: release.ts stores its audit delegation under the
  // `release-audit` level — roleForLevel maps it to release-auditor, not
  // executor, so the map still sees the earlier executor delegation.
  const { deps, store } = makeDeps({ policyText: REVIEW_POLICY });
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(exec.id, "done");
  const audit = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "release-audit",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(audit.id, "done");
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.level, "review-mid");
  assert.match(
    res.note ?? "",
    /review → review-mid по сложности исполнения simple/,
  );
});

test("§2.3 reviewByLevel: --route/--preset keep the caller's level (no mapping)", async () => {
  const { deps, store } = makeDeps({ policyText: REVIEW_POLICY });
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(exec.id, "done");
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "review",
      route: "simple",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.level, "review");
  assert.equal(res.note, undefined);
});

// ── §17 r26 ──────────────────────────────────────────────────────────

test("§17.3 (мелко 3): --level release-audit is refused — the pipeline alone assigns it", async () => {
  const { deps, calls, spawnArgs } = makeDeps();
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "release-audit", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "level-forbidden",
  );
  assert.equal(spawnArgs.length, 0);
  assert.equal(
    calls.filter((c) => c.args.join(" ").startsWith("tasks dispatch")).length,
    0,
  );
});

test("§17.3 (мелко 3): --preset still checks the level against the policy", async () => {
  const { deps } = makeDeps();
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "nonexistent",
        preset: "oneoff",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "unknown-level",
  );
});

test("§17.2 (e2e 2): round numbers count executor-role delegations only", async () => {
  const { deps, store } = makeDeps();
  // Round 1: an executor finished; a review (auditor-role) delegation ran
  // after it — the NEXT executor round is 2, not 3.
  const execRow = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
    round: 1,
  });
  store.setStatus(execRow.id, "done");
  const reviewRow = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "review",
    route: "simple",
    preset: "simple",
    provider: "p",
    round: 1,
  });
  store.setStatus(reviewRow.id, "done");
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.equal(store.get(res.delegationId)!.round, 2);
});

test("§17.2 (e2e 6): a dispatch refusal comments the reason on the task", async () => {
  const { deps, calls } = makeDeps({
    spawn: async () => {
      const e = new Error(
        "HTTP 400: spawn refused",
      ) as Error & { code: string | null; status: number; details: { reason: string } };
      e.code = "invalid_params";
      e.status = 400;
      e.details = { reason: 'reasoning level "extreme" unknown' };
      throw e;
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  const comment = calls.find(
    (c) =>
      c.args.join(" ").startsWith("tasks comment PLUG-1") &&
      c.args.join(" ").includes("отклонена"),
  );
  assert.ok(comment, "the refusal reason is recorded as a task comment");
  assert.ok(comment!.args.join(" ").includes("reasoning level"));
});

test("§17.2 (мелко 4): the reissue route budget is per round, not per task", async () => {
  const { store } = makeDeps();
  const r1 = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
    round: 1,
  });
  store.setStatus(r1.id, "stalled");
  const r1b = store.reissue(r1.id, {
    route: "simple-alt",
    preset: "preset-alt",
    provider: "agy",
  })!;
  store.setStatus(r1b.id, "done");
  const r2 = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
    round: 2,
  });
  store.setStatus(r2.id, "stalled");
  const r2b = store.reissue(r2.id, {
    route: "complex",
    preset: "preset-c",
    provider: "agy",
  })!;
  assert.deepEqual(
    [...store.routesUsedByTask("PLUG-1", 1)].sort(),
    ["simple-alt"],
    "round 1 sees only its own auto-reissues",
  );
  assert.deepEqual(
    [...store.routesUsedByTask("PLUG-1", 2)].sort(),
    ["complex"],
  );
  assert.deepEqual(
    [...store.routesUsedByTask("PLUG-1")].sort(),
    ["complex", "simple-alt"],
    "the unscoped call still answers every reissue",
  );
  assert.ok(r2b.id > r1b.id);
});

test("§17.2 r26 (PLUG-211 С2/мелко 2): the reissue reserve counts one reissue CHAIN", () => {
  const { store } = makeDeps();
  // executor chain at round 1: root `simple`, its auto-reissue burned
  // `simple-alt`
  const exec = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
    round: 1,
  });
  store.setStatus(exec.id, "stalled");
  const re1 = store.reissue(exec.id, {
    route: "simple-alt",
    preset: "preset-alt",
    provider: "agy",
  })!;
  store.setStatus(re1.id, "stalled");
  // a review chain in the SAME round number — review and audit rows
  // share the executor's round space (§17.2 e2e 2) but form their own
  // chain: their burned route must not eat the executor's reserve.
  const review = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "review",
    route: "strict",
    preset: "strict",
    provider: "p",
    round: 1,
  });
  store.setStatus(review.id, "stalled");
  const re2 = store.reissue(review.id, {
    route: "simple",
    preset: "simple",
    provider: "acp-devin",
  })!;
  store.setStatus(re2.id, "stalled");

  assert.deepEqual(
    [...store.chainUsedRoutes(store.get(re1.id)!, { reissuesOnly: true })].sort(),
    ["simple-alt"],
    "the executor chain sees only its own auto-reissues — the review's `simple` reissue does not eat its reserve",
  );
  assert.deepEqual(
    [...store.chainUsedRoutes(store.get(re2.id)!, { reissuesOnly: true })].sort(),
    ["simple"],
    "the review chain counts its own reissue",
  );
  assert.deepEqual(
    [...store.chainUsedRoutes(store.get(re1.id)!)].sort(),
    ["simple", "simple-alt"],
    "the explicit-restart rule counts the whole chain (root included)",
  );
});

// ── §4.1 r28 (PLUG-237): «задача без кода» --no-code ──────────────────

test("§4.1 r28: --no-code marks the row and adds the no-code instruction line", async () => {
  const { deps, store, spawnArgs } = makeDeps();
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", noCode: true, caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  const row = store.get(res.delegationId)!;
  assert.equal(row.no_code, 1);
  assert.match(
    String(spawnArgs[0]!.prompt),
    /задача без кода: файлы репозитория не менять, не коммитить; итог — отчёт/,
  );
});

test("§4.1 r28: a delegate without the flag is an ordinary dispatch", async () => {
  const { deps, store, spawnArgs } = makeDeps();
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(store.get(res.delegationId)!.no_code, 0);
  assert.doesNotMatch(String(spawnArgs[0]!.prompt), /задача без кода/);
});

test("PLUG-319: delegate --instructions >1500 chars is not silently dropped", async () => {
  const { deps, store, spawnArgs } = makeDeps();
  const longInstructions = "Important directive: " + "A".repeat(2500);
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      instructions: longInstructions,
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(store.get(res.delegationId)!.status, "running");
  const prompt = String(spawnArgs[0]!.prompt);
  assert.ok(
    prompt.includes(longInstructions),
    "prompt must include full instructions even when > 1500 chars",
  );
});

test("PLUG-319: delegate preserves both long instructions (>1500 chars) and attachLine", async () => {
  const { deps, store, spawnArgs } = makeDeps();
  const longInstructions = "Direct instructions: " + "B".repeat(2000);
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      instructions: longInstructions,
      attach: ["src/file1.ts", "src/file2.ts"],
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(store.get(res.delegationId)!.status, "running");
  const prompt = String(spawnArgs[0]!.prompt);
  assert.ok(
    prompt.includes(longInstructions),
    "prompt must include full instructions",
  );
  assert.ok(
    prompt.includes("src/file1.ts, src/file2.ts"),
    "prompt must include attach line",
  );
});

test("§4.1 r28: a new delegate without the flag resets the mark", async () => {
  const { deps, store } = makeDeps();
  const first = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", noCode: true, caller: COORDINATOR },
    deps,
  );
  assert.equal(store.get(first.delegationId)!.no_code, 1);
  store.setStatus(first.delegationId, "done");
  const second = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(
    store.get(second.delegationId)!.no_code,
    0,
    "заход 2 без флага — снова обычная раздача",
  );
});

test("§4.1 r28: a reissue inherits no_code, a second hop keeps it", async () => {
  const { deps, store, spawnArgs } = makeDeps();
  const row = store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
    noCode: true,
  });
  store.setStatus(row.id, "stalled");
  const re1 = store.reissue(row.id, {
    route: "simple",
    preset: "simple",
    provider: "acp-devin",
  })!;
  assert.equal(re1.no_code, 1, "reissue inherits the mark");
  // the reissued dispatch also carries the instruction line
  await dispatchToRoute(re1, {}, deps);
  assert.match(String(spawnArgs.at(-1)!.prompt), /задача без кода/);
  // a second hop in the chain keeps it too
  store.setStatus(re1.id, "stalled");
  const re2 = store.reissue(re1.id, {
    route: "simple",
    preset: "simple",
    provider: "acp-devin",
  })!;
  assert.equal(re2.no_code, 1);
});

test("§4 r30 (б): the seed prompt repeats BB's buildSeedPrompt sections in order", () => {
  const prompt = buildSeedPrompt({
    task: { key: "PLUG-1", title: "do it", description: "the body" },
    project: { name: "main", linkedBbProjectId: "proj_bb" },
    subtasks: [{ key: "PLUG-2", title: "sub", status: "todo" }],
    attachments: [{ fileName: "spec.md", id: "att_1" }],
    recentComments: [
      {
        authorName: "cli",
        kind: "user",
        createdAt: "2026-11-12",
        body: "note",
      },
    ],
    presetInstructions: "preset line",
    extraInstructions: "extra line",
  });
  assert.match(prompt, /^# PLUG-1 · do it\n/);
  const order = [
    "## Description",
    "## Project context",
    "## Sub-tasks",
    "## Attachments",
    "## Recent comments",
    "## Report-back contract",
    "## Preset instructions",
    "## Additional instructions",
  ];
  let at = -1;
  for (const section of order) {
    const i = prompt.indexOf(section);
    assert.ok(i > at, `${section} must be present and in order`);
    at = i;
  }
  // attachments are listed with the fetch line, never downloaded
  assert.match(
    prompt,
    /- spec\.md · att_1\n {2}Fetch with: bb tasks attachment get att_1 --out <path>/,
  );
  assert.match(prompt, /- PLUG-2 · sub \(todo\)/);
  assert.match(prompt, /### cli · user · 2026-11-12\n\nnote/);
  assert.match(prompt, /- Name: main\n- Linked bb project: proj_bb/);
});

test("§4 r30 (б): empty seed sections collapse; optional ones are absent", () => {
  const prompt = buildSeedPrompt({
    task: { key: "PLUG-1", title: "t" },
    project: {},
    subtasks: [],
    attachments: [],
    recentComments: [],
  });
  assert.match(prompt, /## Description\n\nNo description provided\./);
  assert.match(prompt, /## Sub-tasks\n\nNone\./);
  assert.match(prompt, /## Attachments\n\nNone\./);
  assert.match(prompt, /## Recent comments\n\nNone\./);
  assert.match(prompt, /- Linked bb project: Not linked/);
  assert.ok(!prompt.includes("## Preset instructions"));
  assert.ok(!prompt.includes("## Additional instructions"));
});

test("§4 r30 (б): truncateToWidth clips by display width — CJK and emoji count 2", () => {
  assert.equal(truncateToWidth("abc", 2), "ab");
  assert.equal(truncateToWidth("", 120), "");
  // a wide grapheme past the limit is dropped whole, never halved
  assert.equal(truncateToWidth("ab界c", 3), "ab");
  assert.equal(truncateToWidth("ab界c", 4), "ab界");
  assert.equal(truncateToWidth("a🚀b", 2), "a");
  assert.equal(truncateToWidth("a🚀b", 3), "a🚀");
  // the delegated title is `KEY · title` at display width <= 120
  const long = delegatedThreadTitle("PLUG-1", "x".repeat(300));
  assert.equal(long.length, 120);
  assert.ok(long.startsWith("PLUG-1 · "));
  const cjk = delegatedThreadTitle("PLUG-1", "界".repeat(200));
  // 9 ASCII + 55 wide graphemes = display width 119 <= 120
  assert.equal(cjk, `PLUG-1 · ${"界".repeat(55)}`);
});

test("§4 r30 (а): a non-Devin preset without modelId/reasoningLevel still spawns — BB defaults apply (§2.3 test 5)", async () => {
  const policy = JSON.parse(POLICY_TEXT);
  policy.routes.simple.provider = "acp-opencode";
  const { deps, spawnArgs } = makeDeps({
    policyText: JSON.stringify(policy),
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "acp-opencode",
              modelId: null,
              reasoningLevel: null,
              permissionMode: "full",
              environmentKind: "project-default",
            },
          }),
        );
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.equal(spawnArgs.length, 1);
  // the fields are left unset, not refused — BB picks the defaults
  assert.equal(spawnArgs[0]!.model, undefined);
  assert.equal(spawnArgs[0]!.reasoningLevel, undefined);
  assert.equal(spawnArgs[0]!.providerId, "acp-opencode");
});

test("§4 r30 (в): a system.config failure is dispatch-unknown — spawn never attempted", async () => {
  const { deps, store, spawnArgs } = makeDeps({
    primaryHostId: async () => {
      throw new Error("system.config unavailable");
    },
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...FULL_PRESET, environmentKind: "new-worktree" },
          }),
        );
      return defaultCli(args);
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-unknown",
  );
  // the row stays dispatching without thread_id for the §7 reconcile
  const rows = store.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "dispatching");
  assert.equal(rows[0]!.thread_id, null);
  assert.equal(spawnArgs.length, 0);
});

test("§4 r30 (в): an empty primaryHostId is an explicit refusal", async () => {
  const { deps, store, spawnArgs } = makeDeps({
    primaryHostId: async () => "",
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...FULL_PRESET, environmentKind: "new-worktree" },
          }),
        );
      return defaultCli(args);
    },
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /no default machine/.test((e as OrchestratorError).message),
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
});

test("§4 r30 п.4: a thread show read error performs NO threads.update", async () => {
  const { deps, updates, calls, store } = makeDeps({
    cli: (args) => {
      if (args.join(" ").startsWith("thread show"))
        return { exitCode: 1, stdout: "", stderr: "server down" };
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  // the read failure is a setup error, not a dispatch failure — but a
  // blind update would send ownership-assigned, so none may happen
  assert.equal(res.status, "running");
  assert.ok(res.setupErrors.some((s) => s.step === "attach"));
  assert.deepEqual(updates, []);
  assert.ok(
    !calls.some((c) => c.args.join(" ").startsWith("thread update")),
    "no CLI re-apply either",
  );
  assert.match(store.get(res.delegationId)!.setup_errors, /"attach"/);
});

test("§4 r30 (г): a failed tasks-attach is retried by retrySetupSteps", async () => {
  let attachCalls = 0;
  const { deps, store, calls } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks attach")) {
        attachCalls++;
        if (attachCalls === 1)
          return { exitCode: 1, stdout: "", stderr: "db locked" };
      }
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.ok(res.setupErrors.some((s) => s.step === "tasks-attach"));

  const retried = await retrySetupSteps(
    store.get(res.delegationId)!,
    deps,
  );
  assert.equal(attachCalls, 2, "the reconcile retried the attach");
  assert.deepEqual(retried, []);
  assert.doesNotMatch(
    store.get(res.delegationId)!.setup_errors,
    /tasks-attach/,
  );
  assert.ok(
    calls.some(
      (c) => c.args.join(" ") === "tasks update PLUG-1 --status in_progress",
    ),
    "the retried attach also moves the task to in_progress",
  );
});

test("§4 r30 (е 2): a record gone mid-dispatch still stops the spawned thread", async () => {
  let st: import("../src/store.js").DelegationStore;
  const h = makeDeps({
    cli: (args) => {
      // the record vanishes mid-dispatch (a remove that is NOT a cancel)
      if (args.join(" ").startsWith("tasks attach")) {
        const row = st.list()[0];
        if (row) st.remove(row.id);
      }
      return defaultCli(args);
    },
  });
  st = h.store;
  // r30 (в): the dispatch is refused — the record is dropped and the
  // caller gets `dispatch-failed`; no «Раздано» comment is written.
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      h.deps,
    ),
    (e: unknown) => {
      assert.equal((e as { code?: string }).code, "dispatch-failed");
      return true;
    },
  );
  assert.ok(h.stops.includes("thr_exec"), "unsupervised executor stopped");
  assert.ok(
    !h.calls.some(
      (c) =>
        c.args[0] === "tasks" &&
        c.args[1] === "comment" &&
        c.args.join(" ").includes("Раздано"),
    ),
    "no «Раздано» comment for a refused dispatch",
  );
});

test("§4 r30 (в): empty modelId/reasoningLevel in the preset are not passed to spawn", async () => {
  const policy = JSON.parse(POLICY_TEXT);
  policy.routes.simple.provider = "acp-opencode";
  const h = makeDeps({
    policyText: JSON.stringify(policy),
    cli: (args) => {
      if (args.join(" ").startsWith("tasks preset show")) {
        return ok(
          JSON.stringify({
            preset: {
              ...FULL_PRESET,
              providerId: "acp-opencode",
              modelId: "",
              reasoningLevel: "",
            },
          }),
        );
      }
      return defaultCli(args);
    },
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    h.deps,
  );
  assert.equal(res.status, "running");
  const spawn = h.spawnArgs[0]!;
  assert.equal(spawn.model, undefined, "empty modelId → BB default");
  assert.equal(spawn.reasoningLevel, undefined);
});

// ── §22.2 (r33.1): база копии — только опубликованная цель ────────────

const WT_PRESET = {
  ...FULL_PRESET,
  environmentKind: "new-worktree",
  machineId: "host_1",
  baseBranch: "main",
};

const gitR = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** bare `origin` + a cloned working repo on `main` (§22.2 test env). */
function makeClone() {
  const base = makeTempDir("d22-");
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  execFileSync("git", ["init", "--bare", origin]);
  execFileSync("git", ["init", seed]);
  for (const [k, v] of [
    ["user.email", "a@b.c"],
    ["user.name", "T"],
  ]) gitR(seed, ["config", k, v]);
  writeFileSync(join(seed, "f.txt"), "one\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "one"]);
  gitR(seed, ["branch", "-M", "main"]);
  gitR(seed, ["remote", "add", "origin", origin]);
  gitR(seed, ["push", "-u", "origin", "main"]);
  execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const repo = join(base, "copy");
  execFileSync("git", ["clone", "-q", origin, repo]);
  for (const [k, v] of [
    ["user.email", "a@b.c"],
    ["user.name", "T"],
  ]) gitR(repo, ["config", k, v]);
  return { base, origin, repo };
}

const projectListJson = (repo: string) =>
  JSON.stringify([
    {
      id: "proj_bb",
      sources: [
        {
          type: "local_path",
          path: repo,
          isDefault: true,
          hostId: "host_1",
        },
      ],
    },
  ]);

const wtCli = (repo: string) => (args: string[]) => {
  const key = args.join(" ");
  if (key.startsWith("project list")) return ok(projectListJson(repo));
  if (key.startsWith("tasks preset show"))
    return ok(JSON.stringify({ preset: WT_PRESET }));
  return defaultCli(args);
};

const commitLocal = (repo: string, name = "local.txt") => {
  writeFileSync(join(repo, name), "local\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "local"]);
  return gitR(repo, ["rev-parse", "HEAD"]);
};

test("§22.2: первая раздача — fetch + база origin/<base>, не локальный main", async () => {
  const { repo } = makeClone();
  commitLocal(repo); // локальный main впереди origin/main
  const { deps, spawnArgs } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "origin/main" },
  );
});

test("§22.2: --from main с незапушенными — from-unpublished", async () => {
  const { repo } = makeClone();
  commitLocal(repo);
  const { deps } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        from: "main",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /from-unpublished: 1 коммитов не в origin\/main и не из этой задачи/.test(
        (e as Error).message,
      ),
  );
});

test("§22.2: --from ветки спеки координатора — проходит, база всё равно origin", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "spec-1"]);
  commitLocal(repo);
  gitR(repo, ["checkout", "main"]);
  const { deps, spawnArgs, store } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      from: "spec-1",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.status, "running");
  assert.equal(store.get(res.delegationId)!.continue_from, "spec-1");
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "origin/main" },
  );
});

test("§22.2: fetch упал — base-unavailable", async () => {
  const { repo } = makeClone();
  gitR(repo, ["remote", "set-url", "origin", "/nonexistent-nowhere.git"]);
  const { deps } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /base-unavailable:/.test((e as Error).message),
  );
});

test("§22.2: новый заход без --from — от вершины прошлого захода", async () => {
  const { repo } = makeClone();
  const { deps, store, spawnArgs } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  const r1 = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  const sha = "c".repeat(40);
  store.setRoundResult(r1.delegationId, {
    branch: "w",
    sha,
    commits: 1,
    dirty: false,
  });
  store.setStatus(r1.delegationId, "done");
  const r2 = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  const row2 = store.get(r2.delegationId)!;
  assert.equal(row2.round, 2);
  assert.equal(row2.continue_from, sha);
  assert.deepEqual(
    (spawnArgs[1]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "origin/main" },
  );
});

test("§22.2: далёкий хост — проверки пропускаются, база как в пресете + строка «база не проверена»", async () => {
  const { repo } = makeClone();
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: { ...WT_PRESET, machineId: "host_remote" },
          }),
        );
      if (key.startsWith("project list")) return ok(projectListJson(repo));
      return defaultCli(args);
    },
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "main" },
  );
  // §22.2: the skip is named in the delegate response.
  assert.equal(
    res.baseUnchecked,
    "база не проверена: целевая машина — не эта",
  );
});

test("§22.2: нет local_path на целевом хосте — пропуск со строкой", async () => {
  const { repo: _r } = makeClone();
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(JSON.stringify({ preset: WT_PRESET }));
      // A project list that resolves no local_path source for proj_bb.
      if (key.startsWith("project list"))
        return ok(JSON.stringify([{ id: "proj_bb", sources: [] }]));
      return defaultCli(args);
    },
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "main" },
  );
  assert.equal(
    res.baseUnchecked,
    "база не проверена: у проекта нет источника local_path на целевой машине",
  );
});

test("§22.2 (ревью): --from refs/heads/main — та же ветка, тот же отказ", async () => {
  const { repo } = makeClone();
  commitLocal(repo);
  const { deps } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        from: "refs/heads/main",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /from-unpublished: 1 коммитов не в origin\/main и не из этой задачи/.test(
        (e as Error).message,
      ),
  );
});

test("§22.2 (ревью): --from HEAD на main — нормализуется к main и отказывает", async () => {
  const { repo } = makeClone();
  commitLocal(repo);
  const { deps } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        from: "HEAD",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /from-unpublished:/.test((e as Error).message),
  );
});

/** Записывает в журнал задачу PLUG-2, влитую в `into` через
 * `bb orchestrator merge`: её коммиты — «из задачи» по контракту §22.2. */
const recordMergedTask = (
  store: ReturnType<typeof makeDeps>["store"],
  into: string,
  continueFrom: string,
  taskTip: string,
  mergeSha: string,
) => {
  const other = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "s",
    preset: "s",
    provider: "p",
    continueFrom,
  });
  store.setRoundResult(other.id, {
    branch: "task-w",
    sha: taskTip,
    commits: 1,
    dirty: false,
  });
  store.setMerged(other.id, { into, sha: mergeSha });
  // `insert` starts `dispatching` — a fresh dispatching row in the
  // caller's project would fail the coordinator check (§3).
  store.setStatus(other.id, "done");
};

test("§22.2 (ревью): merge-коммит `bb orchestrator merge` на main — «из задачи», проходит", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "task-w"]);
  const taskTip = commitLocal(repo, "task.txt");
  gitR(repo, ["checkout", "main"]);
  const originTip = gitR(repo, ["rev-parse", "origin/main"]);
  gitR(repo, ["merge", "--no-ff", "task-w", "-m", "merge PLUG-2 r1"]);
  const mergeSha = gitR(repo, ["rev-parse", "HEAD"]);
  const { deps, store } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  recordMergedTask(store, "main", originTip, taskTip, mergeSha);
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      from: "main",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.status, "running");
});

test("§22.2: cross-project delegate with task projectId matching linkedBbProjectId exempts legacy merge under coordinator's project", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "task-w"]);
  const taskTip = commitLocal(repo, "task.txt");
  gitR(repo, ["checkout", "main"]);
  const originTip = gitR(repo, ["rev-parse", "origin/main"]);
  gitR(repo, ["merge", "--no-ff", "task-w", "-m", "merge PLUG-2 r1"]);
  const mergeSha = gitR(repo, ["rev-parse", "HEAD"]);
  const { deps, store } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  // Older delegation of another task merged under coordinator's project proj_main
  recordMergedTask(store, "main", originTip, taskTip, mergeSha);
  // Coordinator is in proj_main, task projectId is explicitly proj_bb (matching linkedBbProjectId)
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      projectId: "proj_bb",
      level: "simple",
      from: "main",
      caller: COORDINATOR, // projectId: "proj_main"
    },
    deps,
  );
  assert.equal(res.status, "running");
});

test("§22.2 (ревью): merge-коммит без записанного merged_sha — exempt по родителю-вершине задачи", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "task-w"]);
  const taskTip = commitLocal(repo, "task.txt");
  gitR(repo, ["checkout", "main"]);
  const originTip = gitR(repo, ["rev-parse", "origin/main"]);
  gitR(repo, ["merge", "--no-ff", "task-w", "-m", "merge PLUG-2 r1"]);
  const mergeSha = gitR(repo, ["rev-parse", "HEAD"]);
  const { deps, store, db } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  // merged_sha не записан (старая запись до r33.1) — merge всё равно
  // опознаётся: его второй родитель — вершина задачи.
  const other = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "s",
    preset: "s",
    provider: "p",
    continueFrom: originTip,
  });
  store.setRoundResult(other.id, {
    branch: "task-w",
    sha: taskTip,
    commits: 1,
    dirty: false,
  });
  store.setMerged(other.id, { into: "main", sha: mergeSha });
  db.prepare(
    "UPDATE delegations SET merged_sha = NULL WHERE id = ?",
  ).run(other.id);
  store.setStatus(other.id, "done");
  const res = await runDelegate(
    {
      taskKey: "PLUG-1",
      level: "simple",
      from: "main",
      caller: COORDINATOR,
    },
    deps,
  );
  assert.equal(res.status, "running");
});

test("§22.2 (ревью): чужой коммит под merge задачи — не «из задачи», отказ", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "task-w"]);
  const taskTip = commitLocal(repo, "task.txt");
  gitR(repo, ["checkout", "main"]);
  commitLocal(repo, "foreign.txt"); // F — на main, вне диапазона задачи
  gitR(repo, ["merge", "--no-ff", "task-w", "-m", "merge PLUG-2 r1"]);
  const mergeSha = gitR(repo, ["rev-parse", "HEAD"]);
  const { deps, store } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  const originTip = gitR(repo, ["rev-parse", "origin/main"]);
  recordMergedTask(store, "main", originTip, taskTip, mergeSha);
  // Старый `--not <task sha>` прятал F под вершиной задачи; диапазоны
  // C..R закрывают только коммиты самой задачи — F остаётся и отказывает.
  await assert.rejects(
    runDelegate(
      {
        taskKey: "PLUG-1",
        level: "simple",
        from: "main",
        caller: COORDINATOR,
      },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "dispatch-failed" &&
      /from-unpublished: 1 коммитов не в origin\/main и не из этой задачи/.test(
        (e as Error).message,
      ),
  );
});

test("§22.2 (ревью): local_path без hostId — источник считается этой машиной", async () => {
  const { repo } = makeClone();
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("project list"))
        return ok(
          JSON.stringify([
            {
              id: "proj_bb",
              sources: [{ type: "local_path", path: repo, isDefault: true }],
            },
          ]),
        );
      if (key.startsWith("tasks preset show"))
        return ok(JSON.stringify({ preset: WT_PRESET }));
      return defaultCli(args);
    },
    cmd: createCmd(),
    // hostId не определён (""): pre-hostfield источник без hostId всё
    // равно резолвится — раньше проверка молча пропускалась.
    localHostId: async () => "",
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "origin/main" },
  );
});

test("§22.2 (ревью): единственный local_path без isDefault — резолвится", async () => {
  const { repo } = makeClone();
  const { deps, spawnArgs } = makeDeps({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("project list"))
        return ok(
          JSON.stringify([
            {
              id: "proj_bb",
              sources: [
                { type: "local_path", path: repo, hostId: "host_1" },
                { type: "git_remote", url: "x" },
              ],
            },
          ]),
        );
      if (key.startsWith("tasks preset show"))
        return ok(JSON.stringify({ preset: WT_PRESET }));
      return defaultCli(args);
    },
    cmd: createCmd(),
    localHostId: async () => "host_1",
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(
    (spawnArgs[0]!.environment as { workspace: { baseBranch: unknown } })
      .workspace.baseBranch,
    { kind: "named", name: "origin/main" },
  );
});

test("§22.1 (ревью): раздача обновляет снимок leaks репо проекта", async () => {
  const { repo } = makeClone();
  const seen: { repo: string; projectId: string }[] = [];
  const { deps } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    localHostId: async () => "host_1",
    leaksSnapshot: (r, pid) => {
      seen.push({ repo: r, projectId: pid });
    },
  });
  await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.deepEqual(seen, [{ repo, projectId: "proj_bb" }]);
});

test("§34.6 (ADR-0037): architect level enforces noCode: true and records no_code: 1", async () => {
  const policyWithArchitect = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      architect: { role: "architect", chain: ["arch-route"] },
      simple: { chain: ["simple"] },
    },
    routes: {
      "arch-route": { preset: "simple", provider: "acp-devin" },
      simple: { preset: "simple", provider: "acp-devin" },
    },
  });
  const { deps, store } = makeDeps({
    policyText: policyWithArchitect,
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "architect", caller: COORDINATOR, noCode: false },
    deps,
  );
  assert.equal(res.ok, true);
  const row = store.get(res.delegationId)!;
  assert.equal(row.no_code, 1);
});

test("§34.6 (ADR-0037): design_check appends design_check_packet and applies isReview", async () => {
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      architect: { role: "architect", chain: ["r1", "r2"] },
    },
    routes: {
      r1: { preset: "simple", provider: "acp-devin", model: "m1" },
      r2: { preset: "simple", provider: "acp-devin", model: "m2" },
    },
  });
  const { deps, store, spawnArgs } = makeDeps({
    policyText: policy,
  });
  store.insertTask({
    taskKey: "ARCH-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "architect",
  });
  store.transitionTask({
    taskKey: "ARCH-1",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "design_check",
    toStatus: "running",
    actor: "coordinator",
    reason: "testing design_check",
    updates: {
      payload: JSON.stringify({
        last_executor_route: "r1",
        last_executor_provider: "p1",
        last_executor_model: "m1",
        design_check_packet: "### PACKET CONTENT ###",
      }),
    },
  });

  const res = await runDelegate(
    { taskKey: "ARCH-1", level: "architect", caller: COORDINATOR, instructions: "Original instructions" },
    deps,
  );
  assert.equal(res.ok, true);
  // Reviewer ≠ executor -> r2 picked instead of r1
  assert.equal(res.route, "r2");
  const row = store.get(res.delegationId)!;
  assert.equal(row.no_code, 1);
  const prompt = spawnArgs[0]?.prompt as string;
  assert.ok(prompt?.includes("### PACKET CONTENT ###"));
  assert.ok(prompt?.includes("Original instructions"));
});

test("cross-project delegation preserves task projectId in delegation row, attach and spawn (PLUG-395)", async () => {
  const { deps, store, spawnArgs } = makeDeps({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks show")) {
        return ok(
          JSON.stringify({
            task: { id: "task-smk-99", key: "SMK-99", title: "smoke", description: "body", status: "todo" },
            project: { name: "isolated", linkedBbProjectId: "proj_isolated" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      }
      return defaultCli(args);
    },
  });
  store.insertTask({
    taskKey: "SMK-99",
    projectId: "proj_isolated",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "simple",
  });

  const res = await runDelegate(
    {
      taskKey: "SMK-99",
      level: "simple",
      caller: COORDINATOR, // COORDINATOR.projectId is "proj_main"
      projectId: "proj_isolated",
    },
    deps,
  );
  assert.equal(res.ok, true);
  const row = store.get(res.delegationId)!;
  // Delegation row must carry task's project ID, NOT coordinator's project ID
  assert.equal(row.project_id, "proj_isolated");
  // Threads spawn must also carry task's project ID
  assert.equal(spawnArgs[0]?.projectId, "proj_isolated");
});

// ── §2.3 r34.15–r34.18 (PLUG-438): the Devin-subagent preset contract ──

const devinPresetCli =
  (byName: Record<string, Record<string, unknown>>) => (args: string[]) => {
    const key = args.join(" ");
    if (key.startsWith("tasks preset show")) {
      const name = args[3] ?? "";
      const preset = byName[name];
      if (preset) return ok(JSON.stringify({ preset }));
    }
    if (key.startsWith("tasks preset list"))
      return ok(
        JSON.stringify({
          presets: Object.entries(byName).map(([name, p]) => ({ name, ...p })),
        }),
      );
    return defaultCli(args);
  };

test("§2.3 PLUG-438 (1): an acp-devin swe-2-1-medium/max preset reaches threads.spawn with the pair", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: devinPresetCli({ complex: { ...FULL_PRESET } }),
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "complex", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.equal(spawnArgs.length, 1);
  assert.equal(spawnArgs[0]!.providerId, "acp-devin");
  assert.equal(spawnArgs[0]!.model, "swe-2-1-medium");
  assert.equal(spawnArgs[0]!.reasoningLevel, "max");
});

test("§2.3 PLUG-524 (C1): devin-preset exports and direct whitelist checks", () => {
  assert.equal(DEVIN_SUBAGENT_MODEL_ID, "swe-2-1-medium");
  assert.equal(DEVIN_SUBAGENT_REASONING, "max");
  assert.equal(DEVIN_OPUS_5_5_MODEL_ID, "claude-opus-5-5-medium");
  assert.deepEqual(DEVIN_OPUS_5_5_REASONING_LEVELS, ["high", "xhigh", "max"]);
  for (const level of DEVIN_OPUS_5_5_REASONING_LEVELS) {
    const preset = {
      providerId: "acp-devin",
      modelId: DEVIN_OPUS_5_5_MODEL_ID,
      reasoningLevel: level,
    };
    assert.equal(devinPresetViolation("opus", preset, T_EN), null);
    assert.doesNotThrow(() => assertDevinPreset("opus", preset, T_EN));
  }
});

for (const level of ["high", "xhigh", "max"] as const) {
  test(`§2.3 PLUG-524 (C1): acp-devin claude-opus-5-5-medium/${level} reaches threads.spawn with the exact pair`, async () => {
    const { deps, spawnArgs } = makeDeps({
      cli: devinPresetCli({
        complex: {
          ...FULL_PRESET,
          providerId: "acp-devin",
          modelId: "claude-opus-5-5-medium",
          reasoningLevel: level,
        },
      }),
    });
    const res = await runDelegate(
      { taskKey: "PLUG-1", level: "complex", caller: COORDINATOR },
      deps,
    );
    assert.equal(res.status, "running");
    assert.equal(spawnArgs.length, 1);
    assert.equal(spawnArgs[0]!.providerId, "acp-devin");
    assert.equal(spawnArgs[0]!.model, "claude-opus-5-5-medium");
    assert.equal(spawnArgs[0]!.reasoningLevel, level);
  });
}

test("§2.3 ADR-0088: acp-devin preset swe-2-flash-medium/medium reaches threads.spawn", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: devinPresetCli({
      complex: {
        ...FULL_PRESET,
        providerId: "acp-devin",
        modelId: "swe-2-flash-medium",
        reasoningLevel: "medium",
      },
    }),
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "complex", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.equal(spawnArgs.length, 1);
  assert.equal(spawnArgs[0]!.model, "swe-2-flash-medium");
  assert.equal(spawnArgs[0]!.reasoningLevel, "medium");
});

const DEVIN_BAD_PRESETS: [string, Record<string, unknown>, RegExp][] = [
  ["swe-2", { modelId: "swe-2", reasoningLevel: "max" }, /swe-2\/max$/],
  ["swe-2-high", { modelId: "swe-2-high", reasoningLevel: "max" }, /swe-2-high\/max$/],
  ["swe-2-flash-medium", { modelId: "swe-2-flash-medium", reasoningLevel: "max" }, /swe-2-flash-medium\/max$/],
  ["swe-2-flash-medium low (ADR-0088)", { modelId: "swe-2-flash-medium", reasoningLevel: "low" }, /swe-2-flash-medium\/low$/],
  ["swe-2-flash-medium high (ADR-0088)", { modelId: "swe-2-flash-medium", reasoningLevel: "high" }, /swe-2-flash-medium\/high$/],
  ["swe-2-flash-medium empty reasoningLevel (ADR-0088)", { modelId: "swe-2-flash-medium", reasoningLevel: "" }, /swe-2-flash-medium\/—$/],
  ["swe-2-flash-medium no reasoningLevel (ADR-0088)", { modelId: "swe-2-flash-medium", reasoningLevel: null }, /swe-2-flash-medium\/—$/],
  ["swe-2-1-medium high (PLUG-524 C2)", { modelId: "swe-2-1-medium", reasoningLevel: "high" }, /swe-2-1-medium\/high$/],
  ["xhigh", { modelId: "swe-2-1-medium", reasoningLevel: "xhigh" }, /swe-2-1-medium\/xhigh$/],
  ["no reasoningLevel", { modelId: "swe-2-1-medium", reasoningLevel: null }, /swe-2-1-medium\/—$/],
  ["no modelId", { modelId: null, reasoningLevel: "max" }, /—\/max$/],
  ["claude-opus-5-5-medium medium (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "medium" }, /claude-opus-5-5-medium\/medium$/],
  ["claude-opus-5-5-medium low (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "low" }, /claude-opus-5-5-medium\/low$/],
  ["claude-opus-5-5-medium default (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "default" }, /claude-opus-5-5-medium\/default$/],
  ["claude-opus-5-5-medium empty reasoningLevel (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "" }, /claude-opus-5-5-medium\/—$/],
  ["claude-opus-5-5-medium no reasoningLevel (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: null }, /claude-opus-5-5-medium\/—$/],
  ["claude-opus-5-medium max (PLUG-524 C2)", { modelId: "claude-opus-5-medium", reasoningLevel: "max" }, /claude-opus-5-medium\/max$/],
];

for (const [name, fields, shown] of DEVIN_BAD_PRESETS) {
  test(`§2.3 PLUG-438 (2): acp-devin preset ${name} → devin-preset-contract, no spawn, no next route`, async () => {
    const { deps, store, calls, spawnArgs } = makeDeps({
      cli: devinPresetCli({
        complex: { ...FULL_PRESET, ...fields },
        "complex-alt": { ...FULL_PRESET, providerId: "agy", modelId: "m2" },
      }),
    });
    await assert.rejects(
      runDelegate(
        { taskKey: "PLUG-1", level: "complex", caller: COORDINATOR },
        deps,
      ),
      (e: unknown) => {
        const err = e as OrchestratorError;
        assert.equal(err.code, "devin-preset-contract");
        assert.match(
          err.message,
          /^пресет complex: для acp-devin нужны modelId swe-2-1-medium с reasoningLevel max, swe-2-flash-medium с reasoningLevel medium или modelId claude-opus-5-5-medium с reasoningLevel high, xhigh или max, в пресете: /,
        );
        assert.match(err.message, shown);
        return true;
      },
    );
    assert.equal(spawnArgs.length, 0);
    const cmds = calls.map((c) => c.args.join(" "));
    assert.ok(!cmds.some((c) => c.startsWith("tasks preset show complex-alt")), "no next route of the chain");
    assert.ok(!cmds.some((c) => c.startsWith("tasks dispatch")));
    assert.equal(store.listActive().length, 0, "the record is removed (onDispatchFailure: remove)");
    assert.ok(
      cmds.some((c) => c.startsWith("tasks comment PLUG-1") && c.includes("devin")),
      "the refusal is commented on the task (§17.2)",
    );
  });
}

test("§2.3 PLUG-438 (3): a one-off --preset on acp-devin with the old model is refused before spawn", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: devinPresetCli({
      "one-off": { ...FULL_PRESET, modelId: "swe-2", reasoningLevel: "max" },
      complex: { ...FULL_PRESET },
    }),
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "complex", preset: "one-off", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "devin-preset-contract",
  );
  assert.equal(spawnArgs.length, 0);
});

test("§2.3 PLUG-438 (3): --route onto an acp-devin route with a bad preset is refused before spawn", async () => {
  const { deps, spawnArgs } = makeDeps({
    cli: devinPresetCli({
      complex: { ...FULL_PRESET, reasoningLevel: "high" },
    }),
  });
  await assert.rejects(
    runDelegate(
      { taskKey: "PLUG-1", level: "simple", route: "complex", caller: COORDINATOR },
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "devin-preset-contract",
  );
  assert.equal(spawnArgs.length, 0);
});

test("§2.3 PLUG-438 (5): another provider's preset without modelId/reasoningLevel still dispatches", async () => {
  const policy = JSON.parse(POLICY_TEXT);
  policy.routes.simple.provider = "acp-opencode";
  const { deps, spawnArgs } = makeDeps({
    policyText: JSON.stringify(policy),
    cli: devinPresetCli({
      simple: {
        ...FULL_PRESET,
        providerId: "acp-opencode",
        modelId: null,
        reasoningLevel: null,
      },
    }),
  });
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.equal(spawnArgs[0]!.providerId, "acp-opencode");
  assert.equal(spawnArgs[0]!.model, undefined);
});


test("PLUG-432: resolveSpecAmendBase accepts only the pre-tip or clean docs descendants", async () => {
  const dir = makeTempDir("spec-amend-base-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  git(["add", "."]);
  git(["commit", "-qm", "code: base"]);
  const beforeCode = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 2;\n");
  git(["commit", "-qam", "code: pre amendment tip"]);
  const pre = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "docs/specs/spec.md"), "# v1\n");
  git(["add", "docs/specs/spec.md"]);
  git(["commit", "-qm", "docs: amendment v1"]);
  const v1 = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 3;\n");
  writeFileSync(join(dir, "docs/specs/spec.md"), "# mixed\n");
  git(["commit", "-qam", "mixed: code and docs"]);
  const mixed = git(["rev-parse", "HEAD"]);

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.insertTask({
    taskKey: "AMEND-BASE",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  } as any);
  store.updateTask("AMEND-BASE", {
    payload: JSON.stringify({ pre_spec_amend_sha: pre, spec_amend_started_at: 100 }),
  } as any);
  const row = store.insert({
    taskKey: "AMEND-BASE",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "spec",
    route: "simple",
    preset: "simple",
    provider: "p",
    now: 200,
  });
  store.setStatus(row.id, "done");
  db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(v1, row.id);

  const task = store.getTask("AMEND-BASE")!;
  const cmd = createCmd();
  const fallback = await resolveSpecAmendBase(store, cmd, dir, task, null);
  assert.deepEqual(fallback, { ok: true, baseSha: v1 });
  assert.deepEqual(await resolveSpecAmendBase(store, cmd, dir, task, v1), { ok: true, baseSha: v1 });
  assert.deepEqual(await resolveSpecAmendBase(store, cmd, dir, task, pre), { ok: true, baseSha: pre });

  const nonDescendant = await resolveSpecAmendBase(store, cmd, dir, task, beforeCode);
  assert.equal(nonDescendant.ok, false);
  assert.equal(nonDescendant.reason, "base-mismatch");
  assert.equal(nonDescendant.baseSha, v1);
  const mixedDescendant = await resolveSpecAmendBase(store, cmd, dir, task, mixed);
  assert.equal(mixedDescendant.ok, false);
  assert.equal(mixedDescendant.reason, "base-mismatch");
  assert.equal(mixedDescendant.baseSha, v1);

  // PLUG-480 §31.9 п.6.1: custom spec level (role: "spec") is recognized via isSpecLevel(policy, row.level)
  const customTaskRef = "AMEND-CUSTOM-SPEC";
  store.insertTask({
    taskKey: customTaskRef,
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    route: "feature",
    level: "complex",
  } as any);
  store.updateTask(customTaskRef, {
    payload: JSON.stringify({ pre_spec_amend_sha: pre, spec_amend_started_at: 100 }),
  } as any);
  const customRow = store.insert({
    taskKey: customTaskRef,
    coordinatorThreadId: "thr_c",
    projectId: "proj_m",
    level: "doc_spec",
    route: "simple",
    preset: "simple",
    provider: "p",
    now: 200,
  });
  store.setStatus(customRow.id, "done");
  db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(v1, customRow.id);
  const customPolicy = {
    version: 1,
    levels: {
      doc_spec: { role: "spec", chain: ["simple"] },
      complex: { chain: ["simple"] },
    },
    routes: { simple: { preset: "simple", provider: "p" } },
  } as any;
  const customTask = store.getTask(customTaskRef)!;
  assert.deepEqual(
    await resolveSpecAmendBase(store, cmd, dir, customTask, null, customPolicy),
    { ok: true, baseSha: v1 },
  );
});


function setupSpecAmendRepo() {
  const dir = makeTempDir("spec-amend-delegate-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  git(["add", "."]);
  git(["commit", "-qm", "code: base"]);
  const beforeCode = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 2;\n");
  git(["commit", "-qam", "code: pre amendment tip"]);
  const pre = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "docs/specs/spec.md"), "# v1\n");
  git(["add", "docs/specs/spec.md"]);
  git(["commit", "-qm", "docs: amendment v1"]);
  const v1 = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "app.ts"), "export const v = 3;\n");
  writeFileSync(join(dir, "docs/specs/spec.md"), "# mixed\n");
  git(["commit", "-qam", "mixed: code and docs"]);
  const mixed = git(["rev-parse", "HEAD"]);
  return { dir, beforeCode, pre, v1, mixed };
}

function specPolicyText() {
  const policy = JSON.parse(POLICY_TEXT);
  policy.levels.spec = { chain: ["simple"] };
  return JSON.stringify(policy);
}

function insertSpecAmendTask(store: DelegationStore, key: string, pre: string) {
  store.insertTask({
    taskKey: key,
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  } as any);
  store.updateTask(key, {
    payload: JSON.stringify({ pre_spec_amend_sha: pre, spec_amend_started_at: 100 }),
  } as any);
}

function insertDoneSpecResult(store: DelegationStore, key: string, sha: string) {
  const row = store.insert({
    taskKey: key,
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "spec",
    route: "simple",
    preset: "simple",
    provider: "p",
    now: 200,
  });
  store.setStatus(row.id, "done");
  (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(sha, row.id);
}

test("PLUG-432: runDelegate uses validated amendment bases and rejects invalid bases before insert", async () => {
  const repo = setupSpecAmendRepo();
  const make = () => makeDeps({
    cmd: createCmd(),
    repoRoot: repo.dir,
    policyText: specPolicyText(),
  });

  for (const [key, explicitFrom] of [
    ["AMEND-E2E-FALLBACK", undefined],
    ["AMEND-E2E-EXPLICIT", repo.v1],
  ] as const) {
    const { deps, store } = make();
    insertSpecAmendTask(store, key, repo.pre);
    insertDoneSpecResult(store, key, repo.v1);
    const res = await runDelegate(
      { taskKey: key, level: "spec", caller: COORDINATOR, ...(explicitFrom ? { from: explicitFrom } : {}) },
      deps,
    );
    assert.equal(res.ok, true);
    assert.equal(store.get(res.delegationId)!.continue_from, repo.v1);
  }

  for (const [key, params, expectedBase] of [
    ["AMEND-E2E-FRESH", { fresh: true }, repo.v1],
    ["AMEND-E2E-NONDESC", { from: repo.beforeCode }, repo.v1],
    ["AMEND-E2E-MIXED", { from: repo.mixed }, repo.v1],
  ] as const) {
    const { deps, store } = make();
    insertSpecAmendTask(store, key, repo.pre);
    insertDoneSpecResult(store, key, repo.v1);
    const before = store.delegationsByTask(key).length;
    const err = await runDelegate(
      { taskKey: key, level: "spec", caller: COORDINATOR, ...params },
      deps,
    ).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "spec-amend-base-mismatch", `${key}: ${err?.message}`);
    assert.match(err!.message, new RegExp(`--from ${expectedBase}`));
    assert.equal(store.delegationsByTask(key).length, before, `${key}: refusal happened before store.insert`);
  }

  {
    const { deps, store } = make();
    const key = "AMEND-E2E-RULE15";
    insertSpecAmendTask(store, key, repo.pre);
    insertDoneSpecResult(store, key, repo.mixed);
    const res = await runDelegate({ taskKey: key, level: "spec", caller: COORDINATOR }, deps);
    assert.equal(res.ok, true);
    assert.equal(store.get(res.delegationId)!.continue_from, repo.pre);
  }
});

test("PLUG-480: opening a post-code spec amendment rejects a base without the proven code tip before insert", async () => {
  const dir = makeTempDir("plug480-open-delegate-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "root\n");
  git(["add", "."]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/spec.md"), "# S1\n");
  git(["add", "docs/specs/spec.md"]);
  git(["commit", "-qm", "docs: accepted spec"]);
  const s1 = git(["rev-parse", "HEAD"]);
  git(["checkout", "-qb", "task-code", s1]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/code.ts"), "export const delivered = true;\n");
  git(["add", "src/code.ts"]);
  git(["commit", "-qm", "feat: delivered code"]);
  const c = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "docs/specs/spec.md"), "# S1\n\nrewrite docs only\n");
  git(["commit", "-qam", "docs: clean rewrite"]);
  const docsDescendant = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "main"]);
  writeFileSync(join(dir, "docs/specs/main.md"), "main after S1 without C\n");
  git(["add", "docs/specs/main.md"]);
  git(["commit", "-qm", "docs: unrelated task code is absent"]);
  const m = git(["rev-parse", "HEAD"]);

  const makeTask = (key: string) => {
    const { deps, store } = makeDeps({
      cmd: createCmd(),
      repoRoot: dir,
      policyText: specPolicyText(),
    });
    // §31.9 PLUG-480 п.3.3 applies with an active work graph only; `off`
    // keeps r33 behaviour (review #4879).
    deps.workGraphMode = "shadow";
    store.insertTask({
      taskKey: key,
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
    } as any);
    store.saveSpecContract({
      taskKey: key,
      projectId: "proj_main",
      kind: "behavior_change",
      specPath: "docs/specs/spec.md",
      specSha: s1,
      approvalId: `appr:${key}`,
    });
    store.updateTask(key, {
      result_sha: null,
      payload: JSON.stringify({ previous_spec_sha: s1 }),
    } as any);
    const codeRow = store.insert({
      taskKey: key,
      coordinatorThreadId: "thr_coord",
      projectId: "proj_main",
      level: "complex",
      route: "simple",
      preset: "simple",
      provider: "p",
      now: 100,
    });
    store.setStatus(codeRow.id, "done");
    (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(c, codeRow.id);
    return { deps, store };
  };

  {
    const key = "P480-OPEN-BAD";
    const { deps, store } = makeTask(key);
    const before = store.delegationsByTask(key).length;
    const err = await runDelegate(
      { taskKey: key, level: "spec", caller: COORDINATOR, from: m },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);
    assert.equal(err?.code, "spec-amend-base-mismatch");
    assert.match(err!.message, new RegExp(`--from ${c}`));
    assert.equal(store.delegationsByTask(key).length, before);
  }

  for (const [key, from, expected] of [
    ["P480-OPEN-C", c, c],
    ["P480-OPEN-DOCS", docsDescendant, docsDescendant],
  ] as const) {
    const { deps, store } = makeTask(key);
    const res = await runDelegate(
      { taskKey: key, level: "spec", caller: COORDINATOR, from },
      deps,
    );
    assert.equal(res.ok, true);
    assert.equal(store.get(res.delegationId)!.continue_from, expected);
  }
});

function setupPlug480ReviewRepo() {
  const dir = makeTempDir("plug480-review-delegate-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "root\n");
  git(["add", "."]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/spec.md"), "# S1\n");
  git(["add", "docs/specs/spec.md"]);
  git(["commit", "-qm", "docs: accepted spec"]);
  const s1 = git(["rev-parse", "HEAD"]);

  git(["checkout", "-qb", "task-code", s1]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/code.ts"), "export const delivered = true;\n");
  git(["add", "src/code.ts"]);
  git(["commit", "-qm", "feat: delivered code"]);
  const c = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "docs/specs/spec.md"), "# S2\n\nvalid rewrite\n");
  git(["commit", "-qam", "docs: valid rewrite"]);
  const s2 = git(["rev-parse", "HEAD"]);

  git(["checkout", "-q", "main"]);
  writeFileSync(join(dir, "docs/specs/main.md"), "main after S1 without C\n");
  git(["add", "docs/specs/main.md"]);
  git(["commit", "-qm", "docs: main without task code"]);
  const m = git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "docs/specs/spec.md"), "# bad S2\n\nrewrite from wrong base\n");
  git(["commit", "-qam", "docs: wrong-base rewrite"]);
  const badS2 = git(["rev-parse", "HEAD"]);
  const remoteBase = makeTempDir("plug480-review-origin-");
  const origin = join(remoteBase, "origin.git");
  execFileSync("git", ["init", "--bare", origin]);
  git(["remote", "add", "origin", origin]);
  git(["push", "-q", "-u", "origin", "main"]);
  execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  return { dir, s1, c, s2, m, badS2 };
}

function insertPlug480StuckTask(
  store: DelegationStore,
  key: string,
  repo: ReturnType<typeof setupPlug480ReviewRepo>,
  node: "spec" | "spec_review",
) {
  const linkedProjectId = JSON.parse(taskShowJson(key)).project.linkedBbProjectId as string;
  store.insertTask({
    taskKey: key,
    projectId: linkedProjectId,
    coordinatorThreadId: COORDINATOR.threadId,
    route: "feature",
    level: "complex",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: linkedProjectId,
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key}`,
  });
  store.updateTask(key, {
    node,
    status: "running",
    result_sha: null,
    payload: JSON.stringify({
      pre_spec_amend_sha: repo.m,
      previous_spec_sha: repo.s1,
      spec_amend_started_at: 100,
    }),
  } as any);
  insertDoneExecutorResult(store, key, repo.c);
}

function plug480ReviewDeps(repo: ReturnType<typeof setupPlug480ReviewRepo>) {
  const made = specReviewDeps(repo.dir);
  made.deps.workGraphMode = "shadow";
  return made;
}

test("PLUG-480 review regression: bare review auto-promoted to spec_review cannot bypass the amendment base invariant", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-BARE-BASE-M";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480StuckTask(store, key, repo, "spec");
  const beforeDelegations = store.delegationsByTask(key).length;

  const err = await runDelegate(
    {
      taskKey: key,
      level: "review",
      caller: COORDINATOR,
      baseSha: repo.m,
      from: repo.badS2,
    },
    deps,
  ).then(() => null, (e) => e as OrchestratorError);

  assert.equal(err?.code, "spec-review-invalid-range");
  assert.equal(err?.details?.reason, "amend-base-mismatch");
  assert.equal(err?.details?.nextCommand, `bb orchestrator delegate ${key} --level spec --from ${repo.c}`);
  assert.match(err!.message, /baseSha обязан равняться восстановленной pre_spec_amend_sha/);
  assert.equal(store.delegationsByTask(key).length, beforeDelegations, "refusal must happen before store.insert");
  assert.ok(store.listTransitions(key).some((row) => row.reason === "spec-amend-base-recovered"), "the stuck base must be recovered before the invariant is enforced");
});

test("PLUG-480 acceptance 9 e2e: delegate --level spec automatically recovers a stuck amendment before insert", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-AUTO-SPEC";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480StuckTask(store, key, repo, "spec");
  const before = store.getTask(key)!;
  const enteredAt = before.entered_at;

  const res = await runDelegate(
    { taskKey: key, level: "spec", caller: COORDINATOR },
    deps,
  );

  assert.equal(res.ok, true);
  const after = store.getTask(key)!;
  const payload = JSON.parse(after.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, repo.c);
  assert.equal(after.result_sha, repo.c);
  assert.equal(after.entered_at, enteredAt);
  assert.equal(after.node, "spec");
  assert.equal(after.status, "running");
  assert.equal(store.get(res.delegationId)!.continue_from, repo.c);
  assert.ok(store.listTransitions(key).some((row) => row.reason === "spec-amend-base-recovered"));
  assert.ok(!store.listTransitions(key).some((row) => row.reason === "dequeue" || row.actor === "dequeue"));
});

test("PLUG-480 acceptance 9 e2e: delegate --level review --kind spec_review automatically recovers a stuck amendment", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-AUTO-SPEC-REVIEW";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480StuckTask(store, key, repo, "spec_review");
  const before = store.getTask(key)!;
  const enteredAt = before.entered_at;

  const res = await runDelegate(
    {
      taskKey: key,
      level: "review",
      kind: "spec_review",
      caller: COORDINATOR,
      baseSha: repo.c,
      from: repo.s2,
    },
    deps,
  );

  assert.equal(res.ok, true);
  const after = store.getTask(key)!;
  const payload = JSON.parse(after.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, repo.c);
  assert.equal(after.result_sha, repo.c);
  assert.equal(after.entered_at, enteredAt);
  const row = store.get(res.delegationId)!;
  const attach = attachOf(row);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, repo.c);
  assert.equal(attach.headSha, repo.s2);
  assert.ok(store.listTransitions(key).some((transition) => transition.reason === "spec-amend-base-recovered"));
  assert.ok(!store.listTransitions(key).some((transition) => transition.reason === "dequeue" || transition.actor === "dequeue"));
});

test("PLUG-432: after amendment abort the next code delegation continues from the pre-code base", async () => {
  const repo = setupSpecAmendRepo();
  const { deps, store } = makeDeps({
    cmd: createCmd(),
    repoRoot: repo.dir,
    policyText: specPolicyText(),
  });
  const key = "AMEND-ABORT-CODE-BASE";
  store.insertTask({
    taskKey: key,
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  } as any);
  store.updateTask(key, {
    payload: JSON.stringify({ spec_amend_aborted_base_sha: repo.pre }),
  } as any);
  const res = await runDelegate({ taskKey: key, level: "complex", caller: COORDINATOR }, deps);
  assert.equal(res.ok, true);
  assert.equal(store.get(res.delegationId)!.continue_from, repo.pre);
});

// ── §35.8 (PLUG-442): automatic spec_review recognition ───────────────

const SPEC_REVIEW_POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: {
    review: { chain: ["simple"] },
    simple: { chain: ["simple"] },
    complex: { chain: ["simple"] },
    spec: { role: "spec", chain: ["simple"] },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-devin" },
  },
});

function setupSpecReviewClone() {
  const { repo } = makeClone();
  const baseSha = gitR(repo, ["rev-parse", "origin/main"]);
  gitR(repo, ["checkout", "-qb", "spec-work"]);
  mkdirSync(join(repo, "docs/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/specs/auto.md"), "# Auto spec\n§1 requirement\n");
  gitR(repo, ["add", "docs/specs/auto.md"]);
  gitR(repo, ["commit", "-qm", "docs: auto spec"]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  return { repo, baseSha, headSha };
}

function specReviewDeps(repo: string) {
  return makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    repoRoot: repo,
    localHostId: async () => "host_1",
    policyText: SPEC_REVIEW_POLICY,
  });
}

function attachOf(row: { attach: string | null }): Record<string, unknown> {
  return row.attach ? JSON.parse(row.attach) as Record<string, unknown> : {};
}

test("§35.8 bare review on a clean docs range is promoted to spec_review with inferred base/head", async () => {
  const { repo, baseSha, headSha } = setupSpecReviewClone();
  const { deps, store } = specReviewDeps(repo);
  const res = await runDelegate(
    { taskKey: "PLUG-442A", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  const attach = attachOf(store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, baseSha);
  assert.equal(attach.headSha, headSha);
  assert.deepEqual(attach.specPaths, ["docs/specs/auto.md"]);
  assert.equal(store.get(res.delegationId)!.continue_from, headSha);
});

test("§35.8 explicit kind review is never promoted to spec_review", async () => {
  const { repo } = setupSpecReviewClone();
  const { deps, store } = specReviewDeps(repo);
  const res = await runDelegate(
    { taskKey: "PLUG-442B", level: "review", kind: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.notEqual(attachOf(store.get(res.delegationId)!).kind, "spec_review");
});

test("§35.8 bare review on a range containing code stays an ordinary review", async () => {
  const { repo } = setupSpecReviewClone();
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/code.ts"), "export const x = 1;\n");
  gitR(repo, ["add", "src/code.ts"]);
  gitR(repo, ["commit", "-qm", "code in range"]);
  const { deps, store } = specReviewDeps(repo);
  const res = await runDelegate(
    { taskKey: "PLUG-442C", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  assert.notEqual(attachOf(store.get(res.delegationId)!).kind, "spec_review");
});

test("§35.8 review on a spec_review graph node infers the range without explicit flags", async () => {
  const { repo, baseSha, headSha } = setupSpecReviewClone();
  const { deps, store } = specReviewDeps(repo);
  store.insertTask({
    taskKey: "PLUG-442D",
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  });
  store.updateTask("PLUG-442D", { node: "spec_review", status: "running" } as any);
  const res = await runDelegate(
    { taskKey: "PLUG-442D", level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  const attach = attachOf(store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, baseSha);
  assert.equal(attach.headSha, headSha);
});

test("§35.8 bare review over an accepted spec_sha infers the new docs-only amendment range", async () => {
  const { repo, headSha: acceptedSha } = setupSpecReviewClone();
  writeFileSync(join(repo, "docs/specs/auto.md"), "# Auto spec\n§1 requirement\n§2 amendment\n");
  gitR(repo, ["add", "docs/specs/auto.md"]);
  gitR(repo, ["commit", "-qm", "docs: amend accepted spec"]);
  const amendedSha = gitR(repo, ["rev-parse", "HEAD"]);
  const key = "PLUG-442E";
  const { deps, store } = specReviewDeps(repo);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/auto.md",
    specSha: acceptedSha,
    approvalId: `appr:proj_bb:${key}:${acceptedSha}:1`,
  });

  const res = await runDelegate(
    { taskKey: key, level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  const attach = attachOf(store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, acceptedSha);
  assert.equal(attach.headSha, amendedSha);
});

test("§35.8 bare review over a code result_sha infers the clean docs tail above it", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-qb", "spec-after-code"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/feature.ts"), "export const feature = true;\n");
  gitR(repo, ["add", "src/feature.ts"]);
  gitR(repo, ["commit", "-qm", "feat: implementation"]);
  const codeSha = gitR(repo, ["rev-parse", "HEAD"]);
  mkdirSync(join(repo, "docs/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/specs/after-code.md"), "# After code\n§1 amendment\n");
  gitR(repo, ["add", "docs/specs/after-code.md"]);
  gitR(repo, ["commit", "-qm", "docs: amendment after code"]);
  const docsSha = gitR(repo, ["rev-parse", "HEAD"]);

  const key = "PLUG-442F";
  const { deps, store } = specReviewDeps(repo);
  store.insertTask({
    taskKey: key,
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  });
  store.updateTask(key, { result_sha: codeSha } as any);

  const res = await runDelegate(
    { taskKey: key, level: "review", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  const attach = attachOf(store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, codeSha);
  assert.equal(attach.headSha, docsSha);
});

function setupSpecReviewChainClone() {
  const { repo } = makeClone();
  const baseSha = gitR(repo, ["rev-parse", "origin/main"]);
  gitR(repo, ["checkout", "-qb", "spec-chain"]);
  mkdirSync(join(repo, "docs/specs"), { recursive: true });
  const commitDoc = (name: string) => {
    writeFileSync(join(repo, `docs/specs/chain-${name}.md`), `# Chain ${name}\n§1 requirement\n`);
    gitR(repo, ["add", `docs/specs/chain-${name}.md`]);
    gitR(repo, ["commit", "-qm", `docs: chain ${name}`]);
    return gitR(repo, ["rev-parse", "HEAD"]);
  };
  const d1 = commitDoc("one");
  const d2 = commitDoc("two");
  const d3 = commitDoc("three");
  const d4 = commitDoc("four");
  return { repo, baseSha, d1, d2, d3, d4 };
}

function insertDoneExecutorResult(store: DelegationStore, key: string, sha: string) {
  const row = store.insert({
    taskKey: key,
    coordinatorThreadId: "thr_coord",
    projectId: "proj_bb",
    level: "complex",
    route: "simple",
    preset: "simple",
    provider: "p",
    now: 200,
  });
  store.setStatus(row.id, "done");
  (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(sha, row.id);
}

test("§35.8 spec_review head resolution follows (headSha | from) > continueFrom > HEAD and rejects conflicting heads", async () => {
  const chain = setupSpecReviewChainClone();
  const runCase = async (opts: {
    key: string;
    continueSha?: string;
    delegate?: { headSha?: string; from?: string };
    expectedHead: string;
  }) => {
    const { deps, store } = specReviewDeps(chain.repo);
    if (opts.continueSha) insertDoneExecutorResult(store, opts.key, opts.continueSha);
    const res = await runDelegate(
      {
        taskKey: opts.key,
        level: "review",
        caller: COORDINATOR,
        ...(opts.delegate ?? {}),
      } as any,
      deps,
    );
    assert.equal(res.status, "running");
    const row = store.get(res.delegationId)!;
    const attach = attachOf(row);
    assert.equal(attach.kind, "spec_review", opts.key);
    assert.equal(attach.headSha, opts.expectedHead, opts.key);
    assert.equal(row.continue_from, opts.expectedHead, opts.key);
  };

  await runCase({
    key: "PLUG-442H1",
    continueSha: chain.d3,
    delegate: { headSha: chain.d2 },
    expectedHead: chain.d2,
  });
  await runCase({
    key: "PLUG-442H2",
    continueSha: chain.d3,
    delegate: { from: chain.d2 },
    expectedHead: chain.d2,
  });
  await runCase({
    key: "PLUG-442H3",
    continueSha: chain.d3,
    delegate: { headSha: chain.d2, from: chain.d2 },
    expectedHead: chain.d2,
  });
  await runCase({
    key: "PLUG-442H4",
    continueSha: chain.d2,
    expectedHead: chain.d2,
  });
  await runCase({
    key: "PLUG-442H5",
    expectedHead: chain.d4,
  });

  // §31.9/§35.8: different explicit heads are contradictory input, not a priority choice.
  const mismatchKey = "PLUG-442H6";
  const { deps, store } = specReviewDeps(chain.repo);
  insertDoneExecutorResult(store, mismatchKey, chain.d3);
  const before = store.list().length;
  await assert.rejects(
    runDelegate(
      {
        taskKey: mismatchKey,
        level: "review",
        caller: COORDINATOR,
        headSha: chain.d1,
        from: chain.d2,
      } as any,
      deps,
    ),
    (e: unknown) => (e as OrchestratorError).code === "spec-head-mismatch",
  );
  assert.equal(store.list().length, before, "conflicting heads refuse before store.insert");
});

test("§35.8 an explicit baseSha wins over task results and merge-base inference", async () => {
  const chain = setupSpecReviewChainClone();
  const key = "PLUG-442I";
  const { deps, store } = specReviewDeps(chain.repo);
  insertDoneExecutorResult(store, key, chain.d3);
  const res = await runDelegate(
    { taskKey: key, level: "review", baseSha: chain.d1, caller: COORDINATOR },
    deps,
  );
  assert.equal(res.status, "running");
  const attach = attachOf(store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, chain.d1);
  assert.equal(attach.headSha, chain.d3);
});

test("§35.8 node-derived spec_review hard-fails invalid ranges instead of degrading to review", async () => {
  const makeFixture = (variant: "code" | "no-spec" | "empty") => {
    if (variant === "code") {
      const fixture = setupSpecReviewClone();
      mkdirSync(join(fixture.repo, "src"), { recursive: true });
      writeFileSync(join(fixture.repo, "src/code.ts"), "export const invalid = true;\n");
      gitR(fixture.repo, ["add", "src/code.ts"]);
      gitR(fixture.repo, ["commit", "-qm", "code after docs"]);
      return { repo: fixture.repo };
    }
    const { repo } = makeClone();
    gitR(repo, ["checkout", "-qb", "spec-invalid"]);
    if (variant === "no-spec") {
      writeFileSync(join(repo, "README.md"), "# Companion only\n");
      gitR(repo, ["add", "README.md"]);
      gitR(repo, ["commit", "-qm", "docs: companion without normative spec"]);
    }
    return { repo };
  };

  for (const variant of ["code", "no-spec", "empty"] as const) {
    const key = `PLUG-442J-${variant.toUpperCase()}`;
    const fixture = makeFixture(variant);
    const { deps, store } = specReviewDeps(fixture.repo);
    store.insertTask({
      taskKey: key,
      projectId: "proj_bb",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
    });
    store.updateTask(key, { node: "spec_review", status: "running" } as any);
    const before = store.list().length;
    const err = await runDelegate(
      { taskKey: key, level: "review", caller: COORDINATOR },
      deps,
    ).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "spec-review-invalid-range", `${variant}: ${err?.message}`);
    assert.equal(store.list().length, before, `${variant}: refusal happened before store.insert`);
  }
});

test("PLUG-480 review regression: first shadow admission with surviving contract/code evidence validates --from before insert", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-FIRST-SHADOW-BAD-BASE";
  const { deps, store } = plug480ReviewDeps(repo);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key}`,
  });
  insertDoneExecutorResult(store, key, repo.c);
  const beforeDelegations = store.delegationsByTask(key).length;

  const err = await runDelegate(
    { taskKey: key, level: "spec", caller: COORDINATOR, from: repo.m },
    deps,
  ).then(() => null, (e) => e as OrchestratorError);

  assert.equal(err?.code, "spec-amend-base-mismatch");
  assert.match(err!.message, /не содержит доказанную кодовую вершину/);
  assert.equal(store.delegationsByTask(key).length, beforeDelegations, "invalid base must be rejected before store.insert");
  assert.equal(store.getTask(key), null, "the read-only evidence view must not materialize task_queue");
});

test("PLUG-480 review regression: first shadow admission accepts the proven code tip as the amendment base", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-FIRST-SHADOW-GOOD-BASE";
  const { deps, store } = plug480ReviewDeps(repo);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key}`,
  });
  insertDoneExecutorResult(store, key, repo.c);
  const beforeDelegations = store.delegationsByTask(key).length;

  const res = await runDelegate(
    { taskKey: key, level: "spec", caller: COORDINATOR, from: repo.c },
    deps,
  );

  assert.equal(res.ok, true);
  assert.equal(store.delegationsByTask(key).length, beforeDelegations + 1);
  assert.equal(store.get(res.delegationId)!.continue_from, repo.c);
  assert.equal(store.getTask(key), null, "delegate itself still does not create the shadow task row");
});

test("PLUG-480 review regression: missing git context rejects post-code spec opening before insert", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-MISSING-GIT-CONTEXT";
  const { deps, store } = plug480ReviewDeps(repo);
  deps.cmd = undefined;
  deps.repoRoot = undefined;
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key}`,
  });
  insertDoneExecutorResult(store, key, repo.c);
  const beforeDelegations = store.delegationsByTask(key).length;

  const err = await runDelegate(
    { taskKey: key, level: "spec", caller: COORDINATOR, from: repo.c },
    deps,
  ).then(() => null, (e) => e as OrchestratorError);

  assert.equal(err?.code, "git-error");
  assert.match(err!.message, /post-code evidence/);
  assert.equal(store.delegationsByTask(key).length, beforeDelegations, "git-error must happen before store.insert");
  assert.equal(store.getTask(key), null);
});

test("PLUG-480 review regression: a spec task with no surviving post-code evidence may open without git context", async () => {
  const { deps, store } = makeDeps({ policyText: specPolicyText() });
  const key = "P480-PRE-CODE-NO-GIT";
  const res = await runDelegate(
    { taskKey: key, level: "spec", caller: COORDINATOR },
    deps,
  );
  assert.equal(res.ok, true);
  assert.equal(store.get(res.delegationId)!.task_key, key);
});

function addDivergentCodeTip(repo: ReturnType<typeof setupPlug480ReviewRepo>, name: string): string {
  const git = (args: string[]) => execFileSync("git", args, { cwd: repo.dir, encoding: "utf8" }).trim();
  const current = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  git(["checkout", "-qb", name, repo.s1]);
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  writeFileSync(join(repo.dir, "src", `${name}.ts`), `export const ${name.replace(/[^a-z0-9]/gi, "_")} = 1;\n`);
  git(["add", "."]);
  git(["commit", "-qm", `feat: divergent ${name}`]);
  const sha = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", current]);
  return sha;
}

function insertPlug480AcceptedTask(store: DelegationStore, key: string, s1: string, route = "feature") {
  store.insertTask({
    taskKey: key,
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route,
    level: "complex",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: s1,
    approvalId: `appr:${key}`,
  });
  store.updateTask(key, { node: "review", status: "running", result_sha: null, payload: null } as any);
}

test("PLUG-480 review #4879: graph mode off keeps r33 spec delegation — completed code + --from <main> passes", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-OFF-FROM-MAIN";
  const { deps, store } = specReviewDeps(repo.dir);
  deps.workGraphMode = "off";
  insertPlug480AcceptedTask(store, key, repo.s1);
  insertDoneExecutorResult(store, key, repo.c);
  const before = store.getTask(key)!;

  const res = await runDelegate({ taskKey: key, level: "spec", caller: COORDINATOR, from: repo.m }, deps);

  assert.equal(res.ok, true);
  assert.equal(store.get(res.delegationId)!.continue_from, repo.m, "off mode does not rewrite --from to the code tip");
  const after = store.getTask(key)!;
  assert.equal(after.payload, before.payload, "off mode writes no amendment/recovery payload");
  assert.ok(!store.listTransitions(key).some((row) => row.reason.startsWith("spec-amend")));
});

test("PLUG-480 review #4879: graph mode off with diverging completed code tips does not refuse spec delegation", async () => {
  const repo = setupPlug480ReviewRepo();
  const taskRef = "P480-OFF-DIVERGENT";
  const c2 = addDivergentCodeTip(repo, "off-divergent");
  const { deps, store } = specReviewDeps(repo.dir);
  deps.workGraphMode = "off";
  insertPlug480AcceptedTask(store, taskRef, repo.s1);
  insertDoneExecutorResult(store, taskRef, repo.c);
  insertDoneExecutorResult(store, taskRef, c2);

  const res = await runDelegate({ taskKey: taskRef, level: "spec", caller: COORDINATOR }, deps);

  assert.equal(res.ok, true, "no spec-amend-code-tip-ambiguous in off mode");
  assert.equal(store.get(res.delegationId)!.level, "spec");
});

test("PLUG-480 review #4879: graph mode off skips the git-error pre-check even without git context", async () => {
  const repo = setupPlug480ReviewRepo();
  const key = "P480-OFF-NO-GIT";
  const { deps, store } = specReviewDeps(repo.dir);
  deps.workGraphMode = "off";
  deps.cmd = undefined;
  deps.repoRoot = undefined;
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key}`,
  });
  insertDoneExecutorResult(store, key, repo.c);

  const res = await runDelegate({ taskKey: key, level: "spec", caller: COORDINATOR }, deps);
  assert.equal(res.ok, true);
});

test("PLUG-480 review #4879: shadow task without an accepted contract S1 delegates spec from main after code", async () => {
  const repo = setupPlug480ReviewRepo();
  const taskRef = "P480-SHADOW-NO-S1";
  const { deps, store } = plug480ReviewDeps(repo);
  store.insertTask({
    taskKey: taskRef,
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route: "fix",
    level: "complex",
  } as any);
  store.updateTask(taskRef, { node: "review", status: "running", result_sha: null } as any);
  insertDoneExecutorResult(store, taskRef, repo.c);
  const c2 = addDivergentCodeTip(repo, "no-s1-divergent");
  insertDoneExecutorResult(store, taskRef, c2);

  const res = await runDelegate({ taskKey: taskRef, level: "spec", caller: COORDINATOR, from: repo.m }, deps);

  assert.equal(res.ok, true, "без S1 проверка открытия правки после кода не применяется (§31.9 PLUG-480 п. 3.3)");
  assert.equal(store.get(res.delegationId)!.continue_from, repo.m);
  assert.equal(JSON.parse(store.getTask(taskRef)!.payload ?? "{}").pre_spec_amend_sha, undefined);
});

test("PLUG-480 review #4879: ambiguous code tips list recover-spec-amend per candidate (and enqueue without a queue row)", async () => {
  const repo = setupPlug480ReviewRepo();
  const c2 = addDivergentCodeTip(repo, "ambig-divergent");

  // Queue row present: recover commands only.
  const key = "P480-AMBIG-HINT";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480AcceptedTask(store, key, repo.s1);
  insertDoneExecutorResult(store, key, repo.c);
  insertDoneExecutorResult(store, key, c2);
  const before = store.delegationsByTask(key).length;
  const err = await runDelegate({ taskKey: key, level: "spec", caller: COORDINATOR, from: repo.c }, deps)
    .then(() => null, (e) => e as OrchestratorError);
  assert.equal(err?.code, "spec-amend-code-tip-ambiguous");
  const candidates = (err!.details as any).candidates as string[];
  assert.deepEqual([...candidates].sort(), [repo.c, c2].sort());
  for (const sha of candidates) {
    assert.ok(err!.message.includes(`bb orchestrator recover-spec-amend ${key} --code-tip ${sha}`), sha);
    assert.ok(String(err!.hint).includes(`bb orchestrator recover-spec-amend ${key} --code-tip ${sha}`), sha);
  }
  assert.equal(
    err!.message.indexOf(`--code-tip ${candidates[0]}`) < err!.message.indexOf(`--code-tip ${candidates[1]}`),
    true,
    "commands keep the candidate order (newest first)",
  );
  assert.ok(!err!.message.includes("bb orchestrator enqueue"));
  assert.equal(store.delegationsByTask(key).length, before, "refusal before store.insert");

  // No queue row: enqueue precedes recover-spec-amend.
  const key2 = "P480-AMBIG-NO-ROW";
  store.saveSpecContract({
    taskKey: key2,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: repo.s1,
    approvalId: `appr:${key2}`,
  });
  insertDoneExecutorResult(store, key2, repo.c);
  insertDoneExecutorResult(store, key2, c2);
  const err2 = await runDelegate({ taskKey: key2, level: "spec", caller: COORDINATOR }, deps)
    .then(() => null, (e) => e as OrchestratorError);
  assert.equal(err2?.code, "spec-amend-code-tip-ambiguous");
  const enqueueAt = err2!.message.indexOf(`bb orchestrator enqueue ${key2}`);
  const recoverAt = err2!.message.indexOf(`bb orchestrator recover-spec-amend ${key2} --code-tip`);
  assert.ok(enqueueAt >= 0 && recoverAt > enqueueAt, err2!.message);
  assert.equal(store.getTask(key2), null);
});

test("PLUG-480 §31.9 п.3.3: opening proves C first before validating non-commit --from", async () => {
  const repo = setupPlug480ReviewRepo();

  // With proven C: --from <non-commit> fails with spec-amend-base-mismatch naming --from <C> (not git-error).
  const postRef = "P480-OPEN-NONCOMMIT-POST";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480AcceptedTask(store, postRef, repo.s1);
  insertDoneExecutorResult(store, postRef, repo.c);
  const beforePost = store.delegationsByTask(postRef).length;
  const postErr = await runDelegate(
    { taskKey: postRef, level: "spec", caller: COORDINATOR, from: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
    deps,
  ).then(() => null, (e) => e as OrchestratorError);
  assert.equal(postErr?.code, "spec-amend-base-mismatch");
  assert.ok(
    postErr!.message.includes(`bb orchestrator delegate ${postRef} --level spec --from ${repo.c}`),
    postErr!.message,
  );
  assert.ok(!postErr!.message.includes("(git-error)"), postErr!.message);
  assert.equal(store.delegationsByTask(postRef).length, beforePost);

  // Without proven C (sha: null): pre-code rules apply, non-commit --from is not blocked by post-code opening.
  const preRef = "P480-OPEN-NONCOMMIT-PRE";
  insertPlug480AcceptedTask(store, preRef, repo.s1);
  const preRes = await runDelegate(
    { taskKey: preRef, level: "spec", caller: COORDINATOR, from: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
    deps,
  );
  assert.equal(preRes.ok, true);
});

test("PLUG-480 §31.9 п.6.2: ordinary code review does not run spec-amend auto-recovery, while auto-detected spec_review does", async () => {
  const repo = setupPlug480ReviewRepo();

  // 1) Explicit code review (--kind review) on a task with stuck pre=M: no CAS write, no recovery transition
  const codeRevRef = "P480-CODE-REV-NO-REC";
  const { deps, store } = plug480ReviewDeps(repo);
  insertPlug480AcceptedTask(store, codeRevRef, repo.s1);
  store.updateTask(codeRevRef, {
    node: "review",
    status: "running",
    result_sha: null,
    payload: JSON.stringify({ pre_spec_amend_sha: repo.m, previous_spec_sha: repo.s1, spec_amend_started_at: 100 }),
  } as any);
  insertDoneExecutorResult(store, codeRevRef, repo.c);
  const beforeCodeRevPayload = store.getTask(codeRevRef)!.payload;
  const beforeCodeRevTr = store.listTransitions(codeRevRef).length;
  const codeRevRes = await runDelegate(
    { taskKey: codeRevRef, level: "review", kind: "review", caller: COORDINATOR, from: repo.c },
    deps,
  );
  assert.equal(codeRevRes.ok, true);
  assert.equal(store.getTask(codeRevRef)!.payload, beforeCodeRevPayload, "explicit code review must not run spec-amend recovery");
  assert.equal(store.listTransitions(codeRevRef).length, beforeCodeRevTr);

  // 2) Bare code review (--level review --from C where C has code changes): no CAS write, no recovery transition
  const bareCodeRef = "P480-BARE-CODE-NO-REC";
  insertPlug480AcceptedTask(store, bareCodeRef, repo.s1);
  store.updateTask(bareCodeRef, {
    node: "review",
    status: "running",
    result_sha: null,
    payload: JSON.stringify({ pre_spec_amend_sha: repo.m, previous_spec_sha: repo.s1, spec_amend_started_at: 100 }),
  } as any);
  insertDoneExecutorResult(store, bareCodeRef, repo.c);
  const beforeBarePayload = store.getTask(bareCodeRef)!.payload;
  const beforeBareTr = store.listTransitions(bareCodeRef).length;
  const bareCodeRes = await runDelegate(
    { taskKey: bareCodeRef, level: "review", caller: COORDINATOR, from: repo.c },
    deps,
  );
  assert.equal(bareCodeRes.ok, true);
  assert.equal(store.getTask(bareCodeRef)!.payload, beforeBarePayload, "bare code review must not run spec-amend recovery");
  assert.equal(store.listTransitions(bareCodeRef).length, beforeBareTr);

  // 3) Auto-detected spec_review (bare --level review --from cleanS2 on top of C while pre=M is stuck): recovers pre=C and dispatches spec_review
  gitR(repo.dir, ["checkout", "-qb", "auto-spec-rev", repo.c]);
  writeFileSync(join(repo.dir, "docs/specs/spec.md"), "# S2 clean amend\n");
  gitR(repo.dir, ["add", "docs/specs/spec.md"]);
  gitR(repo.dir, ["commit", "-qm", "docs: clean amend on C"]);
  const cleanS2 = gitR(repo.dir, ["rev-parse", "HEAD"]);

  const autoSrRef = "P480-AUTO-SR-REC";
  insertPlug480AcceptedTask(store, autoSrRef, repo.s1);
  store.updateTask(autoSrRef, {
    node: "spec",
    status: "running",
    result_sha: null,
    payload: JSON.stringify({ pre_spec_amend_sha: repo.m, previous_spec_sha: repo.s1, spec_amend_started_at: 100 }),
  } as any);
  insertDoneExecutorResult(store, autoSrRef, repo.c);
  const autoSrRes = await runDelegate(
    { taskKey: autoSrRef, level: "review", caller: COORDINATOR, from: cleanS2 },
    deps,
  );
  assert.equal(autoSrRes.ok, true);
  const autoSrAttach = attachOf(store.get(autoSrRes.delegationId)!);
  assert.equal(autoSrAttach.kind, "spec_review");
  assert.equal(autoSrAttach.baseSha, repo.c);
  assert.equal(autoSrAttach.headSha, cleanS2);
  assert.equal(JSON.parse(store.getTask(autoSrRef)!.payload ?? "{}").pre_spec_amend_sha, repo.c);
  assert.ok(store.listTransitions(autoSrRef).some((row) => row.reason === "spec-amend-base-recovered"));
});

test("§37.14: delegate in repo with empty origin throws remote-empty and creates no delegation", async () => {
  const base = makeTempDir("d37-empty-");
  const emptyOrigin = join(base, "origin.git");
  const repo = join(base, "repo");
  execFileSync("git", ["init", "--bare", emptyOrigin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  gitR(repo, ["config", "user.email", "a@b.c"]);
  gitR(repo, ["config", "user.name", "T"]);
  writeFileSync(join(repo, "README.md"), "seed\n");
  gitR(repo, ["add", "README.md"]);
  gitR(repo, ["commit", "-q", "-m", "seed"]);
  gitR(repo, ["remote", "add", "origin", emptyOrigin]);

  const { deps, store, spawnArgs } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    repoRoot: repo,
  });
  deps.localHostId = deps.primaryHostId;
  const before = store.list().length;
  const err = await runDelegate(
    { taskKey: "PLUG-478", level: "simple", caller: COORDINATOR },
    deps,
  ).then(
    () => null,
    (e) => e as OrchestratorError,
  );
  assert.equal(err?.code, "remote-empty");
  assert.match(err?.hint ?? "", /bootstrap/);
  assert.doesNotMatch(err?.hint ?? "", /--no-verify/);
  assert.equal(store.list().length, before);
  assert.equal(spawnArgs.length, 0);
});

// §37.2 (PLUG-478, ревью): `remote-empty` refuses before `store.insert`
// for every role — and a dispatch-time refusal never leaves a
// `dispatching` row behind (a repeat `delegate` must not answer
// `task-already-delegated`).
function makeEmptyOriginRepo(prefix: string): string {
  const base = makeTempDir(prefix);
  const emptyOrigin = join(base, "origin.git");
  const repo = join(base, "repo");
  execFileSync("git", ["init", "-q", "--bare", emptyOrigin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  gitR(repo, ["config", "user.email", "a@b.c"]);
  gitR(repo, ["config", "user.name", "T"]);
  mkdirSync(join(repo, "docs/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/specs/a.md"), "# spec\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-q", "-m", "docs: seed"]);
  gitR(repo, ["remote", "add", "origin", emptyOrigin]);
  return repo;
}

for (const level of ["spec", "review"] as const) {
  test(`§37.2: delegate --level ${level} on an empty origin → remote-empty, no row left, repeat is not task-already-delegated`, async () => {
    const repo = makeEmptyOriginRepo(`d37-${level}-`);
    const { deps, store, spawnArgs } = makeDeps({
      cli: wtCli(repo),
      cmd: createCmd(),
      repoRoot: repo,
      policyText: SPEC_REVIEW_POLICY,
    });
    deps.localHostId = deps.primaryHostId;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const err = await runDelegate(
        { taskKey: "PLUG-478", level, caller: COORDINATOR },
        deps,
      ).then(
        () => null,
        (e) => e as OrchestratorError,
      );
      assert.equal(err?.code, "remote-empty", `attempt ${attempt}: ${err?.code} ${err?.message}`);
      assert.match(err?.hint ?? "", /bootstrap/);
      assert.doesNotMatch(`${err?.message} ${err?.hint}`, /--no-verify|core\.hooksPath/);
      assert.equal(store.list().length, 0, `attempt ${attempt}: no delegation row`);
      assert.equal(spawnArgs.length, 0);
    }
  });
}

test("§37.2: dispatch-time remote-empty (base check) removes the row — repeat delegate is not task-already-delegated", async () => {
  // No `repoRoot` in deps: the pre-insert probe cannot run, so the
  // refusal comes from the §22.2 base check inside the spawn step.
  const repo = makeEmptyOriginRepo("d37-dispatch-");
  const { deps, store, spawnArgs } = makeDeps({
    cli: wtCli(repo),
    cmd: createCmd(),
    policyText: SPEC_REVIEW_POLICY,
  });
  deps.localHostId = deps.primaryHostId;
  deps.t = T_EN;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const err = await runDelegate(
      { taskKey: "PLUG-478", level: "spec", caller: COORDINATOR },
      deps,
    ).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "remote-empty", `attempt ${attempt}: ${err?.code} ${err?.message}`);
    assert.equal(err?.message, T_EN("remoteEmpty.message"), "localized through deps.t");
    assert.equal(store.list().filter((r) => r.status === "dispatching").length, 0);
    assert.equal(store.list().length, 0, `attempt ${attempt}: row removed`);
    assert.equal(spawnArgs.length, 0);
  }
});

test("PLUG-539 (CR4) full cycle: hook → finishDispatchSteps → retrySetupSteps keep the pinned pair and the rolePack metadata", async () => {
  const { compileRolePackFiles, installRolePackRevision } = await import("../src/role-packs.js");
  const { handleMessageDispatch } = await import("../src/roles.js");
  const { finishDispatchSteps } = await import("../src/delegate.js");
  const { makeMessageDispatchHookContext } = await import("@get-bb/plugin-sdk/testing");
  let failMeta = true;
  const { deps, store, db, metadata } = makeDeps({
    updatePluginMetadata: async () => {
      if (failMeta) throw new Error("metadata endpoint down");
      return {};
    },
  });
  const md = `---\n${JSON.stringify({ id: "syn-exec", name: "Syn", description: "Synthetic", extends: "executor", git: "paths", allowedPaths: ["src/**"] })}\n---\nBody.\n`;
  const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
  assert.ok(compiled.ok);
  const { revId } = installRolePackRevision(store, compiled.compiled, { scope: "*", sourceKind: "test" });
  const row = store.insert({
    taskKey: "PLUG-1", coordinatorThreadId: "thr_coord", projectId: "proj_main",
    level: "simple", route: "simple", preset: "simple", provider: "claude-code",
  });
  db.prepare("UPDATE delegations SET role_pack = 'syn-exec', role_pack_rev = ? WHERE id = ?").run(revId, row.id);
  const pair = () => {
    const r = store.threadRole("thr_exec");
    return [r?.role, r?.role_pack ?? null, r?.role_pack_rev ?? null];
  };
  handleMessageDispatch(
    makeMessageDispatchHookContext({ thread: { id: "thr_exec", status: "pending", originPluginId: "tasks", title: "PLUG-1 · work" } }),
    {
      threadRole: (id) => store.threadRole(id),
      pendingRole: (p) => store.pendingRole(p),
      activeDelegationByTaskKey: (k) => store.activeByTaskKey(k),
      rolePackRevision: (r) => store.rolePackRevision(r),
    },
    (threadId, role, pack) => store.setThreadRole(threadId, role, "hook", pack ?? null),
  );
  assert.deepEqual(pair(), ["executor", "syn-exec", revId]);
  store.setThreadInfo(row.id, "thr_exec");
  // the explicit opts.role does not override a pinned pack
  await finishDispatchSteps(store.get(row.id)!, deps as never, { role: "auditor" });
  assert.deepEqual(pair(), ["executor", "syn-exec", revId]);
  assert.ok(store.findSetupError(store.get(row.id)!, "role-metadata"));
  store.addSetupError(row.id, "thread-role", "simulated");
  failMeta = false;
  await retrySetupSteps(store.get(row.id)!, deps);
  assert.deepEqual(pair(), ["executor", "syn-exec", revId]);
  const last = metadata[metadata.length - 1] as { threadId: string; set: Record<string, unknown> };
  assert.deepEqual(last, { threadId: "thr_exec", set: { role: "executor", rolePack: "syn-exec" } });
});

// ── PLUG-608 (§50.1, §50.6 п.5): the base is pinned once per chain ─────

test("PLUG-608: the base ref is pinned as a full SHA, continue_from stays as typed", async () => {
  const { repo } = makeClone();
  gitR(repo, ["checkout", "-b", "spec-1"]);
  const base = commitLocal(repo);
  gitR(repo, ["checkout", "main"]);
  const make = () =>
    makeDeps({ cli: wtCli(repo), cmd: createCmd(), repoRoot: repo, localHostId: async () => "host_1" });
  for (const from of [base, base.slice(0, 9), "spec-1"]) {
    const { deps, store } = make();
    const res = await runDelegate(
      { taskKey: "PLUG-1", level: "simple", from, caller: COORDINATOR, instructions: "do it" },
      deps,
    );
    const row = store.get(res.delegationId)!;
    assert.equal(row.continue_from, from);
    const attach = JSON.parse(row.attach!);
    assert.equal(attach.continue_base_sha, base);
    assert.equal(attach.dispatch_instructions, "do it", "the other keys stay");
    // The branch moves on; the reissue keeps the SHA of the dispatch.
    store.setStatus(row.id, "failed");
    const next = store.reissue(row.id, { route: "simple", preset: "simple", provider: "acp-devin" })!;
    assert.equal(JSON.parse(next.attach!).continue_base_sha, base);
    assert.equal(next.continue_from, from);
  }

  const fresh = make();
  const res = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", fresh: true, caller: COORDINATOR },
    fresh.deps,
  );
  assert.equal(JSON.parse(fresh.store.get(res.delegationId)!.attach!).continue_base_sha, undefined);
});

test("PLUG-608: a review round gets no base key; an unresolved ref dispatches without one", async () => {
  const { repo } = makeClone();
  const tip = gitR(repo, ["rev-parse", "HEAD"]);
  const review = makeDeps({
    cli: wtCli(repo), cmd: createCmd(), repoRoot: repo, localHostId: async () => "host_1",
    policyText: JSON.stringify({
      ...JSON.parse(POLICY_TEXT),
      levels: { simple: { chain: ["simple"] }, review: { role: "auditor", chain: ["simple"] } },
    }),
  });
  const r = await runDelegate(
    { taskKey: "PLUG-1", level: "review", from: tip, caller: COORDINATOR },
    review.deps,
  );
  assert.equal(review.store.get(r.delegationId)!.continue_from, tip);
  assert.equal(JSON.parse(review.store.get(r.delegationId)!.attach!).continue_base_sha, undefined);

  const warns: string[] = [];
  const blind = makeDeps();
  blind.deps.log = { warn: (m: string) => warns.push(m) } as never;
  const b = await runDelegate(
    { taskKey: "PLUG-1", level: "simple", from: "spec-1", caller: COORDINATOR },
    blind.deps,
  );
  const row = blind.store.get(b.delegationId)!;
  assert.equal(row.status, "running");
  assert.equal(JSON.parse(row.attach!).continue_base_sha, undefined);
  assert.ok(warns.some((w) => w.includes("continue base spec-1 is not resolved")));
});

// ── §56.6 п.5 (PLUG-579): spec_review hints on merged target branch ───

function setupPlug579SpecReviewRepo(targetBranch = "main") {
  const root = makeTempDir("del-579-");
  const origin = join(root, "origin.git");
  const maint = join(root, "maint");
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", targetBranch, origin]);
  execFileSync("git", ["clone", "-q", origin, maint]);
  gitR(maint, ["config", "user.name", "Maint"]);
  gitR(maint, ["config", "user.email", "maint@example.invalid"]);
  mkdirSync(join(maint, "docs/specs"), { recursive: true });
  mkdirSync(join(maint, "src"), { recursive: true });
  writeFileSync(join(maint, "docs/specs/demo.md"), "# Demo v0\n");
  writeFileSync(join(maint, "src/base.ts"), "export const base = 1;\n");
  gitR(maint, ["add", "."]);
  gitR(maint, ["commit", "-qm", "init"]);
  gitR(maint, ["push", "-q", "origin", targetBranch]);

  execFileSync("git", ["clone", "-q", origin, repo]);
  gitR(repo, ["config", "user.name", "Agent"]);
  gitR(repo, ["config", "user.email", "agent@example.invalid"]);
  const m0 = gitR(repo, ["rev-parse", "HEAD"]);

  // Advance target branch on origin with code
  writeFileSync(join(maint, "src/main-new.ts"), "export const mainNew = 1;\n");
  gitR(maint, ["add", "."]);
  gitR(maint, ["commit", "-qm", "target branch code"]);
  gitR(maint, ["push", "-q", "origin", targetBranch]);
  gitR(repo, ["fetch", "-q", "origin"]);
  const targetTip = gitR(repo, ["rev-parse", `origin/${targetBranch}`]);
  return { root, origin, maint, repo, m0, targetTip, targetBranch };
}

test("PLUG-579 (R21, R22, R30): stale --base-sha after merging target branch suggests exact merge-base command that passes; writer code keeps old hint; target.branch outranks mergeBaseBranch", async () => {
  // R21: stale --base-sha -> blocking-paths with exact command; running that command passes
  {
    const { repo, m0, targetTip } = setupPlug579SpecReviewRepo("main");
    gitR(repo, ["checkout", "-qb", "demo-1-spec", m0]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# Demo v1\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "spec v1"]);
    const staleBase = gitR(repo, ["rev-parse", "HEAD"]);
    gitR(repo, ["merge", "-q", "--no-edit", "origin/main"]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# Demo v2\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "spec v2"]);
    const headSha = gitR(repo, ["rev-parse", "HEAD"]);

    const { deps, store } = specReviewDeps(repo);
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: staleBase,
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "blocking-paths");
    assert.match(err!.message, new RegExp(`в диапазон попали коммиты основной ветки; верная база — ${targetTip}`));
    const expectedCmd = `bb orchestrator delegate DEMO-1 --level review --kind spec_review --base-sha ${targetTip} --from ${headSha}`;
    assert.equal(err!.hint, expectedCmd);
    assert.equal(err!.details?.nextCommand, expectedCmd);

    // Running the suggested command passes
    const okRes = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: targetTip,
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    );
    assert.equal(okRes.status, "running");
    assert.equal(attachOf(store.get(okRes.delegationId)!).kind, "spec_review");
    assert.equal(attachOf(store.get(okRes.delegationId)!).baseSha, targetTip);
  }

  // R22: same merge + writer's own code file -> old blocking-paths hint, no nextCommand
  {
    const { repo, m0 } = setupPlug579SpecReviewRepo("main");
    gitR(repo, ["checkout", "-qb", "demo-1-r22", m0]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# v1\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "v1"]);
    const staleBase = gitR(repo, ["rev-parse", "HEAD"]);
    gitR(repo, ["merge", "-q", "--no-edit", "origin/main"]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# v2\n");
    writeFileSync(join(repo, "src/writer.ts"), "export const w = 1;\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "v2 with code"]);
    const headSha = gitR(repo, ["rev-parse", "HEAD"]);

    const { deps } = specReviewDeps(repo);
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: staleBase,
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "blocking-paths");
    assert.doesNotMatch(err!.message, /верная база/);
    assert.equal(err!.details?.nextCommand, undefined);
    assert.match(err!.hint ?? "", /подготовь чистый документационный диапазон/);
  }

  // R30: target.branch ("dev") takes precedence over mergeBaseBranch ("other")
  {
    const { repo, m0, targetTip } = setupPlug579SpecReviewRepo("dev");
    gitR(repo, ["checkout", "-qb", "other", m0]);
    gitR(repo, ["update-ref", "refs/remotes/origin/other", m0]);
    gitR(repo, ["checkout", "-qb", "demo-1-dev", m0]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# dev v1\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "dev v1"]);
    const staleBase = gitR(repo, ["rev-parse", "HEAD"]);
    gitR(repo, ["merge", "-q", "--no-edit", "origin/dev"]);
    writeFileSync(join(repo, "docs/specs/demo.md"), "# dev v2\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "dev v2"]);
    const headSha = gitR(repo, ["rev-parse", "HEAD"]);

    const { deps } = specReviewDeps(repo);
    deps.resolveProject = () => ({ target: { action: "pr", branch: "dev" }, mergeBaseBranch: "other" } as never);
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: staleBase,
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "blocking-paths");
    assert.equal(
      err!.details?.nextCommand,
      `bb orchestrator delegate DEMO-1 --level review --kind spec_review --base-sha ${targetTip} --from ${headSha}`,
    );
  }
});

test("PLUG-579 (R23, R27, R28, R29): post-code amend cycle blocking-paths hints per graph mode/node, amend-base-mismatch, and non-merged code", async () => {
  const buildAmendFixture = (mergeMain: boolean) => {
    const { repo, m0, targetTip } = setupPlug579SpecReviewRepo("main");
    gitR(repo, ["checkout", "-qb", "demo-1-amend", m0]);
    // Accepted initial spec S1
    writeFileSync(join(repo, "docs/specs/demo.md"), "# Spec S1\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "S1"]);
    const s1 = gitR(repo, ["rev-parse", "HEAD"]);
    // Code commit C (pre_spec_amend_sha)
    writeFileSync(join(repo, "src/feature.ts"), "export const feat = 1;\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", "code C"]);
    const pre = gitR(repo, ["rev-parse", "HEAD"]);
    // Spec amend commit: either merges origin/main + docs, or adds writer code without merging main
    let mergeSha = pre;
    if (mergeMain) {
      gitR(repo, ["merge", "-q", "--no-edit", "origin/main"]);
      mergeSha = gitR(repo, ["rev-parse", "HEAD"]);
      writeFileSync(join(repo, "docs/specs/demo.md"), "# Spec S2\n");
      gitR(repo, ["add", "."]);
      gitR(repo, ["commit", "-qm", "amend docs after merge"]);
    } else {
      writeFileSync(join(repo, "docs/specs/demo.md"), "# Spec S2\n");
      writeFileSync(join(repo, "src/unmerged-own.ts"), "export const u = 1;\n");
      gitR(repo, ["add", "."]);
      gitR(repo, ["commit", "-qm", "amend with own code"]);
    }
    const headSha = gitR(repo, ["rev-parse", "HEAD"]);
    return { repo, s1, pre, mergeSha, headSha, targetTip };
  };

  const seedAmendTask = (
    store: DelegationStore,
    key: string,
    s1: string,
    pre: string,
    node: string,
    status: string,
  ) => {
    const linkedProjectId = JSON.parse(taskShowJson(key)).project.linkedBbProjectId as string;
    store.saveSpecContract({
      taskKey: key,
      projectId: linkedProjectId,
      kind: "behavior_change",
      specPath: "docs/specs/demo.md",
      specSha: s1,
      approvalId: `appr:${key}`,
    });
    const codeRow = store.insert({
      taskKey: key,
      projectId: linkedProjectId,
      coordinatorThreadId: COORDINATOR.threadId,
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "acp-devin",
    });
    store.setStatus(codeRow.id, "done");
    store.setRoundResult(codeRow.id, { branch: "demo-1-amend", sha: pre, commits: 1, dirty: false });
    store.insertTask({
      taskKey: key,
      projectId: linkedProjectId,
      coordinatorThreadId: COORDINATOR.threadId,
      route: "feature",
      level: "simple",
    });
    store.updateTask(key, {
      node: node as any,
      status: status as any,
      spec_sha: s1,
      result_sha: pre,
      payload: JSON.stringify({
        pre_spec_amend_sha: pre,
        previous_spec_sha: s1,
        spec_amend_started_at: Date.now() - 10_000,
      }),
    } as any);
  };

  // R23: off, shadow (any node), strict on spec/running — both without --base-sha and with --base-sha <pre>
  const r23Cases: Array<{ mode: "off" | "shadow" | "strict"; node: string; status: string }> = [
    { mode: "off", node: "spec_review", status: "running" },
    { mode: "shadow", node: "spec_review", status: "running" },
    { mode: "strict", node: "spec", status: "running" },
  ];
  for (const tc of r23Cases) {
    const { repo, s1, pre, headSha } = buildAmendFixture(true);
    for (const passBase of [false, true]) {
      const { deps, store } = specReviewDeps(repo);
      deps.workGraphMode = tc.mode;
      seedAmendTask(store, "DEMO-1", s1, pre, tc.node, tc.status);
      const err = await runDelegate(
        {
          taskKey: "DEMO-1",
          level: "review",
          kind: "spec_review",
          ...(passBase ? { baseSha: pre } : {}),
          from: headSha,
          caller: COORDINATOR,
        },
        deps,
      ).then(() => null, (e) => e as OrchestratorError);

      assert.equal(err?.code, "spec-review-invalid-range", `${tc.mode} passBase=${passBase}`);
      assert.equal(err?.details?.reason, "blocking-paths");
      assert.match(err!.message, /в диапазон попали коммиты основной ветки; повтори правку без её влития/);
      const expected = `bb orchestrator delegate DEMO-1 --level spec --from ${pre}`;
      assert.equal(err!.hint, expected);
      assert.equal(err!.details?.nextCommand, expected);
    }
  }

  // R27: strict on spec_review (running and stalled)
  for (const status of ["running", "stalled"] as const) {
    const { repo, s1, pre, headSha } = buildAmendFixture(true);
    for (const passBase of [false, true]) {
      const { deps, store } = specReviewDeps(repo);
      deps.workGraphMode = "strict";
      seedAmendTask(store, "DEMO-1", s1, pre, "spec_review", status);
      const err = await runDelegate(
        {
          taskKey: "DEMO-1",
          level: "review",
          kind: "spec_review",
          ...(passBase ? { baseSha: pre } : {}),
          from: headSha,
          caller: COORDINATOR,
        },
        deps,
      ).then(() => null, (e) => e as OrchestratorError);

      assert.equal(err?.code, "spec-review-invalid-range", `strict spec_review/${status} passBase=${passBase}`);
      assert.equal(err?.details?.reason, "blocking-paths");
      assert.match(err!.message, /в диапазон попали коммиты основной ветки; повтори правку без её влития/);
      assert.match(err!.message, new RegExp(`delegate DEMO-1 --level spec --from ${pre}`));
      const expectedReject = "bb orchestrator reject DEMO-1 --target spec --reason spec-amend-base-recovered";
      assert.equal(err!.hint, expectedReject);
      assert.equal(err!.details?.nextCommand, expectedReject);
    }
  }

  // §56.5 п.3(а) row 4: strict on other node/status (e.g. spec_review/blocked) -> no nextCommand, hint = nextStep
  {
    const { repo, s1, pre, headSha } = buildAmendFixture(true);
    const { deps, store } = specReviewDeps(repo);
    deps.workGraphMode = "strict";
    seedAmendTask(store, "DEMO-1", s1, pre, "spec_review", "blocked");
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "blocking-paths");
    assert.equal(err!.details?.nextCommand, undefined);
    assert.match(err!.hint ?? "", /bb orchestrator status DEMO-1/);
  }

  // R28: post-code amend cycle, foreign --base-sha with clean range (mergeSha) -> amend-base-mismatch
  {
    const { repo, s1, pre, mergeSha, headSha } = buildAmendFixture(true);
    const { deps, store } = specReviewDeps(repo);
    deps.workGraphMode = "shadow";
    seedAmendTask(store, "DEMO-1", s1, pre, "spec_review", "running");
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: mergeSha,
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "amend-base-mismatch");
    assert.equal(err!.details?.nextCommand, `bb orchestrator delegate DEMO-1 --level spec --from ${pre}`);
  }

  // R29: post-code amend cycle, main NOT merged, writer code in range -> blocking-paths with old hint
  {
    const { repo, s1, pre, headSha } = buildAmendFixture(false);
    const { deps, store } = specReviewDeps(repo);
    deps.workGraphMode = "shadow";
    seedAmendTask(store, "DEMO-1", s1, pre, "spec_review", "running");
    const err = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        from: headSha,
        caller: COORDINATOR,
      },
      deps,
    ).then(() => null, (e) => e as OrchestratorError);

    assert.equal(err?.code, "spec-review-invalid-range");
    assert.equal(err?.details?.reason, "blocking-paths");
    assert.doesNotMatch(err!.message, /повтори правку без её влития/);
    assert.equal(err!.details?.nextCommand, undefined);
    assert.match(err!.hint ?? "", /подготовь чистый документационный диапазон/);
  }
});

// ── §57.5 п.3, §57.6 (r34.89, PLUG-607): the target branch moved ahead ─────

const P607_DOC = "docs/specs/sample-feature.md";
const P607_OTHER = "docs/specs/other-feature.md";

/**
 * main: base → DEMO-2 changed the foreign contract document.
 * task: accepted spec → merge of main → a new revision of the spec.
 */
function setupPlug607Repo() {
  const { repo } = makeClone();
  const put = (files: Record<string, string>, message: string) => {
    mkdirSync(join(repo, "docs/specs"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", message]);
    return gitR(repo, ["rev-parse", "HEAD"]);
  };
  const root = put({ [P607_DOC]: "# Sample\n", [P607_OTHER]: "# Other\n" }, "docs: base");
  gitR(repo, ["checkout", "-qb", "demo-task"]);
  const accepted = put({ [P607_DOC]: "# Sample\n\nRule 1.\n" }, "docs: accepted");
  gitR(repo, ["checkout", "-q", "main"]);
  const target = put({ [P607_OTHER]: "# Other\n\nChanged by DEMO-2.\n" }, "docs: demo 2");
  gitR(repo, ["push", "-q", "origin", "main"]);
  gitR(repo, ["checkout", "-q", "demo-task"]);
  gitR(repo, ["merge", "-q", "--no-edit", "main"]);
  const head = put({ [P607_DOC]: "# Sample\n\nRule 1.\n\nRule 2.\n" }, "docs: next revision");
  return { repo, root, accepted, target, head, put };
}

function acceptPlug607Spec(store: DelegationStore, key: string, specSha: string, node?: string) {
  store.insertTask({
    taskKey: key,
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: `${P607_DOC},${P607_OTHER}`,
    specSha,
    approvalId: `appr:proj_bb:${key}:${specSha}:1`,
  });
  if (node) store.updateTask(key, { node, status: "running" } as any);
}

const promptOf = (spawnArgs: unknown[]) =>
  String((spawnArgs[0] as { prompt?: unknown } | undefined)?.prompt ?? "");

test("PLUG-607 R23/R26/R27: a spec review carries the accepted revision wherever it sits", async () => {
  const s = setupPlug607Repo();
  gitR(s.repo, ["checkout", "-qb", "demo-side", s.root]);
  const side = s.put({ [P607_DOC]: "# Sample\n\nSide.\n" }, "docs: side");
  gitR(s.repo, ["checkout", "-q", "demo-task"]);
  const rows: Array<{ name: string; specSha: string; expected: Record<string, unknown> }> = [
    { name: "equal", specSha: s.target, expected: { contractBaseSha: s.target } },
    {
      name: "in-base", specSha: s.root,
      expected: { contractBaseSha: s.root, driftPaths: [P607_OTHER] },
    },
    {
      name: "in-head", specSha: s.accepted,
      expected: { contractBaseSha: s.accepted, driftPaths: [P607_OTHER] },
    },
    { name: "aside", specSha: side, expected: {} },
  ];
  const ways: Array<{ name: string; node?: string; kind?: "spec_review" }> = [
    { name: "kind", kind: "spec_review" },
    { name: "node", node: "spec_review" },
    { name: "bare" },
  ];
  for (const row of rows) {
    for (const way of ways) {
      const label = `${row.name}/${way.name}`;
      const { deps, store, spawnArgs } = specReviewDeps(s.repo);
      acceptPlug607Spec(store, "DEMO-1", row.specSha, way.node);
      const res = await runDelegate(
        {
          taskKey: "DEMO-1", level: "review", kind: way.kind,
          baseSha: s.target, from: s.head, caller: COORDINATOR,
        } as any,
        deps,
      );
      const attach = attachOf(store.get(res.delegationId)!);
      assert.equal(attach.kind, "spec_review", label);
      const carried = Object.fromEntries(
        ["contractBaseSha", "driftPaths"].filter((k) => k in attach).map((k) => [k, attach[k]]),
      );
      assert.deepEqual(carried, row.expected, label);
      assert.equal(
        promptOf(spawnArgs).includes(`git diff ${row.specSha} ${s.head} -- ${P607_OTHER}`),
        "driftPaths" in row.expected,
        label,
      );
    }
  }
});

test("PLUG-607 R28: a git failure stops an explicit spec review, a bare one loses only the fields", async () => {
  const s = setupPlug607Repo();
  const setup = () => {
    const made = specReviewDeps(s.repo);
    const real = createCmd();
    made.deps.cmd = {
      run: (file, args, o) =>
        args[0] === "merge-base" && args[1] === "--is-ancestor" &&
        args[2] === s.accepted && args[3] === s.head
          ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: true })
          : real.run(file, args, o),
    };
    acceptPlug607Spec(made.store, "DEMO-1", s.accepted);
    return made;
  };
  const input = {
    taskKey: "DEMO-1", level: "review", baseSha: s.target, from: s.head, caller: COORDINATOR,
  };
  const err = await runDelegate({ ...input, kind: "spec_review" } as any, setup().deps).then(
    () => null,
    (e) => e as OrchestratorError,
  );
  assert.equal(err?.code, "spec-review-invalid-range");
  assert.equal(err?.details?.reason, "git-error");
  const bare = setup();
  const res = await runDelegate(input as any, bare.deps);
  const attach = attachOf(bare.store.get(res.delegationId)!);
  assert.equal(attach.kind, "spec_review");
  assert.equal("contractBaseSha" in attach, false);
});

test("PLUG-607 R21/R22: an executor hears about resolve-header only when main is ahead", async () => {
  const s = setupPlug607Repo();
  // published, so that the §22.2 base check has nothing to refuse
  gitR(s.repo, [
    "push", "-q", "origin", `${s.accepted}:refs/heads/demo-old`, `${s.head}:refs/heads/demo-new`,
  ]);
  const line = /bb orchestrator resolve-header/;
  const prompt = async (params: Record<string, unknown>, cmd?: ReturnType<typeof createCmd>) => {
    const { deps, spawnArgs } = specReviewDeps(s.repo);
    if (cmd) deps.cmd = cmd;
    const res = await runDelegate(
      { taskKey: "DEMO-1", level: "simple", caller: COORDINATOR, ...params } as any,
      deps,
    );
    assert.equal(res.status, "running");
    return promptOf(spawnArgs);
  };
  assert.match(await prompt({ from: s.accepted }), line);
  assert.doesNotMatch(await prompt({ from: s.head }), line);
  assert.doesNotMatch(await prompt({ from: s.accepted, noCode: true }), line);
  assert.doesNotMatch(await prompt({}), line);
  assert.doesNotMatch(await prompt({ from: s.accepted, level: "review", kind: "review" }), line);
  const real = createCmd();
  const broken = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "merge-base" && args[1] === "--is-ancestor"
        ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal" })
        : real.run(file, args, o),
  };
  assert.doesNotMatch(await prompt({ from: s.accepted }, broken), line);
});

test("PLUG-607 R29: own branch edits outside the review range are filtered out while target edits stay", async () => {
  const { repo } = makeClone();
  const put = (files: Record<string, string>, message: string) => {
    mkdirSync(join(repo, "docs/specs"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-qm", message]);
    return gitR(repo, ["rev-parse", "HEAD"]);
  };
  const bothDoc = "docs/specs/shared-feature.md";
  const ownDoc = "docs/specs/own-feature.md";
  const root = put(
    {
      [P607_DOC]: "# Sample\n",
      [P607_OTHER]: "# Other\n",
      [ownDoc]: "# Own\n",
      [bothDoc]: "# Shared\n\n## A\n\nBase A.\n\n## B\n\nBase B.\n",
    },
    "docs: base",
  );
  gitR(repo, ["checkout", "-qb", "demo-task"]);
  const accepted = put({ [P607_DOC]: "# Sample\n\nRule 1.\n" }, "docs: accepted");
  // Row 2 branch edits: ownOnlyEdit touches only ownDoc; row2TaskEdit also touches bothDoc §A.
  const ownOnlyEdit = put(
    { [ownDoc]: "# Own\n\nEdited by task outside range.\n" },
    "docs: task own edit",
  );
  put(
    { [bothDoc]: "# Shared\n\n## A\n\nEdited by task.\n\n## B\n\nBase B.\n" },
    "docs: task shared edit",
  );

  // Separate pre-merge branch for Row 3 (does not contain `accepted`), also editing ownDoc & bothDoc §A.
  gitR(repo, ["checkout", "-qb", "demo-row3-base", root]);
  put(
    {
      [ownDoc]: "# Own\n\nEdited on branch outside range.\n",
      [bothDoc]: "# Shared\n\n## A\n\nEdited on branch.\n\n## B\n\nBase B.\n",
    },
    "docs: branch edits outside row3 range",
  );

  // Target branch (`origin/main`) changes only P607_OTHER and bothDoc §B.
  gitR(repo, ["checkout", "-q", "main"]);
  put(
    {
      [P607_OTHER]: "# Other\n\nChanged by DEMO-2.\n",
      [bothDoc]: "# Shared\n\n## A\n\nBase A.\n\n## B\n\nChanged by DEMO-2.\n",
    },
    "docs: demo 2",
  );
  gitR(repo, ["push", "-q", "origin", "main"]);

  // Row 2 merge + new spec revision.
  gitR(repo, ["checkout", "-q", "demo-task"]);
  gitR(repo, ["merge", "-q", "--no-edit", "main"]);
  const row2Base = gitR(repo, ["rev-parse", "HEAD"]);
  const row2Head = put({ [P607_DOC]: "# Sample\n\nRule 1.\n\nRule 2.\n" }, "docs: row2 next revision");

  // Row 3 base merges `main` into `demo-row3-base` (still does NOT contain `accepted`).
  gitR(repo, ["checkout", "-q", "demo-row3-base"]);
  gitR(repo, ["merge", "-q", "--no-edit", "main"]);
  const row3Base = gitR(repo, ["rev-parse", "HEAD"]);
  // Row 3 head merges `accepted` and `row3Base` and adds a new spec revision.
  gitR(repo, ["checkout", "-qb", "demo-row3-head", accepted]);
  gitR(repo, ["merge", "-q", "--no-edit", "demo-row3-base"]);
  const row3Head = put({ [P607_DOC]: "# Sample\n\nRule 1.\n\nRule 2.\n" }, "docs: row3 next revision");

  const runReview = async (specSha: string, baseSha: string, headSha: string, specPath: string) => {
    const { deps, store, spawnArgs } = specReviewDeps(repo);
    store.insertTask({
      taskKey: "DEMO-1",
      projectId: "proj_bb",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
    } as any);
    store.saveSpecContract({
      taskKey: "DEMO-1",
      projectId: "proj_bb",
      kind: "behavior_change",
      specPath,
      specSha,
      approvalId: `appr:proj_bb:DEMO-1:${specSha}:1`,
    });
    const res = await runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha,
        from: headSha,
        caller: COORDINATOR,
      } as any,
      deps,
    );
    return { attach: attachOf(store.get(res.delegationId)!), prompt: promptOf(spawnArgs) };
  };

  // Row 3 (S1=accepted NOT ancestor of row3Base, ancestor of row3Head): ownDoc dropped.
  const row3OwnOnly = await runReview(accepted, row3Base, row3Head, `${P607_DOC},${ownDoc}`);
  assert.equal(row3OwnOnly.attach.contractBaseSha, accepted);
  assert.equal("driftPaths" in row3OwnOnly.attach, false);
  assert.doesNotMatch(row3OwnOnly.prompt, new RegExp(`git diff ${accepted} ${row3Head} -- .*${ownDoc}`));

  // Row 3 mixed: ownDoc dropped; target-changed P607_OTHER and bothDoc (edited on both sides) kept.
  const row3Mixed = await runReview(
    accepted,
    row3Base,
    row3Head,
    `${P607_DOC},${ownDoc},${P607_OTHER},${bothDoc}`,
  );
  assert.equal(row3Mixed.attach.contractBaseSha, accepted);
  assert.deepEqual(row3Mixed.attach.driftPaths, [P607_OTHER, bothDoc]);
  assert.doesNotMatch(row3Mixed.prompt, new RegExp(ownDoc));

  // Row 2 (S1=accepted ancestor of ownOnlyEdit): only ownDoc changed → dropped.
  const row2OwnOnly = await runReview(accepted, ownOnlyEdit, row2Head, `${P607_DOC},${ownDoc}`);
  assert.equal(row2OwnOnly.attach.contractBaseSha, accepted);
  assert.equal("driftPaths" in row2OwnOnly.attach, false);

  // Row 2 mixed (S1=accepted ancestor of row2Base): ownDoc dropped, P607_OTHER and bothDoc kept.
  const row2Mixed = await runReview(
    accepted,
    row2Base,
    row2Head,
    `${P607_DOC},${ownDoc},${P607_OTHER},${bothDoc}`,
  );
  assert.equal(row2Mixed.attach.contractBaseSha, accepted);
  assert.deepEqual([...(row2Mixed.attach.driftPaths as string[])].sort(), [P607_OTHER, bothDoc].sort());
  assert.doesNotMatch(row2Mixed.prompt, new RegExp(ownDoc));
});

test("PLUG-607 R30: missing target ref, ambiguous base and M0===V yield empty drift; git errors fail explicit review", async () => {
  const s = setupPlug607Repo();
  const real = createCmd();
  const runExplicit = async (
    repo: string,
    specSha: string,
    baseSha: string,
    headSha: string,
    cmdOverride?: ReturnType<typeof createCmd>,
  ) => {
    const { deps, store } = specReviewDeps(repo);
    if (cmdOverride) deps.cmd = cmdOverride;
    acceptPlug607Spec(store, "DEMO-1", specSha);
    return runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha,
        from: headSha,
        caller: COORDINATOR,
      } as any,
      deps,
    ).then(
      (res) => ({ ok: true as const, attach: attachOf(store.get(res.delegationId)!) }),
      (err: unknown) => ({ ok: false as const, err: err as OrchestratorError }),
    );
  };

  // 1. Missing refs/remotes/origin/main → empty drift, dispatch succeeds.
  gitR(s.repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
  const noRef = await runExplicit(s.repo, s.accepted, s.target, s.head);
  assert.equal(noRef.ok, true);
  assert.equal(noRef.attach.contractBaseSha, s.accepted);
  assert.equal("driftPaths" in noRef.attach, false);
  gitR(s.repo, ["update-ref", "refs/remotes/origin/main", s.target]);

  // 2. Ambiguous base between H and origin/main (criss-cross merge, 2 merge-bases).
  const cross = setupPlug607Repo();
  gitR(cross.repo, ["checkout", "-qb", "cross-main", cross.target]);
  gitR(cross.repo, ["merge", "-q", "--no-edit", cross.accepted]);
  const crossMain = gitR(cross.repo, ["rev-parse", "HEAD"]);
  gitR(cross.repo, ["update-ref", "refs/remotes/origin/main", crossMain]);
  const ambigH = await runExplicit(cross.repo, cross.accepted, cross.target, cross.head);
  assert.equal(ambigH.ok, true);
  assert.equal(ambigH.attach.contractBaseSha, cross.accepted);
  assert.equal("driftPaths" in ambigH.attach, false);

  // 3. Ambiguous base between S1 and V (0 merge-bases from merge-base --all S1 V).
  const zeroMbCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "merge-base" && args[1] === "--all" &&
      args[2] === s.accepted && args[3] === s.target
        ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "" })
        : real.run(file, args, o),
  };
  const zeroBaseRes = await runExplicit(s.repo, s.accepted, s.target, s.head, zeroMbCmd);
  assert.equal(zeroBaseRes.ok, true);
  assert.equal(zeroBaseRes.attach.contractBaseSha, s.accepted);
  assert.equal("driftPaths" in zeroBaseRes.attach, false);

  // 4. Ambiguous base between S1 and V (2 merge-bases mocked on merge-base --all S1 V).
  const twoMbCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "merge-base" && args[1] === "--all" &&
      args[2] === s.accepted && args[3] === s.target
        ? Promise.resolve({ exitCode: 0, stdout: `${s.root}\n${s.target}\n`, stderr: "" })
        : real.run(file, args, o),
  };
  const twoMb = await runExplicit(s.repo, s.accepted, s.target, s.head, twoMbCmd);
  assert.equal(twoMb.ok, true);
  assert.equal(twoMb.attach.contractBaseSha, s.accepted);
  assert.equal("driftPaths" in twoMb.attach, false);

  // 5. M0 === V (main was not moved ahead after acceptance).
  const eq = setupPlug607Repo();
  gitR(eq.repo, ["update-ref", "refs/remotes/origin/main", eq.root]);
  const eqRes = await runExplicit(eq.repo, eq.accepted, eq.target, eq.head);
  assert.equal(eqRes.ok, true);
  assert.equal(eqRes.attach.contractBaseSha, eq.accepted);
  assert.equal("driftPaths" in eqRes.attach, false);

  // 6. Real git failure/timeout at every filter step → git-error.
  const refTimeoutCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet" &&
      args[3] === "refs/remotes/origin/main^{commit}"
        ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: true })
        : real.run(file, args, o),
  };
  const refFail = await runExplicit(s.repo, s.accepted, s.target, s.head, refTimeoutCmd);
  assert.equal(refFail.ok, false);
  assert.equal(refFail.err.code, "spec-review-invalid-range");
  assert.equal(refFail.err.details?.reason, "git-error");

  const refSpawnErrCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet" &&
      args[3] === "refs/remotes/origin/main^{commit}"
        ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", spawnError: "EAGAIN" })
        : real.run(file, args, o),
  };
  const refSpawnFail = await runExplicit(s.repo, s.accepted, s.target, s.head, refSpawnErrCmd);
  assert.equal(refSpawnFail.ok, false);
  assert.equal(refSpawnFail.err.details?.reason, "git-error");

  // resolveGateTargetBase returns `unavailable` while the ref exists.
  const targetUnavailCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "merge-base" && args[1] === "--is-ancestor" &&
      args[2] === s.target && args[3] === s.head
        ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: true })
        : real.run(file, args, o),
  };
  const targetUnavail = await runExplicit(s.repo, s.accepted, s.target, s.head, targetUnavailCmd);
  assert.equal(targetUnavail.ok, false);
  assert.equal(targetUnavail.err.details?.reason, "git-error");

  // merge-base --all S1 V fails.
  const mbFailCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "merge-base" && args[1] === "--all" &&
      args[2] === s.accepted && args[3] === s.target
        ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal" })
        : real.run(file, args, o),
  };
  const mbFail = await runExplicit(s.repo, s.accepted, s.target, s.head, mbFailCmd);
  assert.equal(mbFail.ok, false);
  assert.equal(mbFail.err.details?.reason, "git-error");

  // git diff --name-only --no-renames -z M0 V fails.
  const diffFailCmd = {
    run: (file: string, args: string[], o?: any) =>
      args[0] === "diff" && args.includes("-z") &&
      args.includes(s.root) && args.includes(s.target)
        ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: true })
        : real.run(file, args, o),
  };
  const diffFail = await runExplicit(s.repo, s.accepted, s.target, s.head, diffFailCmd);
  assert.equal(diffFail.ok, false);
  assert.equal(diffFail.err.details?.reason, "git-error");
});

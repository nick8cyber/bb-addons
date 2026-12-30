import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import {
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  handleMessageDispatch,
  type RoleDecisionProbes,
} from "../src/roles.js";
import { buildAgentConfiguration } from "../src/agent-config.js";
import { parsePolicy, type PolicyLoad } from "../src/policy.js";
import {
  cancelHelper,
  createHelperWatchdog,
  runHelper,
  runRoleSet,
  type HelperCallerFacts,
  type HelperDeps,
  type HelpersSettings,
  type HelperThreads,
  type SpawnHelperArgs,
} from "../src/helper.js";
import { runMerge, type MergeDeps } from "../src/merge.js";
import { createWatchdog, type WatchdogThreadDto } from "../src/watchdog.js";
import { createT } from "../src/i18n/index.js";
import { OrchestratorError } from "../src/errors.js";
import { threadRoleRpc } from "../server.js";

/**
 * §19.7 rehearsals — every scenario through the real entry points:
 * `runHelper`/`cancelHelper`/`runRoleSet` (the tool/CLI bodies), the
 * dispatch hook, `configure`, the helper watchdog, the delegation
 * watchdog's `evaluateIdle`/`checkTimers`, and `runMerge`.
 */

const T = createT("en");
const T0 = 1_700_000_000_000;

const POLICY_JSON = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: { simple: { chain: ["s"] } },
  routes: {
    s: { preset: "opus", provider: "claude-code", firstResponseSeconds: 30 },
  },
});
const POLICY = parsePolicy(POLICY_JSON).policy!;

const goodLoad: PolicyLoad = {
  policy: POLICY,
  errors: [],
  warnings: [],
  unavailableRoutes: [],
};
const badLoad: PolicyLoad = {
  policy: null,
  errors: [{ path: "routes", message: "bad" }],
  warnings: [],
  unavailableRoutes: [],
};

type SpawnArgs = Record<string, unknown>;

function makeDeps(
  over: {
    helpers?: HelpersSettings;
    load?: PolicyLoad;
    caller?: Partial<HelperCallerFacts>;
    children?: { id: string; meta?: Record<string, unknown> }[];
  } = {},
) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  let nowMs = T0;
  const spawnCalls: SpawnArgs[] = [];
  const sends: { threadId: string; text: string }[] = [];
  const stops: string[] = [];
  const threadDtos = new Map<string, Record<string, unknown>>();
  const eventLog = new Map<string, { seq: number; type: string; createdAt: number; data: Record<string, unknown> }[]>();
  const queues = new Map<string, unknown[]>();
  const meta = new Map<string, Record<string, unknown>>();
  const metadataUpdates: {
    threadId: string;
    set?: Record<string, unknown>;
    remove?: string[];
  }[] = [];
  const threads = {
    get: async ({ threadId }: { threadId: string }) =>
      (threadDtos.get(threadId) ?? {
        id: threadId,
        status: "idle",
      }) as { id: string; status: string },
    spawn: async (a: SpawnHelperArgs) => {
      spawnCalls.push(a as unknown as SpawnArgs);
      const id = `thr_h${spawnCalls.length}`;
      threadDtos.set(id, {
        id,
        status: "idle",
        parentThreadId: a.parentThreadId,
        visibility: a.visibility,
      });
      meta.set(id, (a.pluginMetadata as Record<string, unknown>) ?? {});
      return { id };
    },
    send: async (a: {
      threadId: string;
      input: { type: string; text: string }[];
    }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]!.text });
      return {};
    },
    stop: async (a: { threadId: string }) => {
      stops.push(a.threadId);
      return {};
    },
    list: async (a: { parentThreadId?: string; limit?: number }) =>
      (over.children ?? []).map((c) => ({ id: c.id })).slice(0, a.limit ?? 100),
    getPluginMetadata: async ({ threadId }: { threadId: string }) =>
      meta.get(threadId) ??
      over.children?.find((c) => c.id === threadId)?.meta ??
      null,
    updatePluginMetadata: async (a: {
      threadId: string;
      set?: Record<string, unknown>;
      remove?: string[];
    }) => {
      metadataUpdates.push(a);
      return {};
    },
    archive: async () => ({}),
    events: {
      list: async (a: {
        threadId: string;
        afterSeq?: number;
        limit?: string | number;
        order?: "asc" | "desc";
      }) => {
        let rows = eventLog.get(a.threadId) ?? [];
        if (a.afterSeq !== undefined) rows = rows.filter((r) => r.seq > a.afterSeq!);
        if (a.order === "desc") rows = [...rows].reverse();
        return rows.slice(0, Number(a.limit ?? 50));
      },
    },
    queuedMessages: {
      list: async ({ threadId }: { threadId: string }) => queues.get(threadId) ?? [],
    },
    output: async () => ({ output: null }),
    update: async () => ({}),
  } as HelperThreads;
  const caller: HelperCallerFacts = {
    threadId: "thr_caller",
    parentThreadId: null,
    sourceThreadId: null,
    originPluginId: null,
    projectId: "proj_a",
    environmentId: "env_1",
    ...over.caller,
  };
  const deps: HelperDeps = {
    store,
    threads,
    enqueue: (fn) => fn(),
    loadPolicy: async () => over.load ?? goodLoad,
    helpers: () => over.helpers ?? { maxActive: 3, defaultLevel: "simple" },
    callerFacts: async () => caller,
    // §2.3 r34.17 (PLUG-438): `presetShow` is required — the shared stub
    // answers with another provider's preset so the existing scenarios
    // keep their behaviour.
    presetShow: async () => ({ providerId: "claude-code" }),
    t: T,
    now: () => nowMs,
  };
  const callerLines: string[] = [];
  const wdDeps = {
    ...deps,
    callerSend: async (_t: string, text: string) => {
      callerLines.push(text);
      return {};
    },
  };
  return {
    db,
    store,
    deps,
    caller,
    threads,
    spawnCalls,
    sends,
    stops,
    threadDtos,
    eventLog,
    queues,
    meta,
    callerLines,
    metadataUpdates,
    helperWd: () => createHelperWatchdog(wdDeps),
    setNow: (v: number) => {
      nowMs = v;
    },
    helpersCount: () =>
      (db.prepare(`SELECT COUNT(*) c FROM helpers`).get() as { c: number }).c,
  };
}

const errCode = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof OrchestratorError, `unexpected error ${e}`);
    return e.code;
  }
  throw new Error("expected an OrchestratorError");
};

/** A running executor: role row + a `running` delegation on thr_caller. */
function executorCaller(h: ReturnType<typeof makeDeps>) {
  h.store.setThreadRole("thr_caller", "executor", "hook");
  const row = h.store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_a",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  h.store.setThreadInfo(row.id, "thr_caller");
  h.store.setStatus(row.id, "running");
  return row;
}

// ── §19.7.1: an honest helper call ──────────────────────────────────

test("§19.7.1: helper success — hidden parent-linked child on the caller's env", async () => {
  const h = makeDeps();
  const delegation = executorCaller(h);
  const res = await runHelper(
    { prompt: "find the memory leak in src/db.ts", threadId: "thr_caller" },
    h.deps,
  );
  assert.equal(res.helperId, 1);
  assert.equal(res.threadId, "thr_h1");
  assert.equal(res.preset, "opus");
  assert.equal(res.route, "s");
  assert.equal(res.level, "simple");

  const call = h.spawnCalls[0]!;
  assert.deepEqual(call.environment, {
    type: "reuse",
    environmentId: "env_1",
  });
  assert.equal(call.parentThreadId, "thr_caller");
  assert.equal(call.parentNotifications, "auto");
  assert.equal(call.lifecycleOwnerThreadId, "thr_caller");
  assert.equal(call.visibility, "hidden");
  assert.deepEqual(call.pluginMetadata, { helperId: 1 });
  assert.match(call.title as string, /^helper#1 · find the memory leak/);
  assert.ok((call.title as string).length <= 120);

  // The helper's role row is written by the plugin — never the picker.
  const role = h.store.threadRole("thr_h1")!;
  assert.equal(role.role, "helper");
  assert.equal(role.source, "delegate");

  const helper = h.store.helper(1)!;
  assert.equal(helper.status, "running");
  assert.equal(helper.thread_id, "thr_h1");
  assert.equal(helper.caller_delegation_id, delegation.id);
  assert.equal(helper.coordinator_thread_id, "thr_coord");

  // §19.1: the launch line is the RESULT — the caller's own turn is
  // not woken by a plugin message.
  assert.match(res.message, /helper#1/);
  assert.equal(h.sends.length, 0);
});

test("§19.7.1: orchestrator root may also launch helpers", async () => {
  const h = makeDeps();
  h.store.setThreadRole("thr_caller", "orchestrator", "hook");
  const res = await runHelper(
    { prompt: "summarise the repo", threadId: "thr_caller" },
    h.deps,
  );
  assert.equal(res.helperId, 1);
  assert.equal(h.store.helper(1)!.coordinator_thread_id, "thr_caller");
});

test("§19.7.1: done — the helper's idle ends the row, no result line", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "count files", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  // §19.1: `done` stands on the journal's clean `turn/completed` — a
  // bare idle without it keeps the helper running.
  h.eventLog.set("thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 100, data: {} },
    { seq: 2, type: "turn/completed", createdAt: T0 + 200, data: {} },
  ]);
  await wd.onThreadIdle({ id: "thr_h1", status: "idle" });
  assert.equal(h.store.helper(1)!.status, "done");
  // §19.1: the result reaches the caller via BB parent notifications —
  // the plugin delivers NO ordinary result lines.
  assert.equal(h.callerLines.length, 0);
  assert.equal(h.sends.length, 0);
});

test("§19.7.2: failed → one caller line; a restart does not repeat it", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  await wd.onThreadFailed({ id: "thr_h1" }, { message: "provider exploded" });
  assert.equal(h.store.helper(1)!.status, "failed");
  assert.equal(h.callerLines.length, 1);
  assert.match(h.callerLines[0]!, /helper#1/);
  // A fresh watchdog instance (plugin restart) — `notified_at` dedupes.
  const wd2 = h.helperWd();
  await wd2.reconcile();
  assert.equal(h.callerLines.length, 1);
});

test("§19.7.2: quota errors land as `quota`", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await h
    .helperWd()
    .onThreadFailed({ id: "thr_h1" }, { message: "insufficient credits" });
  assert.equal(h.store.helper(1)!.status, "quota");
  assert.equal(h.callerLines.length, 1);
});

test("§19.7.2: interrupted → one continuation; a second → failed", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  // §19.1: an interruption (a restart marker, no typed failure) gets
  // exactly one continuation.
  h.eventLog.set("thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 100, data: {} },
    {
      seq: 2,
      type: "system/thread/interrupted",
      createdAt: T0 + 200,
      data: { reason: "restart" },
    },
  ]);
  await wd.onTurnFailed({ threadId: "thr_h1" });
  assert.equal(h.store.helper(1)!.status, "running");
  // The continuation went to the HELPER thread, not the caller.
  assert.equal(h.sends.filter((s) => s.threadId === "thr_h1").length, 1);
  // A second interruption is `failed` — NOT stalled (the review
  // correction): the slot frees and the thread is stopped.
  h.eventLog.set("thr_h1", [
    { seq: 3, type: "turn/started", createdAt: T0 + 300, data: {} },
    {
      seq: 4,
      type: "system/thread/interrupted",
      createdAt: T0 + 400,
      data: { reason: "restart" },
    },
  ]);
  await wd.onTurnFailed({ threadId: "thr_h1" });
  assert.equal(h.store.helper(1)!.status, "failed");
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.callerLines.length, 1);
});

test("§19.7.2: silence past the first-response window → stalled", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  h.setNow(T0 + 2 * 60 * 1000);
  h.queues.set("thr_h1", []);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "stalled");
  assert.equal(h.callerLines.length, 1);
});

test("§19.7.2: dispatching past the grace window without a thread → failed", async () => {
  const h = makeDeps();
  executorCaller(h);
  // A spawn that returns no id — the row stays `dispatching`.
  h.threads.spawn = async () => {
    h.spawnCalls.push({});
    return {};
  };
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  assert.equal(h.store.helper(1)!.status, "dispatching");
  // created_at comes from Date.now() — jump the watchdog clock past it.
  h.setNow(Date.now() + 3 * 60 * 1000);
  await h.helperWd().checkTimers();
  assert.equal(h.store.helper(1)!.status, "failed");
  assert.equal(h.callerLines.length, 1);
});

test("§19.7.2: reconcile relinks a dispatching row by pluginMetadata.helperId", async () => {
  const h = makeDeps({
    children: [{ id: "thr_lost", meta: { helperId: 1 } }],
  });
  executorCaller(h);
  h.threads.spawn = async () => {
    h.spawnCalls.push({});
    return {};
  };
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  await wd.reconcile();
  const row = h.store.helper(1)!;
  assert.equal(row.thread_id, "thr_lost");
  assert.equal(row.status, "running");
  assert.equal(h.store.threadRole("thr_lost")!.role, "helper");
});

// ── §19.7.3: the refusal matrix ─────────────────────────────────────

test("§19.7.3: every refusal — stable code, no spawn, no helper row", async () => {
  const spawnless = async (
    h: ReturnType<typeof makeDeps>,
    input: Parameters<typeof runHelper>[0],
  ) => {
    const code = await errCode(() => runHelper(input, h.deps));
    assert.equal(h.spawnCalls.length, 0, `${code}: a spawn escaped`);
    assert.equal(h.helpersCount(), 0, `${code}: a helper row escaped`);
    return code;
  };

  // No thread at all (bare shell / CLI outside a thread).
  {
    const h = makeDeps();
    assert.equal(await spawnless(h, { prompt: "x" }), "no-caller-thread");
  }
  // A thread with no recorded role.
  {
    const h = makeDeps();
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "no-role",
    );
  }
  // helper-of-helper.
  {
    const h = makeDeps();
    h.store.setThreadRole("thr_caller", "helper", "delegate");
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "helper-of-helper",
    );
  }
  // §19.1: `none` shares the `no-role` code with a missing row;
  // auditor and release-auditor are `caller-not-allowed`.
  {
    const h = makeDeps();
    h.store.setThreadRole("thr_caller", "none", "hook");
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "no-role",
    );
  }
  for (const role of ["auditor", "release-auditor"]) {
    const h = makeDeps();
    h.store.setThreadRole("thr_caller", role, "hook");
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "caller-not-allowed",
      role,
    );
  }
  // An orchestrator that is NOT a root thread.
  {
    const h = makeDeps({ caller: { parentThreadId: "thr_p" } });
    h.store.setThreadRole("thr_caller", "orchestrator", "hook");
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "caller-not-allowed",
    );
  }
  // An executor child whose delegation is not running.
  {
    const h = makeDeps({ caller: { parentThreadId: "thr_p" } });
    h.store.setThreadRole("thr_caller", "executor", "hook");
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "caller-not-allowed",
    );
  }
  // Invalid policy.
  {
    const h = makeDeps({ load: badLoad });
    executorCaller(h);
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "needs-configuration",
    );
  }
  // A caller with no environment to reuse.
  {
    const h = makeDeps({ caller: { environmentId: null } });
    executorCaller(h);
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "no-environment",
    );
  }
  // A preset the policy does not declare.
  {
    const h = makeDeps();
    executorCaller(h);
    assert.equal(
      await spawnless(h, {
        prompt: "x",
        threadId: "thr_caller",
        preset: "foreign",
      }),
      "preset-not-allowed",
    );
  }
  // No level and no defaultLevel.
  {
    const h = makeDeps({ helpers: { maxActive: 3 } });
    executorCaller(h);
    assert.equal(
      await spawnless(h, { prompt: "x", threadId: "thr_caller" }),
      "invalid-arguments",
    );
  }
});

test("§19.7.3: per-caller limit — the second launch is refused atomically", async () => {
  const h = makeDeps({ helpers: { maxActive: 1, defaultLevel: "simple" } });
  executorCaller(h);
  await runHelper({ prompt: "one", threadId: "thr_caller" }, h.deps);
  const code = await errCode(() =>
    runHelper({ prompt: "two", threadId: "thr_caller" }, h.deps),
  );
  assert.equal(code, "helper-limit");
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.helpersCount(), 1);
});

test("§19.7.3: another caller's helper occupies the shared limits.maxActive slot", async () => {
  const tight = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { simple: { chain: ["s"] } },
      routes: { s: { preset: "opus", provider: "claude-code" } },
      limits: { maxActive: 1 },
    }),
  ).policy!;
  const h = makeDeps({
    load: { policy: tight, errors: [], warnings: [], unavailableRoutes: [] },
    caller: { threadId: "thr_c2" },
  });
  h.store.setThreadRole("thr_c2", "orchestrator", "hook");
  // Someone else's active helper occupies the only shared slot.
  h.store.insertHelperChecked(
    {
      callerThreadId: "thr_other",
      coordinatorThreadId: "thr_other",
      preset: "opus",
    },
    { perCaller: 3 },
  );
  const code = await errCode(() =>
    runHelper({ prompt: "x", threadId: "thr_c2" }, h.deps),
  );
  assert.equal(code, "limit");
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.helpersCount(), 1);
});

test("§19.7.3: helpers count against the shared policy limit", async () => {
  const tight = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { simple: { chain: ["s"] } },
      routes: { s: { preset: "opus", provider: "claude-code" } },
      limits: { maxActive: 1 },
    }),
  ).policy!;
  const h = makeDeps({
    load: { policy: tight, errors: [], warnings: [], unavailableRoutes: [] },
    caller: { threadId: "thr_c2" },
  });
  h.store.setThreadRole("thr_c2", "orchestrator", "hook");
  // One running delegation already consumes the shared slot.
  const row = h.store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  h.store.setStatus(row.id, "running");
  const code = await errCode(() =>
    runHelper({ prompt: "x", threadId: "thr_c2" }, h.deps),
  );
  assert.equal(code, "limit");
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.helpersCount(), 0);
});

test("§19.7.3: the dispatch hook rejects a manual child of a role thread", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.setThreadRole("thr_parent", "orchestrator", "hook");
  const rejected: string[] = [];
  const probes: RoleDecisionProbes = {
    threadRole: (id) => store.threadRole(id),
    pendingRole: () => undefined,
    activeDelegationByTaskKey: () => undefined,
  };
  const hook = (allowForeignChildren = false) =>
    handleMessageDispatch(
      makeMessageDispatchHookContext({
        thread: {
          id: "thr_kid",
          status: "pending",
          parentThreadId: "thr_parent",
          originPluginId: null,
        },
        attempt: "start-turn",
        project: { id: "proj_a" },
      }),
      probes,
      (id, role) => store.setThreadRole(id, role, "hook"),
      undefined,
      { onRejectedChild: (id) => rejected.push(id) },
    );

  // The parent has a plugin role → the manual child is rejected.
  const decision = hook();
  assert.equal(decision.action, "reject");
  assert.ok("message" in decision && decision.message!.length > 0);
  assert.deepEqual(rejected, ["thr_kid"]);
  assert.equal(store.threadRole("thr_kid"), undefined);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) c FROM helpers`).get() as { c: number }).c,
    0,
  );

  // allowForeignChildren lets the operator override.
  const allowProbes: RoleDecisionProbes = {
    ...probes,
    allowForeignChildren: () => true,
  };
  const ok = handleMessageDispatch(
    makeMessageDispatchHookContext({
      thread: {
        id: "thr_kid2",
        status: "pending",
        parentThreadId: "thr_parent",
        originPluginId: null,
      },
      attempt: "start-turn",
      project: { id: "proj_a" },
    }),
    allowProbes,
    (id, role) => store.setThreadRole(id, role, "hook"),
  );
  assert.equal(ok.action, "proceed");

  // Plugin-born children (originPluginId = orchestrator) pass.
  const pluginChild = handleMessageDispatch(
    makeMessageDispatchHookContext({
      thread: {
        id: "thr_kid3",
        status: "pending",
        parentThreadId: "thr_parent",
        originPluginId: "orchestrator",
        title: "helper#7 · work",
      },
      attempt: "start-turn",
      project: { id: "proj_a" },
    }),
    { ...probes, helperById: () => ({ status: "running" }) },
    (id, role) => store.setThreadRole(id, role, "hook"),
  );
  assert.equal(pluginChild.action, "proceed");
  assert.equal(store.threadRole("thr_kid3")!.role, "helper");
});

// ── §19.7.4: the `none` role and the CLI no-parent rule ─────────────

test("§19.7.4: a `none` role thread gets nothing at configure", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.setThreadRole("thr_n", "none", "hook");
  const config = buildAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_n", title: null, parentThreadId: null },
      project: { id: "proj_a" },
    }),
    {
      injectInstructions: true,
      instructionsText: "RULE",
      probes: {
        delegationByThreadId: () => undefined,
        hasFreshDispatching: () => false,
        roleByThreadId: (id) => store.threadRole(id)?.role,
      },
    },
  );
  assert.deepEqual(config.tools, []);
  assert.deepEqual(config.skills, []);
  assert.equal(config.instructions, undefined);
});

test("§19.7.4: a CLI thread without a parent gets no role", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const probes: RoleDecisionProbes = {
    threadRole: (id) => store.threadRole(id),
    pendingRole: () => undefined,
    activeDelegationByTaskKey: () => undefined,
  };
  handleMessageDispatch(
    makeMessageDispatchHookContext({
      thread: { id: "thr_cli", status: "pending", parentThreadId: null },
      attempt: "start-turn",
      origin: "cli",
      project: { id: "proj_a" },
    }),
    probes,
    (id, role) => store.setThreadRole(id, role, "hook"),
  );
  assert.equal(store.threadRole("thr_cli")!.role, "none");
});

test("§19.7.4: a `none` role set writes the row, the event, and clears the badge", async () => {
  const h = makeDeps();
  h.threadDtos.set("thr_x", { id: "thr_x", status: "idle" });
  h.store.setThreadRole("thr_x", "executor", "hook");
  const res = await runRoleSet(
    { threadId: "thr_x", role: "none", actor: "cli" },
    h.deps,
  );
  assert.equal(res.role, "none");
  assert.equal(res.previous, "executor");
  assert.equal(h.store.threadRole("thr_x")!.role, "none");
  // The pluginMetadata.role badge is cleared — the UI shows «Без плагина».
  assert.deepEqual(h.metadataUpdates, [
    { threadId: "thr_x", remove: ["role", "rolePack"] },
  ]);
  const events = h.db
    .prepare(`SELECT kind, payload FROM events WHERE kind = 'role.manual'`)
    .all() as { kind: string; payload: string }[];
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0]!.payload) as {
    thread: string;
    role: string;
    actor: string;
  };
  assert.equal(payload.thread, "thr_x");
  assert.equal(payload.role, "none");
  assert.equal(payload.actor, "cli");
});


test("PLUG-539 (CR2) role set none clears the pack binding/badge and a root thread can become coordinator again", async () => {
  const h = makeDeps();
  h.threadDtos.set("thr_root", { id: "thr_root", status: "idle", parentThreadId: null });
  h.store.setThreadRole("thr_root", "orchestrator", "delegate", { packId: "legacy-pack", rev: 77 });
  await runRoleSet({ threadId: "thr_root", role: "none", actor: "cli" }, h.deps);
  const cleared = h.store.threadRole("thr_root")!;
  assert.equal(cleared.role, "none");
  assert.equal(cleared.source, "delegate");
  assert.equal(cleared.role_pack ?? null, null);
  assert.equal(cleared.role_pack_rev ?? null, null);
  assert.deepEqual(h.metadataUpdates.at(-1), { threadId: "thr_root", remove: ["role", "rolePack"] });
  const rpc = threadRoleRpc(h.store, {
    getThread: async () => ({ parentThreadId: null, projectId: "proj_a" }),
  });
  assert.deepEqual(await rpc.setThreadRole({ threadId: "thr_root", role: "orchestrator" }), { ok: true });
  assert.equal(h.store.threadRole("thr_root")?.role, "orchestrator");
});

test("§19.7.4: role set allows ONLY none — every other target refuses", async () => {
  const h = makeDeps();
  h.threadDtos.set("thr_x", { id: "thr_x", status: "idle" });
  for (const role of ["helper", "executor", "auditor", "orchestrator"]) {
    assert.equal(
      await errCode(() =>
        runRoleSet({ threadId: "thr_x", role }, h.deps),
      ),
      "role-not-allowed",
      role,
    );
  }
  // …even on a root thread — §19.4: no manual promotion, ever.
  h.threadDtos.set("thr_root", {
    id: "thr_root",
    status: "idle",
    parentThreadId: null,
  });
  assert.equal(
    await errCode(() =>
      runRoleSet({ threadId: "thr_root", role: "orchestrator" }, h.deps),
    ),
    "role-not-allowed",
  );
  // A helper-role thread refuses even the none downgrade.
  h.threadDtos.set("thr_h", { id: "thr_h", status: "idle" });
  h.store.setThreadRole("thr_h", "helper", "delegate");
  assert.equal(
    await errCode(() =>
      runRoleSet({ threadId: "thr_h", role: "none" }, h.deps),
    ),
    "role-not-allowed",
  );
  // A missing thread is not-found — no phantom role row.
  const realGet = h.threads.get;
  h.threads.get = async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_ghost") throw new Error("no such thread");
    return realGet({ threadId });
  };
  assert.equal(
    await errCode(() =>
      runRoleSet({ threadId: "thr_ghost", role: "none" }, h.deps),
    ),
    "not-found",
  );
  assert.equal(h.store.threadRole("thr_ghost"), undefined);
  // A thread inside active work keeps its role.
  const row = h.store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  h.store.setThreadInfo(row.id, "thr_busy");
  h.store.setStatus(row.id, "running");
  h.threadDtos.set("thr_busy", { id: "thr_busy", status: "idle" });
  assert.equal(
    await errCode(() =>
      runRoleSet({ threadId: "thr_busy", role: "none" }, h.deps),
    ),
    "role-active",
  );
});

// ── §19.7.5: cascades, the delegation gate, and the merge refusal ───

test("§19.7.5: helper cancel is idempotent and stops the thread", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const first = await cancelHelper("1", h.deps, "thr_caller");
  assert.equal(first.helperId, 1);
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.store.helper(1)!.status, "cancelled");
  const second = await cancelHelper("1", h.deps, "thr_caller");
  assert.equal(second.already, true);
  assert.equal(h.stops.length, 1);
  // A stranger cannot cancel.
  assert.equal(
    await errCode(() => cancelHelper("1", h.deps, "thr_stranger")),
    "caller-not-allowed",
  );
});

test("§19.7.5: a gone caller cascades to its active helpers", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await h.helperWd().onThreadGone({ id: "thr_caller" }, "archived");
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.deepEqual(h.stops, ["thr_h1"]);
});

test("§19.7.5: a gone helper thread → cancelled + one «removed» line", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await h.helperWd().onThreadGone({ id: "thr_h1" }, "deleted");
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.equal(h.callerLines.length, 1);
  assert.match(h.callerLines[0]!, /removed|deleted|cancel/i);
});

test("§19.7.5: a delegation outcome cascades to its helpers", async () => {
  const h = makeDeps();
  const delegation = executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await h.helperWd().cancelHelpersOfDelegation(delegation.id);
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.deepEqual(h.stops, ["thr_h1"]);
});

test("§19.7.5: evaluateIdle keeps a delegation running while helpers work", async () => {
  const h = makeDeps();
  executorCaller(h);
  const res = await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  assert.ok(res.threadId);

  // The real delegation watchdog on the same store.
  const bbCli = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  const wd = createWatchdog({
    store: h.store,
    bbCli,
    threads: h.threads,
    loadPolicy: h.deps.loadPolicy,
    dispatchToRoute: async () => {
      throw new Error("unreachable");
    },
    dispatchSteps: async () => {
      throw new Error("unreachable");
    },
    retrySetup: async () => [],
    enqueue: (fn: () => Promise<unknown>) => fn(),
    t: T,
    now: () => T0,
  } as never);

  const delegation = h.store.byThreadId("thr_caller")!;
  h.store.setTurnStarted(delegation.id, T0);
  h.threadDtos.set("thr_caller", {
    id: "thr_caller",
    status: "idle",
  });
  h.eventLog.set("thr_caller", [
    { seq: 1, type: "turn/started", createdAt: T0, data: {} },
    { seq: 2, type: "turn/completed", createdAt: T0 + 10, data: {} },
  ]);
  h.queues.set("thr_caller", []);

  await wd.onThreadIdle({
    id: "thr_caller",
    status: "idle",
  } as WatchdogThreadDto);
  const fresh = h.store.get(delegation.id)!;
  assert.equal(fresh.status, "running", "active helpers hold `done`");
  assert.ok(
    h.store.findSetupError(fresh, "helpers-pending"),
    "the wait is marked",
  );

  // Helpers finish → the timer lifts the mark inside the window (the
  // executor gets firstMs to resume; the row keeps running).
  h.store.setHelperStatus(res.helperId, "done");
  await wd.checkTimers();
  const after = h.store.get(delegation.id)!;
  assert.equal(after.status, "running");
});

test("§19.7.5: merge refuses helpers-active while its helpers work", async () => {
  const h = makeDeps();
  const delegation = executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  h.store.setStatus(delegation.id, "done");
  const deps: MergeDeps = {
    store: h.store,
    bbCli: {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    } as MergeDeps["bbCli"],
    git: async () => {
      throw new Error("unreachable");
    },
    environment: async () => ({ path: "/tmp/x" }),
    threads: { send: async () => ({}) },
    delegate: async () => ({ delegationId: 0, threadId: null }),
    t: T,
  } as MergeDeps;
  const code = await errCode(() =>
    runMerge(
      { ref: String(delegation.id), callerThreadId: "thr_coord" },
      deps,
    ),
  );
  assert.equal(code, "helpers-active");
  // Once the helper is done the refusal lifts — the next failure is
  // further down the merge path, not helpers-active.
  h.store.setHelperStatus(1, "done");
  const next = await errCode(() =>
    runMerge(
      { ref: String(delegation.id), callerThreadId: "thr_coord" },
      deps,
    ),
  );
  assert.notEqual(next, "helpers-active");
});

// ── §19.7.6: the r33 migration ──────────────────────────────────────

test("§19.7.6: the r33 migration wipes pending_roles and stamps the mark", () => {
  // An install on the last pre-r33 schema: apply the migrations up to
  // the helpers-table statement, plant a stale pick, apply the rest.
  const idx = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE IF NOT EXISTS helpers"));
  assert.ok(idx > 0);
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, idx)) db.exec(m);
  db.prepare(
    `INSERT INTO pending_roles (project_id, role, updated_at) VALUES (?,?,?)`,
  ).run("proj_a", "orchestrator", T0);
  for (const m of MIGRATIONS.slice(idx)) db.exec(m);
  const left = db.prepare(`SELECT COUNT(*) c FROM pending_roles`).get() as {
    c: number;
  };
  assert.equal(left.c, 0);
  const store = new DelegationStore(db);
  assert.ok(store.metaGet("migration-r33"));
  // And the helpers table stands.
  db.prepare(
    `SELECT COUNT(*) c FROM helpers`,
  ).get();
});

// ── Review regressions (r33 round-2 fixes) ──────────────────────────

test("review: the route's preset resolves into the spawn arguments", async () => {
  const h = makeDeps();
  executorCaller(h);
  h.deps.presetShow = async (name) => {
    assert.equal(name, "opus");
    return {
      providerId: "claude-code",
      modelId: "model_1",
      reasoningLevel: "high",
      permissionMode: "yolo",
    };
  };
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const call = h.spawnCalls[0]!;
  assert.equal(call.providerId, "claude-code");
  assert.equal(call.model, "model_1");
  assert.equal(call.reasoningLevel, "high");
  assert.equal(call.permissionMode, "yolo");
});

test("review: an explicit --preset is not overridden by helpers.defaultLevel", async () => {
  const h = makeDeps({
    helpers: { maxActive: 3, defaultLevel: "ghost-level" },
  });
  executorCaller(h);
  // --preset bypasses the level machinery entirely — an invalid
  // defaultLevel must NOT surface here.
  const res = await runHelper(
    { prompt: "x", threadId: "thr_caller", preset: "opus" },
    h.deps,
  );
  assert.equal(res.preset, "opus");
  assert.equal(res.route, "s");
});

test("review: helpers.defaultLevel outside the policy → needs-configuration", async () => {
  const h = makeDeps({ helpers: { maxActive: 3, defaultLevel: "ghost" } });
  executorCaller(h);
  const code = await errCode(() =>
    runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
  );
  assert.equal(code, "needs-configuration");
  assert.equal(h.spawnCalls.length, 0);
});

test("review: an unknown --level → unknown-level", async () => {
  const h = makeDeps();
  executorCaller(h);
  const code = await errCode(() =>
    runHelper(
      { prompt: "x", threadId: "thr_caller", level: "ghost" },
      h.deps,
    ),
  );
  assert.equal(code, "unknown-level");
});

test("review: a 4xx spawn refusal fails the row; a network failure leaves it dispatching", async () => {
  {
    const h = makeDeps();
    executorCaller(h);
    h.threads.spawn = async () => {
      const e = new Error("schema: field `visibility` refused") as Error & {
        status?: number;
      };
      e.status = 400;
      throw e;
    };
    const code = await errCode(() =>
      runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
    );
    assert.equal(code, "dispatch-failed");
    assert.equal(h.store.helper(1)!.status, "failed");
  }
  {
    const h = makeDeps();
    executorCaller(h);
    h.threads.spawn = async () => {
      throw new Error("socket hangup");
    };
    const res = await runHelper(
      { prompt: "x", threadId: "thr_caller" },
      h.deps,
    );
    // The outcome is UNKNOWN — the child may exist; the row stays
    // dispatching and the reconcile relinks it by helperId.
    assert.equal(res.threadId, undefined);
    assert.equal(h.store.helper(1)!.status, "dispatching");
    assert.match(res.message, /helper#1/);
  }
});

test("review: cancel before thread_id still stops the late-surfaced child", async () => {
  const h = makeDeps({
    children: [{ id: "thr_late", meta: { helperId: 1 } }],
  });
  executorCaller(h);
  h.threads.spawn = async () => {
    h.spawnCalls.push({});
    return {};
  };
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await cancelHelper("1", h.deps, "thr_caller");
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.equal(h.stops.length, 0);
  // The child surfaces on a later reconcile — it must be stopped.
  await h.helperWd().reconcile();
  assert.deepEqual(h.stops, ["thr_late"]);
});

test("review: typed quota via turn.failed errorInfo → quota + stop", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  await h.helperWd().onTurnFailed({
    threadId: "thr_h1",
    errorInfo: { category: "rate-limit" },
  });
  assert.equal(h.store.helper(1)!.status, "quota");
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.callerLines.length, 1);
});

test("review: an idle helper whose turn ended in error is failed, not done", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  h.eventLog.set("thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 100, data: {} },
    {
      seq: 2,
      type: "turn.failed",
      createdAt: T0 + 200,
      data: { message: "provider exploded" },
    },
  ]);
  await h.helperWd().onThreadIdle({ id: "thr_h1", status: "idle" });
  assert.equal(h.store.helper(1)!.status, "failed");
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.callerLines.length, 1);
});

test("review: a plain idle with no turn verdict stays running — not done", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  // No turn/completed in the journal — the turn is not proven ended.
  await h.helperWd().onThreadIdle({ id: "thr_h1", status: "idle" });
  assert.equal(h.store.helper(1)!.status, "running");
});

test("review: a response read before the decision cancels the stalled verdict", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  // Route s carries firstResponseSeconds: 30. A response recorded at
  // T+40 s but not yet read cancels the stalled decision (§5.1).
  h.eventLog.set("thr_h1", [
    {
      seq: 1,
      type: "item/agentMessage/delta",
      createdAt: T0 + 40_000,
      data: {},
    },
  ]);
  h.setNow(T0 + 45_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.equal(h.store.helper(1)!.first_response_at, T0 + 40_000);
  // PLUG-552: silence AFTER the first response never stops the helper.
  h.setNow(T0 + 40_000 + 31_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.deepEqual(h.stops, []);
});

test("review: helpers-pending — the window starts when helpers finish, not at executor idle", async () => {
  const h = makeDeps();
  executorCaller(h);
  const res = await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const bbCli = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  let nowMs = T0;
  const wd = createWatchdog({
    store: h.store,
    bbCli,
    threads: h.threads,
    loadPolicy: h.deps.loadPolicy,
    dispatchToRoute: async () => {
      throw new Error("unreachable");
    },
    dispatchSteps: async () => {
      throw new Error("unreachable");
    },
    retrySetup: async () => [],
    enqueue: (fn: () => Promise<unknown>) => fn(),
    t: T,
    now: () => nowMs,
  } as never);

  const delegation = h.store.byThreadId("thr_caller")!;
  h.store.setTurnStarted(delegation.id, T0);
  h.threadDtos.set("thr_caller", { id: "thr_caller", status: "idle" });
  h.eventLog.set("thr_caller", [
    { seq: 1, type: "turn/started", createdAt: T0, data: {} },
    { seq: 2, type: "turn/completed", createdAt: T0 + 10, data: {} },
  ]);
  h.queues.set("thr_caller", []);
  await wd.onThreadIdle({ id: "thr_caller", status: "idle" } as WatchdogThreadDto);
  assert.equal(h.store.get(delegation.id)!.status, "running");
  // The mark is a plain "waiting" — the window has not started.
  const mark0 = h.store.findSetupError(
    h.store.get(delegation.id)!,
    "helpers-pending",
  );
  assert.equal(mark0?.message, "waiting");

  // The helper works LONGER than the first-response window (route s:
  // firstResponseSeconds 30 s). The delegation must not collapse.
  nowMs = T0 + 10 * 60 * 1000;
  await wd.checkTimers();
  assert.equal(h.store.get(delegation.id)!.status, "running");

  // The helper finishes — the post-helper window starts NOW.
  h.store.setHelperTerminal(res.helperId, "done");
  await wd.checkTimers();
  assert.equal(h.store.get(delegation.id)!.status, "running");
  const mark1 = h.store.findSetupError(
    h.store.get(delegation.id)!,
    "helpers-pending",
  );
  assert.ok(mark1 && mark1.message !== "waiting", "zero-time stamped");

  // Inside the window — still running; past it — the outcome path runs
  // and lifts the mark.
  nowMs += 20_000;
  await wd.checkTimers();
  assert.equal(h.store.get(delegation.id)!.status, "running");
  nowMs += 20_000;
  await wd.checkTimers();
  const fresh = h.store.get(delegation.id)!;
  assert.equal(
    h.store.findSetupError(fresh, "helpers-pending"),
    undefined,
    "the expired window hands over to the outcome path",
  );
});

test("review: a terminal delegation cancels its helpers through the store hook", async () => {
  const h = makeDeps();
  const delegation = executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const fired: number[] = [];
  h.store.onDelegationFinished = (id) => {
    fired.push(id);
    void h.helperWd().cancelHelpersOfDelegation(id);
  };
  h.store.setStatus(delegation.id, "failed");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fired, [delegation.id]);
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.deepEqual(h.stops, ["thr_h1"]);
});

test("review: the finished hook fires on reissue too", async () => {
  const h = makeDeps();
  const delegation = executorCaller(h);
  const fired: [number, string][] = [];
  h.store.onDelegationFinished = (id, status) => {
    fired.push([id, status]);
  };
  h.store.setStatus(delegation.id, "stalled");
  const next = h.store.reissue(delegation.id, {
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  assert.ok(next);
  assert.deepEqual(fired, [
    [delegation.id, "stalled"],
    [delegation.id, "reissued"],
  ]);
});

test("review: the CLI helper call needs an ACTIVE calling thread", async () => {
  const h = makeDeps({ caller: { status: "idle" } });
  executorCaller(h);
  const code = await errCode(() =>
    runHelper(
      { prompt: "x", threadId: "thr_caller", via: "cli" },
      h.deps,
    ),
  );
  assert.equal(code, "caller-not-allowed");
  // The tool path has no such requirement.
  const h2 = makeDeps({ caller: { status: "idle" } });
  executorCaller(h2);
  const res = await runHelper(
    { prompt: "x", threadId: "thr_caller", via: "tool" },
    h2.deps,
  );
  assert.equal(res.helperId, 1);
});

test("review: a row-less pre-r33 coordinator keeps the helper via the fallback", async () => {
  const h = makeDeps();
  h.deps.isCoordinatorFallback = () => true;
  const res = await runHelper(
    { prompt: "x", threadId: "thr_caller" },
    h.deps,
  );
  assert.equal(res.helperId, 1);
  // Without the fallback the same row-less caller is `no-role`.
  const h2 = makeDeps();
  h2.deps.isCoordinatorFallback = () => false;
  assert.equal(
    await errCode(() =>
      runHelper({ prompt: "x", threadId: "thr_caller" }, h2.deps),
    ),
    "no-role",
  );
});

test("review: a side chat inherits the source thread's role", async () => {
  const h = makeDeps({ caller: { sourceThreadId: "thr_src" } });
  h.store.setThreadRole("thr_src", "orchestrator", "hook");
  const res = await runHelper(
    { prompt: "x", threadId: "thr_caller" },
    h.deps,
  );
  assert.equal(res.helperId, 1);
  const h2 = makeDeps({ caller: { sourceThreadId: "thr_src2" } });
  h2.store.setThreadRole("thr_src2", "executor", "hook");
  const res2 = await runHelper(
    { prompt: "x", threadId: "thr_caller" },
    h2.deps,
  );
  assert.equal(res2.helperId, 1);
});

test("review: a manually stopped helper reads as cancelled, not done", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  h.eventLog.set("thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 100, data: {} },
    {
      seq: 2,
      type: "system/thread/interrupted",
      createdAt: T0 + 200,
      data: { reason: "manual-stop" },
    },
  ]);
  await h.helperWd().onThreadIdle({ id: "thr_h1", status: "idle" });
  assert.equal(h.store.helper(1)!.status, "cancelled");
  assert.equal(h.callerLines.length, 1);
});

test("review: the helpers-pending mark is not duplicated", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const delegation = h.store.byThreadId("thr_caller")!;
  // Two idle evaluations while helpers work — one mark, not two.
  const bbCli = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  const wd = createWatchdog({
    store: h.store,
    bbCli,
    threads: h.threads,
    loadPolicy: h.deps.loadPolicy,
    dispatchToRoute: async () => {
      throw new Error("unreachable");
    },
    dispatchSteps: async () => {
      throw new Error("unreachable");
    },
    retrySetup: async () => [],
    enqueue: (fn: () => Promise<unknown>) => fn(),
    t: T,
    now: () => T0,
  } as never);
  h.store.setTurnStarted(delegation.id, T0);
  h.threadDtos.set("thr_caller", { id: "thr_caller", status: "idle" });
  h.eventLog.set("thr_caller", [
    { seq: 1, type: "turn/started", createdAt: T0, data: {} },
    { seq: 2, type: "turn/completed", createdAt: T0 + 10, data: {} },
  ]);
  h.queues.set("thr_caller", []);
  await wd.onThreadIdle({ id: "thr_caller", status: "idle" } as WatchdogThreadDto);
  await wd.onThreadIdle({ id: "thr_caller", status: "idle" } as WatchdogThreadDto);
  const errors = JSON.parse(
    h.store.get(delegation.id)!.setup_errors,
  ) as { step: string }[];
  assert.equal(
    errors.filter((e) => e.step === "helpers-pending").length,
    1,
  );
});

test("review: `HLP-1 · …` from tasks is an executor, not a helper", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.insert({
    taskKey: "HLP-1",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  const probes: RoleDecisionProbes = {
    threadRole: (id) => store.threadRole(id),
    pendingRole: () => undefined,
    activeDelegationByTaskKey: (key) =>
      store.activeByTaskKey(key),
    helperById: () => undefined,
  };
  handleMessageDispatch(
    makeMessageDispatchHookContext({
      thread: {
        id: "thr_hlp",
        status: "pending",
        parentThreadId: null,
        originPluginId: "tasks",
        title: "HLP-1 · clean up the helpers",
      },
      attempt: "start-turn",
      project: { id: "proj_a" },
    }),
    probes,
    (id, role) => store.setThreadRole(id, role, "hook"),
  );
  assert.equal(store.threadRole("thr_hlp")!.role, "executor");
});

test("review: archived helper lifts the executor's wait within the window", async () => {
  const h = makeDeps();
  executorCaller(h);
  const res = await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  // The helper thread is archived — the helper watchdog cancels it…
  await h.helperWd().onThreadGone({ id: "thr_h1" }, "archived");
  assert.equal(h.store.helper(res.helperId)!.status, "cancelled");
  // …and the delegation's wait mark resolves on the next beat: stamped
  // zero-time, then the window/outcome path — not a stuck "waiting".
  const delegation = h.store.byThreadId("thr_caller")!;
  h.store.addSetupError(delegation.id, "helpers-pending", "waiting");
  const bbCli = { run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  let nowMs = T0;
  const wd = createWatchdog({
    store: h.store,
    bbCli,
    threads: h.threads,
    loadPolicy: h.deps.loadPolicy,
    dispatchToRoute: async () => {
      throw new Error("unreachable");
    },
    dispatchSteps: async () => {
      throw new Error("unreachable");
    },
    retrySetup: async () => [],
    enqueue: (fn: () => Promise<unknown>) => fn(),
    t: T,
    now: () => nowMs,
  } as never);
  h.store.setTurnStarted(delegation.id, T0);
  await wd.checkTimers();
  const mark = h.store.findSetupError(
    h.store.get(delegation.id)!,
    "helpers-pending",
  );
  assert.ok(mark && mark.message !== "waiting");
});

// ── §2.3 r34.15–r34.18 (PLUG-438): the helper preset is read and checked ──

const acpDevinLoad = (): PolicyLoad => ({
  ...goodLoad,
  policy: parsePolicy(JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    levels: { simple: { chain: ["s"] } },
    routes: { s: { preset: "opus", provider: "acp-devin", firstResponseSeconds: 30 } },
  })).policy!,
});

const helperErr = async (fn: () => Promise<unknown>): Promise<OrchestratorError> => {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof OrchestratorError, `unexpected error ${e}`);
    return e;
  }
  throw new Error("expected an OrchestratorError");
};

test("§2.3 PLUG-438: an acp-devin swe-2-1-medium/max helper preset spawns with the pair", async () => {
  const h = makeDeps();
  executorCaller(h);
  h.deps.loadPolicy = async () => acpDevinLoad();
  h.deps.presetShow = async () => ({
    providerId: "acp-devin",
    modelId: "swe-2-1-medium",
    reasoningLevel: "max",
  });
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.spawnCalls[0]!.providerId, "acp-devin");
  assert.equal(h.spawnCalls[0]!.model, "swe-2-1-medium");
  assert.equal(h.spawnCalls[0]!.reasoningLevel, "max");
});

for (const level of ["high", "xhigh", "max"] as const) {
  test(`§2.3 PLUG-524 (C1): acp-devin claude-opus-5-5-medium/${level} helper preset spawns with the exact pair`, async () => {
    const h = makeDeps();
    executorCaller(h);
    h.deps.loadPolicy = async () => acpDevinLoad();
    h.deps.presetShow = async () => ({
      providerId: "acp-devin",
      modelId: "claude-opus-5-5-medium",
      reasoningLevel: level,
    });
    await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.spawnCalls[0]!.providerId, "acp-devin");
    assert.equal(h.spawnCalls[0]!.model, "claude-opus-5-5-medium");
    assert.equal(h.spawnCalls[0]!.reasoningLevel, level);
  });
}

test("§2.3 ADR-0088: acp-devin helper preset swe-2-flash-medium/medium → spawns", async () => {
  const h = makeDeps();
  executorCaller(h);
  h.deps.loadPolicy = async () => acpDevinLoad();
  h.deps.presetShow = async () => ({
    providerId: "acp-devin",
    modelId: "swe-2-flash-medium",
    reasoningLevel: "medium",
  });
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.spawnCalls[0]!.model, "swe-2-flash-medium");
  assert.equal(h.spawnCalls[0]!.reasoningLevel, "medium");
});

for (const [name, fields, shown] of [
  ["swe-2", { modelId: "swe-2", reasoningLevel: "max" }, /swe-2\/max$/],
  ["swe-2-high", { modelId: "swe-2-high", reasoningLevel: "max" }, /swe-2-high\/max$/],
  ["swe-2-flash-medium", { modelId: "swe-2-flash-medium", reasoningLevel: "max" }, /swe-2-flash-medium\/max$/],
  ["swe-2-1-medium high (PLUG-524 C2)", { modelId: "swe-2-1-medium", reasoningLevel: "high" }, /swe-2-1-medium\/high$/],
  ["xhigh", { modelId: "swe-2-1-medium", reasoningLevel: "xhigh" }, /swe-2-1-medium\/xhigh$/],
  ["no reasoningLevel", { modelId: "swe-2-1-medium" }, /swe-2-1-medium\/—$/],
  ["no modelId", { reasoningLevel: "max" }, /—\/max$/],
  ["claude-opus-5-5-medium medium (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "medium" }, /claude-opus-5-5-medium\/medium$/],
  ["claude-opus-5-5-medium low (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "low" }, /claude-opus-5-5-medium\/low$/],
  ["claude-opus-5-5-medium empty reasoningLevel (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium", reasoningLevel: "" }, /claude-opus-5-5-medium\/—$/],
  ["claude-opus-5-5-medium no reasoningLevel (PLUG-524 C2)", { modelId: "claude-opus-5-5-medium" }, /claude-opus-5-5-medium\/—$/],
  ["claude-opus-5-medium max (PLUG-524 C2)", { modelId: "claude-opus-5-medium", reasoningLevel: "max" }, /claude-opus-5-medium\/max$/],
] as const) {
  test(`§2.3 PLUG-438: acp-devin helper preset ${name} → devin-preset-contract, failed, no spawn`, async () => {
    const h = makeDeps();
    executorCaller(h);
    h.deps.loadPolicy = async () => acpDevinLoad();
    h.deps.presetShow = async () => ({ providerId: "acp-devin", ...fields });
    const err = await helperErr(() =>
      runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
    );
    assert.equal(err.code, "devin-preset-contract");
    assert.match(
      err.message,
      /^preset opus: acp-devin requires modelId swe-2-1-medium with reasoningLevel max, swe-2-flash-medium with reasoningLevel medium or modelId claude-opus-5-5-medium with reasoningLevel high, xhigh or max, preset has: /,
    );
    assert.match(err.message, shown);
    assert.equal(h.spawnCalls.length, 0);
    assert.equal(h.store.helper(1)!.status, "failed");
  });
}

for (const [name, presetShow, errorText] of [
  ["no presetShow dependency", undefined, /presetShow is not available/],
  ["presetShow throws", async () => { throw new Error("cli exploded"); }, /cli exploded/],
  ["presetShow answers undefined", async () => undefined, /empty response/],
] as const) {
  test(`§2.3 PLUG-438: helper ${name} → neutral devin-preset-contract, failed, no spawn`, async () => {
    const h = makeDeps();
    executorCaller(h);
    (h.deps as { presetShow?: unknown }).presetShow = presetShow;
    const err = await helperErr(() =>
      runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
    );
    assert.equal(err.code, "devin-preset-contract");
    assert.match(err.message, /^preset opus: cannot read the helper preset \(/);
    assert.match(err.message, errorText);
    assert.match(err.message, /provider and model are unchecked — the helper was not started$/);
    assert.doesNotMatch(err.message, /acp-devin/);
    assert.equal(h.spawnCalls.length, 0);
    assert.equal(h.store.helper(1), undefined);
  });
}

test("§2.3 PLUG-438: an unreadable preset named claude is refused the same neutral way", async () => {
  const claudePolicy = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { simple: { chain: ["c"] } },
      routes: { c: { preset: "claude", provider: "claude-code" } },
    }),
  ).policy!;
  const h = makeDeps({ load: { ...goodLoad, policy: claudePolicy } });
  executorCaller(h);
  h.deps.presetShow = async (name) => {
    throw new Error(`preset ${name} not found`);
  };
  const err = await helperErr(() =>
    runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
  );
  assert.equal(err.code, "devin-preset-contract");
  assert.match(err.message, /^preset claude: cannot read the helper preset \(preset claude not found\)/);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.store.helper(1), undefined);
});

test("§2.3 PLUG-438/PLUG-449: a read preset without providerId refuses needs-configuration before the row", async () => {
  const h = makeDeps();
  executorCaller(h);
  h.deps.presetShow = async () => ({ modelId: "m" });
  const err = await helperErr(() =>
    runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps),
  );
  assert.equal(err.code, "needs-configuration");
  assert.match(err.message, /missing providerId/);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.store.helper(1), undefined);
});

// ── PLUG-552: the first-response window ends with the first response ──

const loadOf = (p: Record<string, unknown>): PolicyLoad => {
  const parsed = parsePolicy(
    JSON.stringify({ version: 1, publicProjects: ["proj_a"], ...p }),
  );
  assert.ok(parsed.policy, JSON.stringify(parsed.errors));
  return { policy: parsed.policy!, errors: [], warnings: [], unavailableRoutes: [] };
};

type Ev = { seq: number; type: string; createdAt: number; data: Record<string, unknown> };
const pushEvents = (h: ReturnType<typeof makeDeps>, threadId: string, evs: Ev[]) => {
  h.eventLog.set(threadId, [...(h.eventLog.get(threadId) ?? []), ...evs]);
};

test("PLUG-552 (1): silence before the first response → stalled + stop + one line", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  // Journal events that are NOT a response (§5.1) do not open the turn.
  pushEvents(h, "thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    {
      seq: 2,
      type: "item/started",
      createdAt: T0 + 1_500,
      data: { item: { type: "userMessage" } },
    },
  ]);
  h.setNow(T0 + 20_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.equal(h.store.helper(1)!.first_response_at, null);
  // The window opened at `turn/started` (T+1 s): 30 s later — stalled.
  h.setNow(T0 + 1_000 + 31_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.callerLines.length, 1);
  // Another beat repeats nothing.
  await wd.checkTimers();
  assert.equal(h.callerLines.length, 1);
  assert.deepEqual(h.stops, ["thr_h1"]);
});

test("PLUG-552 (2): a 120 s pause after the first response keeps the helper running, then done", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  h.threadDtos.set("thr_h1", { id: "thr_h1", status: "active" });
  pushEvents(h, "thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    {
      seq: 2,
      type: "item/started",
      createdAt: T0 + 3_000,
      data: { item: { type: "agentMessage" } },
    },
  ]);
  h.setNow(T0 + 5_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.first_response_at, T0 + 3_000);
  // A long `Write` argument: no journal event for 120 s (> 30 s window).
  for (const at of [40_000, 90_000, 123_000]) {
    h.setNow(T0 + at);
    await wd.checkTimers();
    assert.equal(h.store.helper(1)!.status, "running");
  }
  await wd.reconcile();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.deepEqual(h.stops, []);
  // The turn ends normally → done, no line.
  pushEvents(h, "thr_h1", [
    { seq: 3, type: "turn/completed", createdAt: T0 + 124_000, data: { status: "completed" } },
  ]);
  h.threadDtos.set("thr_h1", { id: "thr_h1", status: "idle" });
  await wd.onThreadIdle({ id: "thr_h1", status: "idle" });
  assert.equal(h.store.helper(1)!.status, "done");
  assert.deepEqual(h.stops, []);
  assert.equal(h.callerLines.length, 0);
});

/** Run one helper on `load`, then check the verdict at two clock points. */
async function windowVerdicts(
  load: PolicyLoad,
  input: { level?: string; preset?: string },
  aliveAtMs: number,
  stalledAtMs: number,
) {
  const h = makeDeps({ load });
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller", ...input }, h.deps);
  const wd = h.helperWd();
  h.setNow(T0 + aliveAtMs);
  await wd.checkTimers();
  const alive = h.store.helper(1)!.status;
  h.setNow(T0 + stalledAtMs);
  await wd.checkTimers();
  return [alive, h.store.helper(1)!.status];
}

test("PLUG-552 (3): the window cascade — route, same-provider route, byProvider, global, default", async () => {
  const levels = { simple: { chain: ["a"] } };
  const bare = { preset: "opus", provider: "claude-code" };
  // 1. The route's own window.
  assert.deepEqual(
    await windowVerdicts(
      loadOf({ levels, routes: { a: { ...bare, firstResponseSeconds: 40 } }, firstResponseSeconds: 300 }),
      {}, 39_000, 41_000,
    ),
    ["running", "stalled"],
  );
  // 2. A route without the field borrows a same-provider route's window
  //    (also on a `--preset` launch).
  const sameProvider = loadOf({
    levels,
    routes: {
      a: bare,
      b: { preset: "sonnet", provider: "claude-code", firstResponseSeconds: 200 },
      c: { preset: "gpt", provider: "codex", firstResponseSeconds: 31 },
    },
    firstResponseSecondsByProvider: { "claude-code": 500 },
    firstResponseSeconds: 45,
  });
  assert.deepEqual(await windowVerdicts(sameProvider, {}, 199_000, 201_000), ["running", "stalled"]);
  assert.deepEqual(
    await windowVerdicts(sameProvider, { preset: "opus" }, 199_000, 201_000),
    ["running", "stalled"],
  );
  // 3. `firstResponseSecondsByProvider` when no same-provider route sets one.
  const byProvider = loadOf({
    levels,
    routes: { a: bare, c: { preset: "gpt", provider: "codex", firstResponseSeconds: 31 } },
    firstResponseSecondsByProvider: { "claude-code": 150 },
    firstResponseSeconds: 45,
  });
  assert.deepEqual(await windowVerdicts(byProvider, {}, 149_000, 151_000), ["running", "stalled"]);
  assert.deepEqual(
    await windowVerdicts(byProvider, { preset: "opus" }, 149_000, 151_000),
    ["running", "stalled"],
  );
  // 4. The policy's global window.
  assert.deepEqual(
    await windowVerdicts(loadOf({ levels, routes: { a: bare }, firstResponseSeconds: 45 }), {}, 44_000, 46_000),
    ["running", "stalled"],
  );
  // 5. The default — 90 s, the same as the delegation watchdog.
  assert.deepEqual(
    await windowVerdicts(loadOf({ levels, routes: { a: bare } }), {}, 89_000, 91_000),
    ["running", "stalled"],
  );
});

test("PLUG-552 (4): after interrupted + resume the window counts from the new turn", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  // Turn 1 answered, the cursor read part of it.
  pushEvents(h, "thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    { seq: 2, type: "item/agentMessage/delta", createdAt: T0 + 2_000, data: {} },
  ]);
  h.setNow(T0 + 3_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.first_response_at, T0 + 2_000);
  // More of turn 1 (unread) and a restart marker; the resume starts at T+60 s.
  pushEvents(h, "thr_h1", [
    { seq: 3, type: "item/reasoning/textDelta", createdAt: T0 + 50_000, data: {} },
    { seq: 4, type: "system/thread/interrupted", createdAt: T0 + 55_000, data: { reason: "restart" } },
  ]);
  h.setNow(T0 + 60_000);
  await wd.onTurnFailed({ threadId: "thr_h1" });
  const resumed = h.store.helper(1)!;
  assert.equal(resumed.status, "running");
  assert.equal(resumed.resume_count, 1);
  assert.equal(resumed.turn_started_at, T0 + 60_000);
  assert.equal(resumed.first_response_at, null);
  // Turn 1's late response does not answer the resumed turn …
  h.setNow(T0 + 70_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.equal(h.store.helper(1)!.first_response_at, null);
  // … and the resumed turn silent past 30 s is stalled.
  h.setNow(T0 + 60_000 + 31_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_h1"]);
  assert.equal(h.callerLines.length, 1);
});

test("PLUG-552 (4): a resumed turn that answers keeps running through a long pause", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  pushEvents(h, "thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    { seq: 2, type: "system/thread/interrupted", createdAt: T0 + 5_000, data: { reason: "restart" } },
  ]);
  h.setNow(T0 + 10_000);
  await wd.onTurnFailed({ threadId: "thr_h1" });
  pushEvents(h, "thr_h1", [
    { seq: 3, type: "turn/started", createdAt: T0 + 12_000, data: {} },
    { seq: 4, type: "item/toolCall/progress", createdAt: T0 + 20_000, data: {} },
  ]);
  h.setNow(T0 + 21_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.turn_started_at, T0 + 12_000);
  assert.equal(h.store.helper(1)!.first_response_at, T0 + 20_000);
  h.setNow(T0 + 200_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.deepEqual(h.stops, []);
});

test("PLUG-552: an unreadable journal is not silence — no stalled decision", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  const list = h.threads.events.list;
  h.threads.events.list = async () => {
    throw new Error("journal down");
  };
  h.setNow(T0 + 120_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  h.threads.events.list = list;
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "stalled");
});

test("PLUG-552: a response past the first page of the journal still counts", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  const evs: Ev[] = [];
  for (let i = 1; i <= 150; i++) {
    evs.push({ seq: i, type: "thread/status", createdAt: T0 + i, data: {} });
  }
  evs.push({ seq: 151, type: "item/agentMessage/delta", createdAt: T0 + 151, data: {} });
  pushEvents(h, "thr_h1", evs);
  h.setNow(T0 + 120_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "running");
  assert.equal(h.store.helper(1)!.last_seq, 151);
});

test("PLUG-552: the migration stamps running helpers that already read their journal", () => {
  const db = new Database(":memory:");
  const migration = MIGRATIONS.findIndex((sql) =>
    sql.startsWith("ALTER TABLE helpers ADD COLUMN first_response_at INTEGER;"),
  );
  assert.ok(migration >= 0);
  for (const m of MIGRATIONS.slice(0, migration)) db.exec(m);
  const insert = db.prepare(
    `INSERT INTO helpers (caller_thread_id, coordinator_thread_id, thread_id,
       preset, status, turn_started_at, last_seq, created_at, updated_at)
     VALUES ('thr_demo01', 'thr_demo01', ?, 'opus', ?, ?, ?, 1, 2)`,
  );
  insert.run("thr_demo02", "running", 500, 7); // live, read its journal
  insert.run("thr_demo03", "running", 600, null); // nothing read yet
  insert.run("thr_demo04", "done", null, 9); // terminal
  db.exec(MIGRATIONS[migration]!);
  const rows = db
    .prepare(`SELECT thread_id, first_response_at FROM helpers ORDER BY id`)
    .all() as { thread_id: string; first_response_at: number | null }[];
  assert.deepEqual(rows, [
    { thread_id: "thr_demo02", first_response_at: 500 },
    { thread_id: "thr_demo03", first_response_at: null },
    { thread_id: "thr_demo04", first_response_at: null },
  ]);
});

test("PLUG-552 (review a): helper route removed from policy falls back to policy global window, then 90 s", async () => {
  const levels = { simple: { chain: ["a"] } };
  const initialLoad = loadOf({
    levels,
    routes: { a: { preset: "opus", provider: "claude-code", firstResponseSeconds: 200 } },
  });
  // Case 1: policy reloaded without route `a` — ignores other routes and
  // `firstResponseSecondsByProvider`, uses policy's global `firstResponseSeconds`.
  const load1: PolicyLoad = { ...initialLoad };
  const h1 = makeDeps({ load: load1 });
  executorCaller(h1);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h1.deps);
  Object.assign(
    load1,
    loadOf({
      levels: { simple: { chain: ["other"] } },
      routes: { other: { preset: "sonnet", provider: "claude-code", firstResponseSeconds: 240 } },
      firstResponseSecondsByProvider: { "claude-code": 300 },
      firstResponseSeconds: 45,
    }),
  );
  const wd1 = h1.helperWd();
  h1.setNow(T0 + 44_000);
  await wd1.checkTimers();
  assert.equal(h1.store.helper(1)!.status, "running");
  h1.setNow(T0 + 46_000);
  await wd1.checkTimers();
  assert.equal(h1.store.helper(1)!.status, "stalled");

  // Case 2: policy reloaded without route `a` and without global
  // `firstResponseSeconds` — falls back to 90 s default.
  const load2: PolicyLoad = { ...initialLoad };
  const h2 = makeDeps({ load: load2 });
  executorCaller(h2);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h2.deps);
  Object.assign(
    load2,
    loadOf({
      levels: { simple: { chain: ["other"] } },
      routes: { other: { preset: "sonnet", provider: "claude-code", firstResponseSeconds: 240 } },
      firstResponseSecondsByProvider: { "claude-code": 300 },
    }),
  );
  const wd2 = h2.helperWd();
  h2.setNow(T0 + 89_000);
  await wd2.checkTimers();
  assert.equal(h2.store.helper(1)!.status, "running");
  h2.setNow(T0 + 91_000);
  await wd2.checkTimers();
  assert.equal(h2.store.helper(1)!.status, "stalled");

  // Case 3: policy temporarily invalid (`policy: null`) — falls back to 90 s.
  const load3: PolicyLoad = { ...initialLoad };
  const h3 = makeDeps({ load: load3 });
  executorCaller(h3);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h3.deps);
  load3.policy = null;
  const wd3 = h3.helperWd();
  h3.setNow(T0 + 89_000);
  await wd3.checkTimers();
  assert.equal(h3.store.helper(1)!.status, "running");
  h3.setNow(T0 + 91_000);
  await wd3.checkTimers();
  assert.equal(h3.store.helper(1)!.status, "stalled");
});

test("PLUG-552 (review b): journal page events are processed in ascending seq order", async () => {
  // Case 1: descending / scrambled page with `turn/started` + two responses —
  // `turn/started` is applied first, earliest response wins, `last_seq` hits max.
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const seenOrders: Array<string | undefined> = [];
  const pages: Ev[][] = [
    [
      { seq: 3, type: "item/agentMessage/delta", createdAt: T0 + 4_000, data: {} },
      { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
      { seq: 2, type: "item/started", createdAt: T0 + 2_000, data: { item: { type: "agentMessage" } } },
    ],
  ];
  h.threads.events.list = async (a) => {
    seenOrders.push(a.order);
    const page = pages.shift() ?? [];
    return a.afterSeq !== undefined ? page.filter((e) => e.seq > a.afterSeq!) : page;
  };
  const wd = h.helperWd();
  h.setNow(T0 + 45_000);
  await wd.checkTimers();
  assert.deepEqual(seenOrders, ["asc"]);
  assert.equal(h.store.helper(1)!.status, "running");
  assert.equal(h.store.helper(1)!.turn_started_at, T0 + 1_000);
  assert.equal(h.store.helper(1)!.first_response_at, T0 + 2_000);
  assert.equal(h.store.helper(1)!.last_seq, 3);
  assert.deepEqual(h.stops, []);

  // Case 2: descending page with a newer `turn/started` (seq 5) returned BEFORE
  // the previous turn's response (seq 4) — sorting by seq opens the new turn's
  // window cleanly (`first_response_at` is NULL), so silence stalls the new turn.
  const h2 = makeDeps();
  executorCaller(h2);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h2.deps);
  const pages2: Ev[][] = [
    [
      { seq: 5, type: "turn/started", createdAt: T0 + 50_000, data: {} },
      { seq: 4, type: "item/agentMessage/delta", createdAt: T0 + 20_000, data: {} },
    ],
  ];
  h2.threads.events.list = async (a) => {
    const page = pages2.shift() ?? [];
    return a.afterSeq !== undefined ? page.filter((e) => e.seq > a.afterSeq!) : page;
  };
  const wd2 = h2.helperWd();
  h2.setNow(T0 + 60_000);
  await wd2.checkTimers();
  assert.equal(h2.store.helper(1)!.status, "running");
  assert.equal(h2.store.helper(1)!.turn_started_at, T0 + 50_000);
  assert.equal(h2.store.helper(1)!.first_response_at, null);
  assert.equal(h2.store.helper(1)!.last_seq, 5);
  h2.setNow(T0 + 50_000 + 31_000);
  await wd2.checkTimers();
  assert.equal(h2.store.helper(1)!.status, "stalled");
  assert.deepEqual(h2.stops, ["thr_h1"]);
});

test("PLUG-552 (review): concurrent resume during events.list does not roll back the resumed turn", async () => {
  const h = makeDeps();
  executorCaller(h);
  await runHelper({ prompt: "x", threadId: "thr_caller" }, h.deps);
  const wd = h.helperWd();
  pushEvents(h, "thr_h1", [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    { seq: 2, type: "item/agentMessage/delta", createdAt: T0 + 2_000, data: {} },
    {
      seq: 3,
      type: "system/thread/interrupted",
      createdAt: T0 + 20_000,
      data: { reason: "restart" },
    },
  ]);
  const origList = h.threads.events.list;
  let raced = false;
  h.threads.events.list = async (a) => {
    if (a.order === "asc" && !raced) {
      raced = true;
      await wd.onTurnFailed({ threadId: "thr_h1" });
    }
    return origList(a);
  };
  h.setNow(T0 + 25_000);
  await wd.checkTimers();
  assert.equal(raced, true);
  const after = h.store.helper(1)!;
  assert.equal(after.status, "running");
  assert.equal(after.resume_count, 1);
  assert.equal(after.turn_started_at, T0 + 25_000);
  assert.equal(after.first_response_at, null);
  assert.equal(after.last_seq, 3);
  assert.deepEqual(h.stops, []);
  // Silence on the resumed turn still stalls after the 30 s window.
  h.setNow(T0 + 25_000 + 31_000);
  await wd.checkTimers();
  assert.equal(h.store.helper(1)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_h1"]);
});

// ── PLUG-640 (§55.8): rejected turn start after a clean turn ─────────

type HelperEntry =
  | "onThreadIdle"
  | "onThreadFailed"
  | "onTurnFailed"
  | "reconcile-idle"
  | "reconcile-error";

const ALL_ENTRIES: readonly HelperEntry[] = [
  "onThreadIdle",
  "onThreadFailed",
  "onTurnFailed",
  "reconcile-idle",
  "reconcile-error",
];

const IDLE_ENTRIES: readonly HelperEntry[] = ["onThreadIdle", "reconcile-idle"];

const makeCleanStartEvs = (
  extra: Array<{ type: string; data: Record<string, unknown>; dt?: number }>,
): Ev[] => {
  const base: Array<{ type: string; data: Record<string, unknown>; dt?: number }> = [
    { type: "turn/started", data: {}, dt: 1_000 },
    { type: "turn/completed", data: { status: "completed" }, dt: 2_000 },
    ...extra,
  ];
  return base.map((e, i) => ({
    seq: i + 1,
    type: e.type,
    createdAt: T0 + (e.dt ?? 3_000 + i * 100),
    data: e.data,
  }));
};

const refusedPair = (
  over: {
    message?: string;
    detail?: string;
    reason?: string;
    requestId?: string;
    code?: string;
  } = {},
): Array<{ type: string; data: Record<string, unknown> }> => {
  const reqId = over.requestId ?? "req-1";
  const msg = over.message ?? "start refused";
  const detail = over.detail ?? msg;
  return [
    {
      type: "client/turn/rejected",
      data: {
        requestId: reqId,
        message: msg,
        reason: over.reason ?? "other",
      },
    },
    {
      type: "system/error",
      data: {
        code: over.code ?? "thread_command_failed",
        detail,
      },
    },
  ];
};

async function runHelperEntry(
  entry: HelperEntry,
  evs: Ev[],
  signal?: { error?: { message?: string }; errorInfo?: { category?: string | null } | null },
) {
  const h = makeDeps({
    caller: {
      threadId: "thr_demo_call",
      projectId: "proj_d",
      environmentId: "env_d",
    },
  });
  h.store.setThreadRole("thr_demo_call", "executor", "hook");
  const d = h.store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_d",
    coordinatorThreadId: "thr_demo_crd",
    level: "simple",
    route: "s",
    preset: "opus",
    provider: "claude-code",
  });
  h.store.setThreadInfo(d.id, "thr_demo_call");
  h.store.setStatus(d.id, "running");
  await runHelper({ prompt: "check tail", threadId: "thr_demo_call" }, h.deps);
  const tid = "thr_h1";
  pushEvents(h, tid, evs);
  const wd = h.helperWd();
  if (entry === "onThreadIdle") {
    h.threadDtos.set(tid, { id: tid, status: "idle" });
    await wd.onThreadIdle({ id: tid, status: "idle" });
  } else if (entry === "onThreadFailed") {
    h.threadDtos.set(tid, { id: tid, status: "error" });
    await wd.onThreadFailed({ id: tid }, signal?.error);
  } else if (entry === "onTurnFailed") {
    h.threadDtos.set(tid, { id: tid, status: "error" });
    await wd.onTurnFailed({ threadId: tid, errorInfo: signal?.errorInfo });
  } else if (entry === "reconcile-idle") {
    h.threadDtos.set(tid, { id: tid, status: "idle" });
    await wd.reconcile();
  } else {
    h.threadDtos.set(tid, { id: tid, status: "error" });
    await wd.reconcile();
  }
  return { h, wd, tid, row: h.store.helper(1)! };
}

test("PLUG-640 H1: rejected start followed by provider/error rate-limit or billing → quota", async () => {
  for (const cat of ["rate-limit", "billing"] as const) {
    for (const entry of ALL_ENTRIES) {
      const evs = makeCleanStartEvs([
        ...refusedPair(),
        { type: "provider/error", data: { errorInfo: { category: cat } } },
      ]);
      const { h, row } = await runHelperEntry(entry, evs);
      assert.equal(row.status, "quota", `${cat} / ${entry}`);
      assert.equal(h.callerLines.length, 1, `${cat} / ${entry} line count`);
      assert.match(h.callerLines[0]!, new RegExp(`${cat} — start refused`), `${cat} / ${entry}`);
    }
  }
});

test("PLUG-640 H2: provider/error rate-limit before rejected start → quota", async () => {
  for (const entry of ALL_ENTRIES) {
    const evs = makeCleanStartEvs([
      { type: "provider/error", data: { errorInfo: { category: "rate-limit" } } },
      ...refusedPair(),
    ]);
    const { h, row } = await runHelperEntry(entry, evs);
    assert.equal(row.status, "quota", entry);
    assert.equal(h.callerLines.length, 1, entry);
    assert.match(h.callerLines[0]!, /rate-limit — start refused/, entry);
  }
});

test("PLUG-640 H3: rejected start without provider/error classifies quota by reason or text", async () => {
  for (const entry of ALL_ENTRIES) {
    const byReason = makeCleanStartEvs(refusedPair({ reason: "rate_limited" }));
    const r1 = await runHelperEntry(entry, byReason);
    assert.equal(r1.row.status, "quota", `reason / ${entry}`);
    assert.equal(r1.h.callerLines.length, 1, `reason / ${entry}`);

    const byText = makeCleanStartEvs(refusedPair({ message: "usage limit reached" }));
    const r2 = await runHelperEntry(entry, byText);
    assert.equal(r2.row.status, "quota", `text / ${entry}`);
    assert.equal(r2.h.callerLines.length, 1, `text / ${entry}`);
  }
});

test("PLUG-640 H4: rejected start without quota signals → failed with start refused", async () => {
  for (const entry of ALL_ENTRIES) {
    const evs = makeCleanStartEvs(refusedPair());
    const { h, row } = await runHelperEntry(entry, evs);
    assert.equal(row.status, "failed", entry);
    assert.equal(h.callerLines.length, 1, entry);
    assert.match(h.callerLines[0]!, /start refused/, entry);
  }
});

test("PLUG-640 H5: post-turn noise without paired thread_command_failed → done, no line", async () => {
  const cases: Array<{ label: string; extra: Array<{ type: string; data: Record<string, unknown> }> }> = [
    {
      label: "only provider/error",
      extra: [{ type: "provider/error", data: { errorInfo: { category: "rate-limit" } } }],
    },
    {
      label: "rejected without system/error",
      extra: [{ type: "client/turn/rejected", data: { requestId: "req-1", message: "start refused" } }],
    },
    {
      label: "system/error older than rejected",
      extra: [
        { type: "system/error", data: { code: "thread_command_failed", detail: "start refused" } },
        { type: "client/turn/rejected", data: { requestId: "req-1", message: "start refused" } },
      ],
    },
    {
      label: "system/error with other code",
      extra: refusedPair({ code: "other_error" }),
    },
  ];
  for (const c of cases) {
    for (const entry of IDLE_ENTRIES) {
      const { h, row } = await runHelperEntry(entry, makeCleanStartEvs(c.extra));
      assert.equal(row.status, "done", `${c.label} / ${entry}`);
      assert.deepEqual(h.callerLines, [], `${c.label} / ${entry}`);
    }
  }
});

test("PLUG-640 H6: rejected start followed by a new clean turn → done", async () => {
  for (const entry of IDLE_ENTRIES) {
    const evs = makeCleanStartEvs([
      ...refusedPair(),
      { type: "turn/started", data: {}, dt: 5_000 },
      { type: "turn/completed", data: { status: "completed" }, dt: 6_000 },
    ]);
    const { h, row } = await runHelperEntry(entry, evs);
    assert.equal(row.status, "done", entry);
    assert.deepEqual(h.callerLines, [], entry);
  }
});

test("PLUG-640 H7: rejected start then new client/turn/requested", async () => {
  for (const entry of IDLE_ENTRIES) {
    const inFlightEvs = makeCleanStartEvs([
      ...refusedPair({ requestId: "req-1", message: "first refused" }),
      { type: "client/turn/requested", data: { requestId: "req-2" } },
    ]);
    const r1 = await runHelperEntry(entry, inFlightEvs);
    assert.equal(r1.row.status, "running", `in-flight / ${entry}`);
    assert.deepEqual(r1.h.callerLines, [], `in-flight / ${entry}`);

    const rejectedAgainEvs = makeCleanStartEvs([
      ...refusedPair({ requestId: "req-1", message: "first refused" }),
      { type: "client/turn/requested", data: { requestId: "req-2" } },
      { type: "client/turn/rejected", data: { requestId: "req-2", message: "second refused" } },
    ]);
    const r2 = await runHelperEntry(entry, rejectedAgainEvs);
    assert.equal(r2.row.status, "failed", `rejected-again / ${entry}`);
    assert.equal(r2.h.callerLines.length, 1, `rejected-again / ${entry}`);
    assert.match(r2.h.callerLines[0]!, /first refused/, `rejected-again / ${entry}`);
  }
});

test("PLUG-640 H8: two paired rejected starts in a row → failed with newest text", async () => {
  for (const entry of IDLE_ENTRIES) {
    const evs = makeCleanStartEvs([
      ...refusedPair({ requestId: "req-1", message: "older refusal" }),
      ...refusedPair({ requestId: "req-2", message: "newer refusal" }),
    ]);
    const { h, row } = await runHelperEntry(entry, evs);
    assert.equal(row.status, "failed", entry);
    assert.equal(h.callerLines.length, 1, entry);
    assert.match(h.callerLines[0]!, /newer refusal/, entry);
  }
});

test("PLUG-640 H9: non-quota rejected start with quota only in signal → quota with signal text", async () => {
  const evs = makeCleanStartEvs(refusedPair());
  const r1 = await runHelperEntry("onThreadFailed", evs, { error: { message: "HTTP 429" } });
  assert.equal(r1.row.status, "quota");
  assert.equal(r1.h.callerLines.length, 1);
  assert.match(r1.h.callerLines[0]!, /HTTP 429/);

  const r2 = await runHelperEntry("onTurnFailed", evs, {
    errorInfo: { category: "quota_exceeded" },
  });
  assert.equal(r2.row.status, "quota");
  assert.equal(r2.h.callerLines.length, 1);
  assert.match(r2.h.callerLines[0]!, /turn failed \(quota_exceeded\)/);
});

test("PLUG-640 H10: failed turn/completed boom with thread.failed 429 → quota with signal text", async () => {
  const evs: Ev[] = [
    { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
    {
      seq: 2,
      type: "turn/completed",
      createdAt: T0 + 2_000,
      data: { status: "failed", error: { message: "boom" } },
    },
  ];
  const { h, row } = await runHelperEntry("onThreadFailed", evs, {
    error: { message: "HTTP 429" },
  });
  assert.equal(row.status, "quota");
  assert.equal(h.callerLines.length, 1);
  assert.match(h.callerLines[0]!, /HTTP 429/);
});

test("PLUG-640 H11: rejected start without turn/completed in tail → failed with start refused", async () => {
  for (const entry of ALL_ENTRIES) {
    const evs: Ev[] = [
      { seq: 1, type: "turn/started", createdAt: T0 + 1_000, data: {} },
      {
        seq: 2,
        type: "client/turn/rejected",
        createdAt: T0 + 2_000,
        data: { requestId: "req-1", message: "start refused", reason: "other" },
      },
      {
        seq: 3,
        type: "system/error",
        createdAt: T0 + 2_100,
        data: { code: "thread_command_failed", detail: "start refused" },
      },
    ];
    const { h, row } = await runHelperEntry(entry, evs);
    assert.equal(row.status, "failed", entry);
    assert.equal(h.callerLines.length, 1, entry);
    assert.match(h.callerLines[0]!, /start refused/, entry);
  }
});

test("PLUG-640 H12: H4 outcome followed by another reconcile → one line, one stop", async () => {
  const evs = makeCleanStartEvs(refusedPair());
  const { h, wd, tid, row } = await runHelperEntry("onThreadIdle", evs);
  assert.equal(row.status, "failed");
  h.threadDtos.set(tid, { id: tid, status: "idle" });
  await wd.reconcile();
  assert.equal(h.callerLines.length, 1);
  assert.deepEqual(h.stops, [tid]);
});

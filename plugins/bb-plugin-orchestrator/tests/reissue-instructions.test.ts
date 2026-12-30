import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { DelegationStore, MIGRATIONS, type DelegationRow } from "../src/store.js";
import {
  createDelegateQueue,
  dispatchToRoute,
  runDelegate,
  type DelegateDeps,
  type DispatchStepsDeps,
} from "../src/delegate.js";
import { parsePolicy } from "../src/policy.js";
import {
  createWatchdog,
  type WatchdogThreadDto,
} from "../src/watchdog.js";
import { createPlugin } from "../server.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";
import {
  attachDispatchInstructions,
  withDispatchInstructions,
} from "../src/zero-leak-gate.js";
import { makeTempDir } from "./helpers/temp.js";

const T0 = 1_750_000_000_000;
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

const COORDINATOR: ThreadFacts = {
  threadId: "thr_coord",
  parentThreadId: null,
  title: "coordinate PLUG-594",
  originPluginId: null,
  projectId: "proj_main",
};

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  firstResponseSeconds: 30,
  limits: { maxActive: 10 },
  levels: {
    medium: {
      chain: ["r1", "r2", "r3"],
      autoFallback: true,
    },
    queued: {
      chain: ["r-busy", "r-next"],
      autoFallback: true,
    },
    design: {
      role: "architect",
      chain: ["arch-1", "arch-2"],
      autoFallback: true,
    },
    review: {
      role: "auditor",
      chain: ["rev-1", "rev-2"],
      autoFallback: true,
    },
  },
  routes: {
    r1: { preset: "p1", provider: "prov-1", model: "m1" },
    r2: { preset: "p2", provider: "prov-2", model: "m2" },
    r3: { preset: "p3", provider: "prov-3", model: "m3" },
    "r-busy": {
      preset: "p-busy",
      provider: "prov-busy",
      maxActive: 1,
      quotaGroup: "qg-busy",
      routeBusyWaitSeconds: 60,
    },
    "r-next": { preset: "p-next", provider: "prov-next" },
    "arch-1": { preset: "p-arch1", provider: "prov-1", model: "m1" },
    "arch-2": { preset: "p-arch2", provider: "prov-2", model: "m2" },
    "rev-1": { preset: "p-rev1", provider: "prov-1", model: "m1" },
    "rev-2": { preset: "p-rev2", provider: "prov-2", model: "m2" },
  },
});

const PRESET_PROVIDER: Record<string, { providerId: string; modelId: string }> = {
  p1: { providerId: "prov-1", modelId: "m1" },
  p2: { providerId: "prov-2", modelId: "m2" },
  p3: { providerId: "prov-3", modelId: "m3" },
  "p-busy": { providerId: "prov-busy", modelId: "mb" },
  "p-next": { providerId: "prov-next", modelId: "mn" },
  "p-arch1": { providerId: "prov-1", modelId: "m1" },
  "p-arch2": { providerId: "prov-2", modelId: "m2" },
  "p-rev1": { providerId: "prov-1", modelId: "m1" },
  "p-rev2": { providerId: "prov-2", modelId: "m2" },
};
const PRESETS = new Set(Object.keys(PRESET_PROVIDER));

interface SpawnRecord {
  prompt: string;
  providerId?: string;
  model?: string;
  pluginMetadata?: Record<string, unknown>;
  threadId: string;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function makeHarness(opts: {
  dbPath?: string;
  migrate?: boolean;
  gitInstructions?: string;
  now?: () => number;
} = {}) {
  let nowVal = T0;
  const now = opts.now ?? (() => nowVal);
  const db = new Database(opts.dbPath ?? ":memory:");
  if (opts.migrate !== false) {
    for (const m of MIGRATIONS) db.exec(m);
  }
  const store = new DelegationStore(db);

  const spawnCalls: SpawnRecord[] = [];
  const threadDtos = new Map<string, WatchdogThreadDto>();
  const threadMeta = new Map<string, Record<string, unknown>>();
  let seq = 0;

  const cli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        const taskKey = args[2] ?? "PLUG-594";
        return ok(
          JSON.stringify({
            task: {
              id: `task-${taskKey}`,
              key: taskKey,
              title: `Task ${taskKey}`,
              description: "Task description",
              status: "todo",
            },
            project: { name: "BB Plugins", linkedBbProjectId: "proj_bb" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      }
      if (key.startsWith("tasks preset show")) {
        const name = args[3] ?? "";
        const spec = PRESET_PROVIDER[name] ?? {
          providerId: "prov-1",
          modelId: "m1",
        };
        return ok(
          JSON.stringify({
            preset: {
              providerId: spec.providerId,
              modelId: spec.modelId,
              reasoningLevel: "medium",
              serviceTier: null,
              permissionMode: "auto",
              environmentKind: "project-default",
              baseBranch: null,
              machineId: null,
              instructions: "",
            },
          }),
        );
      }
      if (key.startsWith("tasks threads")) {
        return ok(JSON.stringify({ taskThreads: [] }));
      }
      if (key.startsWith("thread show")) {
        return ok(
          JSON.stringify({
            thread: {
              parentThreadId: COORDINATOR.threadId,
              parentNotifications: "auto",
              visibility: "hidden",
            },
          }),
        );
      }
      return ok();
    },
  };

  const threads = {
    spawn: async (a: {
      prompt: string;
      providerId?: string;
      model?: string;
      pluginMetadata?: Record<string, unknown>;
    }) => {
      const id = `thr_exec_${++seq}`;
      spawnCalls.push({
        prompt: a.prompt,
        providerId: a.providerId,
        model: a.model,
        pluginMetadata: a.pluginMetadata,
        threadId: id,
      });
      threadDtos.set(id, { id, status: "active" });
      if (a.pluginMetadata) threadMeta.set(id, a.pluginMetadata);
      return { id };
    },
    list: async () =>
      [...threadDtos.values()].map((d) => ({
        id: d.id,
        title: d.id,
        createdAt: now(),
      })),
    getPluginMetadata: async (a: { threadId: string }) =>
      threadMeta.get(a.threadId) ?? null,
    get: async (a: { threadId: string }) =>
      threadDtos.get(a.threadId) ?? { id: a.threadId, status: "idle" },
    update: async () => ({}),
    stop: async (a: { threadId: string }) => {
      threadDtos.set(a.threadId, { id: a.threadId, status: "idle" });
      return {};
    },
    send: async () => ({}),
    output: async () => null,
    events: { list: async () => [] },
    queuedMessages: {
      list: async () => [],
      delete: async () => ({}),
    },
  };

  const policyLoad = parsePolicy(POLICY_TEXT, PRESETS);
  const stepsDeps: DispatchStepsDeps = {
    store,
    bbCli: cli,
    threads: threads as never,
    primaryHostId: async () => "host_1",
    policy: () => policyLoad.policy,
    now,
    t: T_RU,
    ...(opts.gitInstructions !== undefined
      ? { gitInstructions: () => opts.gitInstructions }
      : {}),
  };

  const delegateDeps: DelegateDeps = {
    ...stepsDeps,
    loadPolicy: async () => policyLoad,
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: (s, scope) => store.hasFreshDispatching(s, scope),
    },
    log: { warn: () => {}, info: () => {} },
  };

  const makeWatchdogInstance = (
    customStore: DelegationStore = store,
    customSteps: DispatchStepsDeps = stepsDeps,
  ) =>
    createWatchdog({
      store: customStore,
      bbCli: cli,
      threads: threads as never,
      loadPolicy: async () => policyLoad,
      dispatch: (row, o) => dispatchToRoute(row, o ?? {}, customSteps),
      finalize: async () => ({ status: "running" as const, setupErrors: [] }),
      retrySetup: async () => [],
      providerRetry: {
        pending: async () => [],
        cancel: async () => {},
      },
      enqueue: createDelegateQueue(),
      now,
      t: T_RU,
      log: { warn: () => {}, info: () => {}, error: () => {} },
    });

  const wd = makeWatchdogInstance();

  return {
    db,
    store,
    wd,
    delegateDeps,
    stepsDeps,
    spawnCalls,
    threadDtos,
    makeWatchdogInstance,
    setNow: (v: number) => {
      nowVal = v;
    },
    advanceMs: (ms: number) => {
      nowVal += ms;
    },
  };
}

test("PLUG-594 #1: quota reissue preserves --instructions verbatim and once", async () => {
  const h = makeHarness({ gitInstructions: "Работа с git:\n- коммить локально" });
  const text = "Уточнение к задаче: правь только delegate.ts и не добавляй миграции.";

  const first = await runDelegate(
    {
      taskKey: "PLUG-594",
      level: "medium",
      instructions: text,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  assert.equal(first.status, "running");
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(countOccurrences(h.spawnCalls[0]!.prompt, text), 1);
  assert.equal(
    attachDispatchInstructions(h.store.get(first.delegationId)!.attach),
    text,
  );

  // Trigger quota failure → real watchdog reissues onto r2 via real dispatchToRoute.
  await h.wd.onThreadFailed(
    { id: first.threadId!, status: "error" },
    "provider/error: rate-limit quota exceeded",
  );

  assert.equal(h.store.get(first.delegationId)!.status, "reissued");
  assert.equal(h.spawnCalls.length, 2);
  const reissuedPrompt = h.spawnCalls[1]!.prompt;
  assert.equal(countOccurrences(reissuedPrompt, text), 1);
  assert.equal(countOccurrences(reissuedPrompt, "Работа с git:"), 1);
});

test("PLUG-594 #2: stalled and failed reissues preserve --instructions", async () => {
  // 2a: stalled
  {
    const h = makeHarness();
    const text = "Stalled-instructions: обязательно проверь таймаут и квоту.";
    const first = await runDelegate(
      {
        taskKey: "PLUG-594",
        level: "medium",
        instructions: text,
        caller: COORDINATOR,
      },
      h.delegateDeps,
    );
    await h.wd.onThreadActive({ id: first.threadId!, status: "active" });
    h.advanceMs(60_000); // > firstResponseSeconds (30s)
    await h.wd.checkTimers();

    assert.equal(h.store.get(first.delegationId)!.status, "reissued");
    assert.equal(h.spawnCalls.length, 2);
    assert.equal(countOccurrences(h.spawnCalls[1]!.prompt, text), 1);
  }

  // 2b: failed
  {
    const h = makeHarness();
    const text = "Failed-instructions: используй только attach.dispatch_instructions.";
    const first = await runDelegate(
      {
        taskKey: "PLUG-595",
        level: "medium",
        instructions: text,
        caller: COORDINATOR,
      },
      h.delegateDeps,
    );
    await h.wd.onThreadFailed(
      { id: first.threadId!, status: "error" },
      "Provider error: internal server crash",
    );

    assert.equal(h.store.get(first.delegationId)!.status, "reissued");
    assert.equal(h.spawnCalls.length, 2);
    assert.equal(countOccurrences(h.spawnCalls[1]!.prompt, text), 1);
  }
});

test("PLUG-594 #3: two consecutive reissues do not duplicate instructions or git section and keep attach byte-for-byte identical", async () => {
  const gitMemo = "Работа с git:\n- коммить в своей ветке без push";
  const text = "Цепочка перевыпусков:\n1. Сохранить ключ.\n2. Не дублировать.";
  const h = makeHarness({ gitInstructions: gitMemo });

  const first = await runDelegate(
    {
      taskKey: "PLUG-594",
      level: "medium",
      instructions: text,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  const row1 = h.store.get(first.delegationId)!;
  const rawStored1 = JSON.parse(row1.attach!).dispatch_instructions;
  assert.equal(rawStored1, text);

  // Reissue 1: r1 → r2 (quota)
  await h.wd.onThreadFailed(
    { id: first.threadId!, status: "error" },
    "rate-limit: 429 quota",
  );
  const row2 = h.store.delegationsByTask("PLUG-594").find((r) => r.reissue_of === row1.id)!;
  assert.equal(row2.route, "r2");
  assert.equal(row2.status, "running");

  // Reissue 2: r2 → r3 (stalled)
  await h.wd.onThreadActive({ id: row2.thread_id!, status: "active" });
  h.advanceMs(60_000);
  await h.wd.checkTimers();

  const row3 = h.store.delegationsByTask("PLUG-594").find((r) => r.reissue_of === row2.id)!;
  assert.equal(row3.route, "r3");
  assert.equal(row3.status, "running");
  assert.equal(h.spawnCalls.length, 3);

  const thirdPrompt = h.spawnCalls[2]!.prompt;
  assert.equal(countOccurrences(thirdPrompt, text), 1);
  assert.equal(countOccurrences(thirdPrompt, "Работа с git:"), 1);
  assert.equal(countOccurrences(thirdPrompt, gitMemo), 1);

  const rawStored3 = JSON.parse(row3.attach!).dispatch_instructions;
  assert.equal(rawStored3, text);
  assert.equal(rawStored3, rawStored1);
});

test("PLUG-594 #4: restart recovery of dispatching reissue_of row preserves instructions", async () => {
  const dir = makeTempDir("plug-594-restart-");
  const dbPath = join(dir, "orchestrator.db");
  const text = "Переживает рестарт плагина: сверка досылает уточнения.";
  let clock = T0;

  // Instance 1: delegate and crash after store.reissue (before dispatchToRoute).
  const h1 = makeHarness({ dbPath, now: () => clock });
  const first = await runDelegate(
    {
      taskKey: "PLUG-594",
      level: "medium",
      instructions: text,
      caller: COORDINATOR,
    },
    h1.delegateDeps,
  );
  h1.store.setStatus(first.delegationId, "quota");
  const lostReissue = h1.store.reissue(first.delegationId, {
    route: "r2",
    preset: "p2",
    provider: "prov-2",
  })!;
  assert.equal(lostReissue.status, "dispatching");
  assert.equal(lostReissue.thread_id, null);
  assert.equal(lostReissue.reissue_of, first.delegationId);
  h1.db.close();

  // Instance 2: brand-new DB connection, store, and watchdog after restart.
  clock = lostReissue.created_at + 10 * 60_000; // past postDispatchGraceMinutes
  const h2 = makeHarness({ dbPath, migrate: false, now: () => clock });
  try {
    await h2.wd.reconcile();

    const recovered = h2.store.get(lostReissue.id)!;
    assert.equal(recovered.status, "running");
    assert.ok(recovered.thread_id);
    assert.equal(h2.spawnCalls.length, 1);
    assert.equal(countOccurrences(h2.spawnCalls[0]!.prompt, text), 1);
  } finally {
    h2.db.close();
  }
});

test("PLUG-594 #5: busy-route queue retry and busy-wait advance both carry instructions", async () => {
  const h = makeHarness();

  // 5a: occupy r-busy, queue PLUG-Q1 with instructions, free slot → spawns on r-busy with instructions.
  const blocker1 = await runDelegate(
    {
      taskKey: "PLUG-BLK1",
      level: "queued",
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  assert.equal(blocker1.status, "running");
  assert.equal(blocker1.route, "r-busy");

  const textFree = "Queue-slot-freed: запустится на r-busy после освобождения слота.";
  const q1 = await runDelegate(
    {
      taskKey: "PLUG-Q1",
      level: "queued",
      instructions: textFree,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  assert.equal(q1.status, "queued");
  assert.equal(h.spawnCalls.length, 1);

  h.store.setStatus(blocker1.delegationId, "done");
  await h.wd.reconcile();

  const q1After = h.store.get(q1.delegationId)!;
  assert.equal(q1After.status, "running");
  assert.equal(q1After.route, "r-busy");
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(countOccurrences(h.spawnCalls[1]!.prompt, textFree), 1);

  // 5b: keep r-busy occupied (by q1After), queue PLUG-Q2, expire wait → advances to r-next with instructions.
  const textAdvance = "Queue-advance: перейдёт на r-next по истечении ожидания.";
  const q2 = await runDelegate(
    {
      taskKey: "PLUG-Q2",
      level: "queued",
      instructions: textAdvance,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  assert.equal(q2.status, "queued");

  h.advanceMs(65_000); // > routeBusyWaitSeconds (60s)
  await h.wd.reconcile();

  const q2After = h.store.get(q2.delegationId)!;
  assert.equal(q2After.status, "running");
  assert.equal(q2After.route, "r-next");
  assert.equal(h.spawnCalls.length, 3);
  assert.equal(countOccurrences(h.spawnCalls[2]!.prompt, textAdvance), 1);

  // 5c: advancing off a busy route drops DispatchOpts.routeWarning while keeping dispatch_instructions.
  const q3Row = h.store.insert({
    taskKey: "PLUG-Q3",
    projectId: "proj_bb",
    coordinatorThreadId: COORDINATOR.threadId,
    level: "queued",
    route: "r-busy",
    preset: "p-busy",
    provider: "prov-busy",
    attach: withDispatchInstructions(null, "Advance-drops-warning-keeps-instructions"),
  });
  h.store.setQueuedAt(q3Row.id, T0);
  h.advanceMs(65_000);
  const q3Res = await dispatchToRoute(
    h.store.get(q3Row.id)!,
    { routeWarning: "warning: reviewer-same-model: old-route-only" },
    h.stepsDeps,
  );
  assert.equal(q3Res.status, "running");
  const q3Prompt = h.spawnCalls.at(-1)!.prompt;
  assert.equal(countOccurrences(q3Prompt, "Advance-drops-warning-keeps-instructions"), 1);
  assert.equal(q3Prompt.includes("reviewer-same-model"), false);
});

test("PLUG-594 #6: instructions longer than 1500 chars reach reissue intact alongside gitInstructions", async () => {
  const gitMemo = "Работа с git:\n- коммить в своей ветке";
  const longText = `START-MARKER-594\n${"a".repeat(2200)}\nEND-MARKER-594`;
  assert.ok(longText.length > 1500);

  const h = makeHarness({ gitInstructions: gitMemo });
  const first = await runDelegate(
    {
      taskKey: "PLUG-594",
      level: "medium",
      instructions: longText,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );

  assert.equal(countOccurrences(h.spawnCalls[0]!.prompt, longText), 1);

  await h.wd.onThreadFailed(
    { id: first.threadId!, status: "error" },
    "provider/error: quota exceeded",
  );

  assert.equal(h.spawnCalls.length, 2);
  const reissuedPrompt = h.spawnCalls[1]!.prompt;
  assert.equal(countOccurrences(reissuedPrompt, longText), 1);
  assert.ok(reissuedPrompt.includes("START-MARKER-594"));
  assert.ok(reissuedPrompt.includes("END-MARKER-594"));
  assert.equal(countOccurrences(reissuedPrompt, gitMemo), 1);
});

test("PLUG-594 #7: design_check_packet survives reissue; reviewer-same-model warning appears only on first launch before instructions", async () => {
  const h = makeHarness();

  // Seed task in design_check node with design_check_packet and last_executor matching arch-1.
  const packet = "DESIGN-CHECK-PACKET: проверь границы компонентов и отсутствие миграций.";
  const userInstr = "Дополнительное указание координатора для design_check.";
  h.store.insertTask({
    taskKey: "PLUG-594",
    projectId: "proj_bb",
    coordinatorThreadId: COORDINATOR.threadId,
    route: "feature",
    level: "medium",
    payload: JSON.stringify({
      design_check_packet: packet,
      last_executor_route: "r1",
      last_executor_provider: "prov-1",
      last_executor_model: "m1",
    }),
  });
  h.store.updateTask("PLUG-594", { node: "design_check", status: "running" });

  // Force explicit route arch-1 (same provider/model as executor) so pickVerifiedRoute
  // emits `warning: reviewer-same-model`, while reissue walks to arch-2.
  const first = await runDelegate(
    {
      taskKey: "PLUG-594",
      level: "design",
      route: "arch-1",
      instructions: userInstr,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  assert.equal(first.status, "running");
  assert.equal(h.spawnCalls.length, 1);

  const firstPrompt = h.spawnCalls[0]!.prompt;
  const warnIdx = firstPrompt.indexOf("reviewer-same-model");
  const instrIdx = firstPrompt.indexOf(userInstr);
  const packetIdx = firstPrompt.indexOf(packet);
  assert.ok(warnIdx !== -1, "first prompt must include reviewer-same-model warning");
  assert.ok(instrIdx !== -1, "first prompt must include user instructions");
  assert.ok(packetIdx !== -1, "first prompt must include design_check_packet");
  assert.ok(
    warnIdx < instrIdx && instrIdx < packetIdx,
    "order in first prompt must be routeWarning → --instructions → design_check_packet",
  );

  // Stored dispatch_instructions must contain userInstr + packet, NOT reviewer-same-model.
  const storedText = attachDispatchInstructions(
    h.store.get(first.delegationId)!.attach,
  );
  assert.equal(storedText, `${userInstr}\n\n${packet}`);
  assert.ok(!storedText!.includes("reviewer-same-model"));

  // Reissue to arch-2 via quota.
  await h.wd.onThreadFailed(
    { id: first.threadId!, status: "error" },
    "provider/error: rate-limit quota",
  );
  assert.equal(h.spawnCalls.length, 2);
  const reissuedPrompt = h.spawnCalls[1]!.prompt;
  assert.equal(countOccurrences(reissuedPrompt, userInstr), 1);
  assert.equal(countOccurrences(reissuedPrompt, packet), 1);
  assert.equal(
    reissuedPrompt.includes("reviewer-same-model"),
    false,
    "reissue prompt must NOT carry the old route's reviewer-same-model warning",
  );
});

test("PLUG-594 #8: no instructions creates no key; legacy row reissues cleanly; new round does not inherit previous instructions", async () => {
  const h = makeHarness();

  // 8a: delegate without instructions (and whitespace-only) creates no key.
  const emptyRes = await runDelegate(
    {
      taskKey: "PLUG-594A",
      level: "medium",
      instructions: "   \n  ",
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  const emptyAttach = JSON.parse(h.store.get(emptyRes.delegationId)!.attach!);
  assert.equal("dispatch_instructions" in emptyAttach, false);

  // 8b: legacy row without dispatch_instructions key reissues without error.
  const legacyRow = h.store.insert({
    taskKey: "PLUG-LEGACY",
    projectId: "proj_bb",
    coordinatorThreadId: COORDINATOR.threadId,
    level: "medium",
    route: "r1",
    preset: "p1",
    provider: "prov-1",
    attach: JSON.stringify({ paths: [] }),
  });
  h.store.setThreadInfo(legacyRow.id, "thr_legacy_1");
  h.store.setStatus(legacyRow.id, "running");
  h.threadDtos.set("thr_legacy_1", { id: "thr_legacy_1", status: "active" });

  await h.wd.onThreadFailed(
    { id: "thr_legacy_1", status: "error" },
    "rate-limit: quota exceeded",
  );
  const legacyReissue = h.store
    .delegationsByTask("PLUG-LEGACY")
    .find((r) => r.reissue_of === legacyRow.id)!;
  assert.equal(legacyReissue.status, "running");
  assert.equal(
    "dispatch_instructions" in JSON.parse(legacyReissue.attach ?? "{}"),
    false,
  );

  // 8c: new round (fresh manual delegate) does NOT inherit previous round's instructions.
  const secretRound1 = "ROUND-1-ONLY-INSTRUCTION-SECRET";
  const round1 = await runDelegate(
    {
      taskKey: "PLUG-ROUNDS",
      level: "medium",
      instructions: secretRound1,
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  h.store.setStatus(round1.delegationId, "done");

  const round2 = await runDelegate(
    {
      taskKey: "PLUG-ROUNDS",
      level: "medium",
      caller: COORDINATOR,
    },
    h.delegateDeps,
  );
  const round2Row = h.store.get(round2.delegationId)!;
  assert.equal(round2Row.round, 2);
  assert.equal(
    "dispatch_instructions" in JSON.parse(round2Row.attach ?? "{}"),
    false,
  );
  const round2Prompt = h.spawnCalls.at(-1)!.prompt;
  assert.equal(round2Prompt.includes(secretRound1), false);
});

test("PLUG-594 #9: status and show (including --json) do not expose dispatch_instructions", async () => {
  const secret = "SECRET-DISPATCH-INSTRUCTIONS-TEXT-PLUG-594";
  const dataDir = makeTempDir("plug-594-cli-");
  const simplePolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    limits: { maxActive: 5 },
    levels: { simple: { chain: ["simple"] } },
    routes: { simple: { preset: "simple", provider: "acp-opencode" } },
  });

  const cli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset list"))
        return ok(JSON.stringify({ presets: [{ name: "simple", id: "p1" }] }));
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "acp-opencode",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      if (key.startsWith("tasks show"))
        return ok(
          JSON.stringify({
            task: {
              id: "task-594",
              key: args[2] ?? "PLUG-594",
              title: "do it",
              status: "in_progress",
            },
            project: { name: "p", linkedBbProjectId: "proj_bb" },
            subtasks: [],
            attachments: [],
            comments: [],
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
      if (key.startsWith("provider-retry status"))
        return ok(JSON.stringify({ retries: [] }));
      return ok();
    },
  };

  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: { policy: simplePolicy, language: "ru" },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
  });
  await createPlugin(host.bb, { bbCli: cli });

  const caller = { threadId: "thr_coord" };
  const store = new DelegationStore(host.bb.storage.database());
  const row = store.insert({
    taskKey: "PLUG-594",
    projectId: "proj_bb",
    coordinatorThreadId: caller.threadId,
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
    attach: withDispatchInstructions(null, secret),
  });
  assert.equal(attachDispatchInstructions(row.attach), secret);

  const toolOut = await host.harness.callAgentTool("orchestrator_status", {}, caller);
  assert.equal(String(toolOut).includes(secret), false);
  assert.equal(String(toolOut).includes("dispatch_instructions"), false);

  for (const argv of [
    ["status"],
    ["status", "--json"],
    ["status", "PLUG-594"],
    ["status", "PLUG-594", "--json"],
    ["show", String(row.id)],
    ["show", String(row.id), "--json"],
  ]) {
    const res = await host.harness.runCli(argv, caller);
    assert.equal(res.exitCode, 0, `command ${argv.join(" ")} failed: ${res.stderr}`);
    assert.equal(
      res.stdout.includes(secret),
      false,
      `${argv.join(" ")} must not output instructions text`,
    );
    assert.equal(
      res.stdout.includes("dispatch_instructions"),
      false,
      `${argv.join(" ")} must not expose dispatch_instructions key`,
    );
  }
});

test("PLUG-594 unit: withDispatchInstructions and attachDispatchInstructions preserve other attach keys", () => {
  const base = JSON.stringify({ paths: ["a.ts"], from: "abc1234" });
  const withInstr = withDispatchInstructions(base, "keep me");
  assert.equal(attachDispatchInstructions(withInstr), "keep me");
  const parsed = JSON.parse(withInstr!);
  assert.deepEqual(parsed.paths, ["a.ts"]);
  assert.equal(parsed.from, "abc1234");
  assert.equal(parsed.dispatch_instructions, "keep me");

  const cleared = withDispatchInstructions(withInstr, "   ");
  assert.equal(attachDispatchInstructions(cleared), undefined);
  assert.equal("dispatch_instructions" in JSON.parse(cleared!), false);
});

test("PLUG-631 §53.5 п.2 (N26): a no-code executor gets the final-report rule at dispatch and at reissue", async () => {
  const h = makeHarness({ gitInstructions: "Работа с git:\n- коммить локально" });
  const first = await runDelegate(
    { taskKey: "DEMO-1", level: "medium", noCode: true, caller: COORDINATOR },
    h.delegateDeps,
  );
  await h.wd.onThreadFailed(
    { id: first.threadId!, status: "error" },
    "provider/error: rate-limit quota exceeded",
  );
  assert.equal(h.spawnCalls.length, 2);
  for (const call of h.spawnCalls) {
    assert.equal(countOccurrences(call.prompt, T_RU("instr.noCodeFinal")), 1);
    assert.equal(countOccurrences(call.prompt, "Работа с git:"), 0);
  }
});

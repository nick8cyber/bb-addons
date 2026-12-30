import assert from "node:assert/strict";
import test from "node:test";
import { createRpcThreadProtectionProvider } from "../src/protection.js";
import {
  SCRIPT_THREAD_DISABLED,
  SCRIPT_THREAD_FROM_FILE,
  SCRIPT_THREAD_INLINE_A,
  SCRIPT_THREAD_INLINE_B,
  SCRIPT_THREAD_LOCAL_FILE,
  SCRIPT_THREAD_DUTY,
} from "./fixtures/leak-samples.js";

type RpcArgs = { pluginId: string; method: string; input?: unknown; outputSchema: { parse(value: unknown): unknown } };

/**
 * Mimics `@get-bb/plugin-sdk` `plugins.callRpc`: the SDK always runs
 * `args.outputSchema.parse(response)`, so a call without `outputSchema`
 * throws `TypeError: Cannot read properties of undefined (reading 'parse')`.
 */
function sdkLikeCallRpc(handler: (args: RpcArgs) => unknown, calls: RpcArgs[] = []) {
  return async (args: RpcArgs) => {
    calls.push(args);
    const raw = await handler(args);
    return (args.outputSchema as { parse(value: unknown): unknown }).parse(raw);
  };
}

function automationRecord(overrides: Record<string, unknown>) {
  return {
    id: "auto",
    projectId: "proj-1",
    name: "automation",
    enabled: true,
    trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
    origin: "human",
    createdByThreadId: null,
    nextRunAt: null,
    lastRunAt: null,
    runCount: 0,
    lastRunStatus: null,
    lastRunThreadId: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

test("protection: automations_overview is called once with input null and an outputSchema", async () => {
  const calls: RpcArgs[] = [];
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: sdkLikeCallRpc((args) => {
        if (args.method === "automations_overview") {
          return {
            automations: [
              {
                automation: automationRecord({
                  id: "auto-1",
                  execution: { mode: "agent", prompt: "p", providerId: "x", model: "m", targetThreadId: "thr-target-1" },
                }),
                project: { id: "proj-1", name: "Project" },
              },
              {
                automation: automationRecord({
                  id: "auto-2",
                  enabled: false,
                  execution: { mode: "agent", prompt: "p", providerId: "x", model: "m", targetThreadId: "thr-target-2" },
                }),
                project: { id: "proj-1", name: "Project" },
              },
              {
                // Broken stored automation: no execution, must not break the pass.
                automation: { id: "auto-3", projectId: "proj-1", name: "broken", problem: "invalid-stored-data" },
                project: { id: "proj-1", name: "Project" },
              },
            ],
          };
        }
        if (args.method === "housekeepingProtection") {
          return {
            undeliveredRescueThreadIds: ["thr-rescue-1"],
            janitorConfigured: true,
            janitorEnabled: true,
            janitorExcludedProjectIds: [],
          };
        }
        throw new Error(`unexpected method ${args.method}`);
      }, calls),
    },
  });

  const snapshot = await provider(["thr-1", "thr-2", "thr-3"]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.ok(snapshot.automationTargets.has("thr-target-1"));
  assert.ok(snapshot.automationTargets.has("thr-target-2"));
  assert.ok(snapshot.dutyThreads.has("thr-target-1"));
  assert.ok(!snapshot.dutyThreads.has("thr-target-2")); // disabled recurring is not duty
  assert.ok(snapshot.orchestratorRescues.has("thr-rescue-1"));

  const autoCalls = calls.filter((c) => c.pluginId === "automations");
  assert.equal(autoCalls.length, 1);
  assert.equal(autoCalls[0].method, "automations_overview");
  assert.equal(autoCalls[0].input, null);
  assert.ok(calls.every((c) => c.outputSchema && typeof c.outputSchema.parse === "function"));
  // automations_list rejects input {} with HTTP 400; it must not be used for the cross-project listing.
  assert.equal(calls.filter((c) => c.method === "automations_list").length, 0);
});

test("protection: active script automations protect thread ids from script text and stored script file", async () => {
  const readPaths: string[] = [];
  const provider = createRpcThreadProtectionProvider({
    checkOrchestratorRescue: false,
    readScriptFile: async (path) => {
      readPaths.push(path);
      if (path === "/scripts/auto-file/run.sh") return `bb thread tell ${SCRIPT_THREAD_FROM_FILE} 'ping'\n`;
      return null; // unreadable
    },
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        automations: [
          {
            automation: automationRecord({
              id: "auto-inline",
              execution: {
                mode: "script",
                script: `bb thread tell ${SCRIPT_THREAD_INLINE_A} hi; bb thread tell ${SCRIPT_THREAD_INLINE_B} hi; echo thr_x`,
                timeoutMs: 1000,
                workingDirectory: { type: "automation-storage" },
              },
            }),
            project: { id: "proj-1", name: "Project" },
          },
          {
            automation: automationRecord({
              id: "auto-file",
              trigger: { triggerType: "once", runAt: 1 },
              execution: {
                mode: "script",
                scriptFile: "run.sh",
                storedScriptPath: "/scripts/auto-file/run.sh",
                timeoutMs: 1000,
                workingDirectory: { type: "automation-storage" },
              },
            }),
            project: { id: "proj-1", name: "Project" },
          },
          {
            automation: automationRecord({
              id: "auto-inline-extra-file",
              execution: {
                mode: "script",
                script: "echo no ids here",
                scriptFile: "run.sh",
                storedScriptPath: "/scripts/missing/run.sh",
                timeoutMs: 1000,
                workingDirectory: { type: "automation-storage" },
              },
            }),
            project: { id: "proj-1", name: "Project" },
          },
          {
            automation: automationRecord({
              id: "auto-disabled-script",
              enabled: false,
              execution: {
                mode: "script",
                script: `bb thread tell ${SCRIPT_THREAD_DISABLED} hi`,
                storedScriptPath: "/scripts/disabled/run.sh",
                timeoutMs: 1000,
                workingDirectory: { type: "automation-storage" },
              },
            }),
            project: { id: "proj-1", name: "Project" },
          },
        ],
      })),
    },
  });

  const snapshot = await provider(["thr-1"]);
  // Inline body was read, so the extra unreadable file is only a warning (§8).
  assert.deepEqual(snapshot.unavailable, []);
  assert.deepEqual(snapshot.warnings, [
    "Automation auto-inline-extra-file: script file is unreadable (/scripts/missing/run.sh)",
  ]);
  assert.deepEqual(snapshot.checked, { automations: true, orchestrator: false });
  assert.ok(snapshot.automationTargets.has(SCRIPT_THREAD_INLINE_A));
  assert.ok(snapshot.automationTargets.has(SCRIPT_THREAD_INLINE_B));
  assert.ok(snapshot.dutyThreads.has(SCRIPT_THREAD_INLINE_A)); // recurring schedule -> duty
  assert.ok(snapshot.automationTargets.has(SCRIPT_THREAD_FROM_FILE));
  assert.ok(!snapshot.dutyThreads.has(SCRIPT_THREAD_FROM_FILE)); // one-shot trigger -> not duty
  assert.ok(!snapshot.automationTargets.has("thr_x")); // shorter than thr_[a-z0-9]{6,}
  assert.ok(!snapshot.automationTargets.has(SCRIPT_THREAD_DISABLED)); // inactive automation
  assert.deepEqual(readPaths, ["/scripts/auto-file/run.sh", "/scripts/missing/run.sh"]);
});

test("protection: default script reader extracts ids from a readable local file", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "hk-script-"));
  const file = join(dir, "run.sh");
  await writeFile(file, `#!/bin/sh\nbb thread tell ${SCRIPT_THREAD_LOCAL_FILE} ok\n`);

  const provider = createRpcThreadProtectionProvider({
    checkOrchestratorRescue: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        automations: [
          {
            automation: automationRecord({
              execution: { mode: "script", storedScriptPath: file, timeoutMs: 1000, workingDirectory: { type: "project" } },
            }),
            project: { id: "proj-1", name: "Project" },
          },
        ],
      })),
    },
  });

  const snapshot = await provider([]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.ok(snapshot.automationTargets.has(SCRIPT_THREAD_LOCAL_FILE));
});

test("protection: invalid automations or orchestrator responses fail closed", async () => {
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: sdkLikeCallRpc((args) => {
        if (args.pluginId === "automations") return [{ id: "legacy-array-shape" }];
        return { undeliveredRescueThreadIds: "not-an-array" };
      }),
    },
  });

  const snapshot = await provider(["thr-1"]);
  assert.equal(snapshot.unavailable.length, 2);
  assert.ok(snapshot.unavailable[0].includes("Automation target data is unavailable"));
  assert.ok(snapshot.unavailable[1].includes("Orchestrator rescue data is unavailable"));
});

test("protection: orchestrator chunking splits threadIds <= 500 per call", async () => {
  const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];

  // 1200 unique IDs
  const threadIds: string[] = [];
  for (let i = 0; i < 1200; i++) {
    threadIds.push(`thr-id-${i}`);
  }

  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: sdkLikeCallRpc((args) => {
        rpcCalls.push(args as never);
        if (args.method === "housekeepingProtection") {
          const input = args.input as { threadIds: string[] };
          assert.ok(input.threadIds.length <= 500, `Chunk size ${input.threadIds.length} exceeds 500!`);
          return {
            undeliveredRescueThreadIds: [],
            janitorConfigured: false,
            janitorEnabled: false,
            janitorExcludedProjectIds: [],
          };
        }
        return { automations: [] };
      }),
    },
  });

  const snapshot = await provider(threadIds);
  assert.equal(snapshot.unavailable.length, 0);

  const orchCalls = rpcCalls.filter((c) => c.method === "housekeepingProtection");
  // 1200 IDs chunked in 500 should be 3 calls (500 + 500 + 200)
  assert.equal(orchCalls.length, 3);
  assert.equal((orchCalls[0].input as { threadIds: string[] }).threadIds.length, 500);
  assert.equal((orchCalls[1].input as { threadIds: string[] }).threadIds.length, 500);
  assert.equal((orchCalls[2].input as { threadIds: string[] }).threadIds.length, 200);
});

test("protection: disabled checks do not query RPC or fail closed", async () => {
  const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];

  const provider = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    checkOrchestratorRescue: false,
    pluginsApi: {
      callRpc: async (args) => {
        rpcCalls.push(args as never);
        return {};
      },
    },
  });

  const snapshot = await provider(["thr-1", "thr-2"]);
  assert.equal(snapshot.unavailable.length, 0);
  assert.equal(rpcCalls.length, 0); // No RPC calls made when both checks disabled
});

test("protection: dynamic config getters and call-time options disable queries and avoid fail-closed on missing plugins", async () => {
  let automationsEnabled = false;
  let orchestratorEnabled = false;

  const provider = createRpcThreadProtectionProvider({
    checkAutomationTargets: () => automationsEnabled,
    checkOrchestratorRescue: () => orchestratorEnabled,
    pluginsApi: {
      callRpc: async (args) => {
        throw new Error(`Plugin ${args.pluginId} not found`);
      },
    },
  });

  // 1. Both disabled: no error, empty snapshot
  const s1 = await provider(["thr-1"]);
  assert.equal(s1.unavailable.length, 0);

  // 2. Automations enabled via dynamic getter: fails closed when plugin call fails
  automationsEnabled = true;
  const s2 = await provider(["thr-1"]);
  assert.equal(s2.unavailable.length, 1);
  assert.ok(s2.unavailable[0].includes("Automation target data is unavailable"));

  // 3. Call-time options override getter: disabling automations check avoids error
  const s3 = await provider(["thr-1"], { checkAutomationTargets: false, checkOrchestratorRescue: false });
  assert.equal(s3.unavailable.length, 0);
});

function scriptOnlyProvider(
  automations: Array<Record<string, unknown>>,
  readScriptFile: (path: string) => Promise<string | null>,
) {
  return createRpcThreadProtectionProvider({
    checkOrchestratorRescue: false,
    readScriptFile,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        automations: automations.map((automation) => ({
          automation: automationRecord(automation),
          project: { id: "proj-1", name: "Project" },
        })),
      })),
    },
  });
}

test("§8 fail-closed: active script automation without inline body and with an unreadable file blocks the pass", async () => {
  const provider = scriptOnlyProvider(
    [
      {
        id: "auto-unreadable",
        execution: { mode: "script", scriptFile: "run.sh", storedScriptPath: "/scripts/missing/run.sh", timeoutMs: 1000 },
      },
    ],
    async () => null,
  );
  const snapshot = await provider([]);
  assert.deepEqual(snapshot.unavailable, ["Automation auto-unreadable: script body is unreadable"]);
  assert.equal(snapshot.checked.automations, true);
});

test("§8 fail-closed: active script automation with neither inline body nor any path blocks the pass", async () => {
  const reads: string[] = [];
  const provider = scriptOnlyProvider(
    [{ id: "auto-no-body", execution: { mode: "script", timeoutMs: 1000 } }],
    async (path) => {
      reads.push(path);
      return null;
    },
  );
  const snapshot = await provider(["thr-1"]);
  assert.deepEqual(reads, []);
  assert.deepEqual(snapshot.unavailable, ["Automation auto-no-body: script body is unreadable"]);
});

test("§8: one readable file without inline body is enough; other unreadable files are warnings", async () => {
  const provider = scriptOnlyProvider(
    [
      {
        id: "auto-two-files",
        execution: {
          mode: "script",
          scriptFile: "run.sh",
          storedScriptPath: "/scripts/ok/run.sh",
          scriptPath: "/scripts/legacy/run.sh",
          timeoutMs: 1000,
        },
      },
    ],
    async (path) => (path === "/scripts/ok/run.sh" ? `bb thread tell ${SCRIPT_THREAD_FROM_FILE} hi` : null),
  );
  const snapshot = await provider([]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.ok(snapshot.automationTargets.has(SCRIPT_THREAD_FROM_FILE));
  assert.deepEqual(snapshot.warnings, ["Automation auto-two-files: script file is unreadable (/scripts/legacy/run.sh)"]);
});

test("§8: a disabled script automation with an unreadable body does not fail closed", async () => {
  const provider = scriptOnlyProvider(
    [
      {
        id: "auto-off",
        enabled: false,
        execution: { mode: "script", scriptFile: "run.sh", storedScriptPath: "/scripts/missing/run.sh", timeoutMs: 1000 },
      },
    ],
    async () => null,
  );
  const snapshot = await provider([]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.deepEqual(snapshot.warnings, []);
});

test("§8 / §11.17: empty id list still calls housekeepingProtection once with threadIds: [] and automations_overview once", async () => {
  const calls: RpcArgs[] = [];
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: sdkLikeCallRpc(
        (args) =>
          args.method === "housekeepingProtection"
            ? { undeliveredRescueThreadIds: [SCRIPT_THREAD_DUTY] }
            : { automations: [] },
        calls,
      ),
    },
  });
  const snapshot = await provider([]);
  const orch = calls.filter((c) => c.method === "housekeepingProtection");
  const auto = calls.filter((c) => c.method === "automations_overview");
  assert.equal(orch.length, 1);
  assert.deepEqual(orch[0].input, { threadIds: [] });
  assert.equal(auto.length, 1);
  assert.equal(auto[0].input, null);
  assert.deepEqual(snapshot.checked, { automations: true, orchestrator: true });
  assert.deepEqual(snapshot.unavailable, []);
  // Ids outside the (empty) request are protected as usual.
  assert.ok(snapshot.orchestratorRescues.has(SCRIPT_THREAD_DUTY));
});

test("§9: failed polls are still marked checked and recorded in unavailable", async () => {
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: async (args) => {
        throw new Error(`Plugin ${args.pluginId} not found`);
      },
    },
  });
  const snapshot = await provider([]);
  assert.deepEqual(snapshot.checked, { automations: true, orchestrator: true });
  assert.equal(snapshot.unavailable.length, 2);
  assert.ok(snapshot.unavailable.some((r) => r.startsWith("Automation target data is unavailable")));
  assert.ok(snapshot.unavailable.some((r) => r.startsWith("Orchestrator rescue data is unavailable")));
});

test("§9: no RPC API means not checked and unavailable (fail-closed)", async () => {
  const provider = createRpcThreadProtectionProvider({});
  const snapshot = await provider([]);
  assert.deepEqual(snapshot.checked, { automations: false, orchestrator: false });
  assert.deepEqual(snapshot.unavailable, ["Plugin RPC API is unavailable"]);
});

test("C4: current orchestrator response (with or without extra createdAt/created_at fields) leaves orchestratorRescueRecordedAt empty", async () => {
  const { evaluateThreadVeto } = await import("../src/veto.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const oldTs = now - 100 * 24 * 3600 * 1000;

  for (const response of [
    {
      undeliveredRescueThreadIds: ["t-veto"],
      janitorConfigured: true,
      janitorEnabled: true,
      janitorExcludedProjectIds: [],
    },
    {
      undeliveredRescueThreadIds: ["t-veto"],
      janitorConfigured: true,
      janitorEnabled: true,
      janitorExcludedProjectIds: [],
      createdAt: oldTs,
      created_at: oldTs,
      rescueCreatedAt: { "t-veto": oldTs },
    },
  ]) {
    const provider = createRpcThreadProtectionProvider({
      checkAutomationTargets: false,
      pluginsApi: {
        callRpc: sdkLikeCallRpc(() => response),
      },
    });
    const snapshot = await provider(["t-veto"]);
    assert.deepEqual(snapshot.unavailable, []);
    assert.equal(snapshot.orchestratorRescues.has("t-veto"), true);
    assert.equal(snapshot.orchestratorRescueRecordedAt?.size ?? 0, 0);

    const veto = evaluateThreadVeto(
      {
        threadId: "t-veto",
        hasOrchestratorRescue: snapshot.orchestratorRescues.has("t-veto"),
        orchestratorRescueRecordedAt: snapshot.orchestratorRescueRecordedAt?.get("t-veto") ?? null,
      },
      DEFAULT_CONFIG.protect,
      { action: "cold-store", nowMs: now },
    );
    assert.equal(veto.allowed, false);
  }
});

test("R1: undeliveredRescueRecordedAtMs populates snapshot.orchestratorRescueRecordedAt", async () => {
  const ts = Date.UTC(2026, 11, 10, 8, 30, 0);
  const provider = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        undeliveredRescueThreadIds: ["t-1"],
        undeliveredRescueRecordedAtMs: { "t-1": ts },
      })),
    },
  });

  const snapshot = await provider(["t-1"]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.equal(snapshot.orchestratorRescues.has("t-1"), true);
  assert.equal(snapshot.orchestratorRescueRecordedAt?.get("t-1"), ts);
});

test("R3: zero, negative, or missing own key in undeliveredRescueRecordedAtMs keeps thread held fail-closed", async () => {
  const { evaluateThreadVeto } = await import("../src/veto.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);

  const provider = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        undeliveredRescueThreadIds: ["t-zero", "t-neg", "t-missing"],
        undeliveredRescueRecordedAtMs: {
          "t-zero": 0,
          "t-neg": -1000,
        },
      })),
    },
  });

  const snapshot = await provider(["t-zero", "t-neg", "t-missing"]);
  assert.deepEqual(snapshot.unavailable, []);

  for (const id of ["t-zero", "t-neg", "t-missing"]) {
    assert.equal(snapshot.orchestratorRescues.has(id), true, id);
    assert.equal(snapshot.orchestratorRescueRecordedAt?.has(id), false, id);
    const veto = evaluateThreadVeto(
      {
        threadId: id,
        hasOrchestratorRescue: snapshot.orchestratorRescues.has(id),
        orchestratorRescueRecordedAt: snapshot.orchestratorRescueRecordedAt?.get(id) ?? null,
      },
      DEFAULT_CONFIG.protect,
      { action: "cold-store", nowMs: now },
    );
    assert.equal(veto.allowed, false, id);
  }
});

test("R4: future timestamp is preserved in snapshot and keeps thread held fail-closed", async () => {
  const { evaluateThreadVeto } = await import("../src/veto.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const now = Date.now();
  const futureTs = now + 24 * 3600 * 1000;

  const provider = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        undeliveredRescueThreadIds: ["t-1"],
        undeliveredRescueRecordedAtMs: { "t-1": futureTs },
      })),
    },
  });

  const snapshot = await provider(["t-1"]);
  assert.deepEqual(snapshot.unavailable, []);
  assert.equal(snapshot.orchestratorRescueRecordedAt?.get("t-1"), futureTs);

  const veto = evaluateThreadVeto(
    {
      threadId: "t-1",
      hasOrchestratorRescue: snapshot.orchestratorRescues.has("t-1"),
      orchestratorRescueRecordedAt: snapshot.orchestratorRescueRecordedAt?.get("t-1") ?? null,
    },
    DEFAULT_CONFIG.protect,
    { action: "cold-store", nowMs: now },
  );
  assert.equal(veto.allowed, false);
});

test("R5: ignores extra keys not in undeliveredRescueThreadIds and never reads inherited prototype properties", async () => {
  const { evaluateThreadVeto } = await import("../src/veto.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const oldTs = now - 30 * 24 * 3600 * 1000;
  const protoKey = "tProtoRescueTest";

  // R5a: extra key outside undeliveredRescueThreadIds
  const providerA = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        undeliveredRescueThreadIds: ["t-1"],
        undeliveredRescueRecordedAtMs: { "t-1": oldTs, "t-extra": oldTs },
      })),
    },
  });
  const snapA = await providerA(["t-1", "t-extra"]);
  assert.deepEqual(snapA.unavailable, []);
  assert.equal(snapA.orchestratorRescues.has("t-extra"), false);
  assert.equal(snapA.orchestratorRescueRecordedAt?.has("t-extra"), false);
  assert.equal(snapA.orchestratorRescueRecordedAt?.get("t-1"), oldTs);

  // R5b: Object.prototype names without own keys
  const providerB = createRpcThreadProtectionProvider({
    checkAutomationTargets: false,
    pluginsApi: {
      callRpc: sdkLikeCallRpc(() => ({
        undeliveredRescueThreadIds: ["toString", "constructor"],
        undeliveredRescueRecordedAtMs: {},
      })),
    },
  });
  const snapB = await providerB(["toString", "constructor"]);
  assert.deepEqual(snapB.unavailable, []);
  for (const id of ["toString", "constructor"]) {
    assert.equal(snapB.orchestratorRescues.has(id), true, id);
    assert.equal(snapB.orchestratorRescueRecordedAt?.has(id), false, id);
    const veto = evaluateThreadVeto(
      {
        threadId: id,
        hasOrchestratorRescue: snapB.orchestratorRescues.has(id),
        orchestratorRescueRecordedAt: snapB.orchestratorRescueRecordedAt?.get(id) ?? null,
      },
      DEFAULT_CONFIG.protect,
      { action: "cold-store", nowMs: now },
    );
    assert.equal(veto.allowed, false, id);
  }

  // R5c: non-enumerable numeric property on Object.prototype must not be read (catches M2)
  Object.defineProperty(Object.prototype, protoKey, {
    value: oldTs,
    configurable: true,
  });
  try {
    const providerC = createRpcThreadProtectionProvider({
      checkAutomationTargets: false,
      pluginsApi: {
        callRpc: sdkLikeCallRpc(() => ({
          undeliveredRescueThreadIds: [protoKey],
          undeliveredRescueRecordedAtMs: {},
        })),
      },
    });
    const snapC = await providerC([protoKey]);
    assert.deepEqual(snapC.unavailable, []);
    assert.equal(snapC.orchestratorRescues.has(protoKey), true);
    assert.equal(snapC.orchestratorRescueRecordedAt?.has(protoKey), false);
    const veto = evaluateThreadVeto(
      {
        threadId: protoKey,
        hasOrchestratorRescue: snapC.orchestratorRescues.has(protoKey),
        orchestratorRescueRecordedAt: snapC.orchestratorRescueRecordedAt?.get(protoKey) ?? null,
      },
      DEFAULT_CONFIG.protect,
      { action: "cold-store", nowMs: now },
    );
    assert.equal(veto.allowed, false);
  } finally {
    delete (Object.prototype as Record<string, unknown>)[protoKey];
  }
});

test("R6: invalid undeliveredRescueRecordedAtMs shapes fail schema validation and fail closed", async () => {
  const invalidValues: Array<{ label: string; value: unknown }> = [
    { label: "null", value: null },
    { label: "array", value: [] },
    { label: "string", value: "bad" },
    { label: "string-value", value: { "t-1": "123" } },
    { label: "NaN", value: { "t-1": Number.NaN } },
    { label: "Infinity", value: { "t-1": Number.POSITIVE_INFINITY } },
  ];

  for (const { label, value } of invalidValues) {
    const provider = createRpcThreadProtectionProvider({
      checkAutomationTargets: false,
      pluginsApi: {
        callRpc: sdkLikeCallRpc(() => ({
          undeliveredRescueThreadIds: ["t-1"],
          undeliveredRescueRecordedAtMs: value,
        })),
      },
    });
    const snapshot = await provider(["t-1"]);
    assert.equal(snapshot.checked.orchestrator, true, label);
    assert.ok(snapshot.unavailable.length > 0, label);
    assert.ok(
      snapshot.unavailable.some((r) => r.includes("Orchestrator rescue data is unavailable")),
      label,
    );
    assert.equal(snapshot.orchestratorRescueRecordedAt?.size ?? 0, 0, label);
  }
});

test("R7: cross-chunk merge takes Math.max, preserves future timestamp, and sticks unknown age fail-closed", async () => {
  const { evaluateThreadVeto } = await import("../src/veto.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const now = Date.now();
  const tsOlder = now - 30 * 24 * 3600 * 1000;
  const tsNewer = now - 10 * 24 * 3600 * 1000;
  const tsFuture = now + 24 * 3600 * 1000;

  // > 500 ids forces 2 chunks
  const ids = Array.from({ length: 501 }, (_, i) => `t-chunk-${i}`);

  async function runTwoChunks(
    first: { ids: string[]; map?: Record<string, number> },
    second: { ids: string[]; map?: Record<string, number> },
  ) {
    let callIdx = 0;
    const provider = createRpcThreadProtectionProvider({
      checkAutomationTargets: false,
      pluginsApi: {
        callRpc: sdkLikeCallRpc(() => {
          const resp = callIdx++ === 0 ? first : second;
          return {
            undeliveredRescueThreadIds: resp.ids,
            ...(resp.map !== undefined ? { undeliveredRescueRecordedAtMs: resp.map } : {}),
          };
        }),
      },
    });
    const snapshot = await provider(ids);
    assert.equal(callIdx, 2);
    assert.deepEqual(snapshot.unavailable, []);
    return snapshot;
  }

  // R7a: two positive timestamps, both orders -> Math.max
  const snapA1 = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": tsOlder } },
    { ids: ["t-1"], map: { "t-1": tsNewer } },
  );
  assert.equal(snapA1.orchestratorRescueRecordedAt?.get("t-1"), tsNewer);

  const snapA2 = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": tsNewer } },
    { ids: ["t-1"], map: { "t-1": tsOlder } },
  );
  assert.equal(snapA2.orchestratorRescueRecordedAt?.get("t-1"), tsNewer);

  // R7b: valid -> 0 and 0 -> valid -> absent & held
  const snapB1 = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": tsOlder } },
    { ids: ["t-1"], map: { "t-1": 0 } },
  );
  const snapB2 = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": 0 } },
    { ids: ["t-1"], map: { "t-1": tsOlder } },
  );

  // R7c: present -> missing key and missing key -> present -> absent & held
  const snapC1 = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": tsOlder } },
    { ids: ["t-1"], map: {} },
  );
  const snapC2 = await runTwoChunks(
    { ids: ["t-1"], map: {} },
    { ids: ["t-1"], map: { "t-1": tsOlder } },
  );

  for (const [label, snap] of [
    ["valid->0", snapB1],
    ["0->valid", snapB2],
    ["present->missing", snapC1],
    ["missing->present", snapC2],
  ] as const) {
    assert.equal(snap.orchestratorRescues.has("t-1"), true, label);
    assert.equal(snap.orchestratorRescueRecordedAt?.has("t-1"), false, label);
    const veto = evaluateThreadVeto(
      {
        threadId: "t-1",
        hasOrchestratorRescue: snap.orchestratorRescues.has("t-1"),
        orchestratorRescueRecordedAt: snap.orchestratorRescueRecordedAt?.get("t-1") ?? null,
      },
      DEFAULT_CONFIG.protect,
      { action: "cold-store", nowMs: now },
    );
    assert.equal(veto.allowed, false, label);
  }

  // R7d: past in first chunk, future in second -> future preserved & held
  const snapD = await runTwoChunks(
    { ids: ["t-1"], map: { "t-1": tsOlder } },
    { ids: ["t-1"], map: { "t-1": tsFuture } },
  );
  assert.equal(snapD.orchestratorRescueRecordedAt?.get("t-1"), tsFuture);
  const vetoD = evaluateThreadVeto(
    {
      threadId: "t-1",
      hasOrchestratorRescue: snapD.orchestratorRescues.has("t-1"),
      orchestratorRescueRecordedAt: snapD.orchestratorRescueRecordedAt?.get("t-1") ?? null,
    },
    DEFAULT_CONFIG.protect,
    { action: "cold-store", nowMs: now },
  );
  assert.equal(vetoD.allowed, false);
});

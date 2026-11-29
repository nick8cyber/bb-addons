import assert from "node:assert/strict";
import test from "node:test";
import { createRpcThreadProtectionProvider } from "../src/protection.js";

test("protection: automations_list is called once with input {} and populates targets", async () => {
  const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];

  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: async (args) => {
        rpcCalls.push(args as never);
        if (args.method === "automations_list") {
          return [
            { id: "auto-1", targetThreadId: "thr-auto-target-1", schedule: "0 * * * *" },
            { id: "auto-2", targetThreadId: "thr-auto-target-2", enabled: false },
          ];
        }
        if (args.method === "housekeepingProtection") {
          return { undeliveredRescueThreadIds: ["thr-rescue-1"] };
        }
        return {};
      },
    },
  });

  const snapshot = await provider(["thr-1", "thr-2", "thr-3"]);
  assert.equal(snapshot.unavailable.length, 0);
  assert.ok(snapshot.automationTargets.has("thr-auto-target-1"));
  assert.ok(snapshot.automationTargets.has("thr-auto-target-2"));
  assert.ok(snapshot.dutyThreads.has("thr-auto-target-1"));
  assert.ok(!snapshot.dutyThreads.has("thr-auto-target-2")); // disabled recurring is not duty
  assert.ok(snapshot.orchestratorRescues.has("thr-rescue-1"));

  // Verify automations_list was called exactly once with input: {}
  const autoCalls = rpcCalls.filter((c) => c.method === "automations_list");
  assert.equal(autoCalls.length, 1);
  assert.deepEqual(autoCalls[0].input, {});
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
      callRpc: async (args) => {
        rpcCalls.push(args as never);
        if (args.method === "housekeepingProtection") {
          const input = args.input as { threadIds: string[] };
          assert.ok(input.threadIds.length <= 500, `Chunk size ${input.threadIds.length} exceeds 500!`);
          return { undeliveredRescueThreadIds: [] };
        }
        return [];
      },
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

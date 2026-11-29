import assert from "node:assert/strict";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";

test("server.ts: initializes without ReferenceError and registers CLI and background schedules", async () => {
  const host = createFakePluginHost({
    pluginId: "housekeeping",
    settings: {},
    sdk: {
      threads: {
        list: async () => [],
      },
      environments: {
        list: async () => [],
      },
      projects: {
        get: async () => ({ sources: [{ isDefault: true, path: "/tmp/repo" }] }),
      },
      plugins: {
        callRpc: async () => ({ janitorConfigured: false, janitorEnabled: false }),
      },
    },
  });

  // Must not throw (e.g. ReferenceError: effectiveConfig is not defined)
  await plugin(host.bb);

  // Verify CLI is registered
  const cliRes = await host.harness.runCli(["status"]);
  assert.equal(cliRes.exitCode, 0);

  // Verify background schedules were registered
  const bgScheduleNames = host.harness.registrations.schedules.map((s: { name: string }) => s.name);
  assert.ok(bgScheduleNames.includes("threads-delete-archived"));
  assert.ok(bgScheduleNames.includes("storage-native-rescan"));
  assert.ok(bgScheduleNames.includes("report-health"));
  assert.ok(bgScheduleNames.includes("threads-archive-idle"));
});

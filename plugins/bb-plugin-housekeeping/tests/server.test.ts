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

  // §9: registered usage must expose the documented flags and no apply bypass.
  const cli = host.harness.registrations.cli;
  assert.ok(cli);
  const usageByName = new Map(cli.commands.map((command) => [command.name, command.usage]));
  assert.equal(usageByName.get("report"), "bb housekeeping report [--module M]");
  assert.equal(usageByName.get("run"), "bb housekeeping run [--module M] [--dry-run]");
  assert.equal(
    usageByName.get("journal"),
    "bb housekeeping journal [--since 7d] [--module M] [--limit N]",
  );
  assert.doesNotMatch(usageByName.get("run") ?? "", /--apply/);

  // Verify background schedules were registered
  const bgScheduleNames = host.harness.registrations.schedules.map((s: { name: string }) => s.name);
  assert.ok(bgScheduleNames.includes("threads-delete-archived"));
  assert.ok(bgScheduleNames.includes("threads-cold-store"));
  assert.ok(bgScheduleNames.includes("storage-native-rescan"));
  assert.ok(bgScheduleNames.includes("report-health"));
  assert.ok(bgScheduleNames.includes("threads-archive-idle"));
});

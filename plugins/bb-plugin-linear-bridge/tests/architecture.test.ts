import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

test("T12 production sources use only SDK-owned persistence and adapters", () => {
  const root = new URL("../", import.meta.url);
  const files = ["server.ts", ...readdirSync(new URL("src/", root)).filter(name => name.endsWith(".ts")).map(name => "src/" + name)];
  const forbidden = /better-sqlite3|node:sqlite|experimental_dataDir|plugins\/(orchestrator|linear)\/|\bupdateSettings\s*\(/;
  for (const file of files) assert.doesNotMatch(readFileSync(new URL(file, root), "utf8"), forbidden, file);
});

test("T11 off registers CLI without a service or event listeners", async () => {
  const { default: plugin } = await import("../server.ts");
  const { memory } = await import("./fakes/bb.ts");
  const db = memory();
  const trace: string[] = [];
  const bb = {
    settings: { define: () => ({ get: async () => ({ mode: "off" }) }) },
    storage: { database: () => db, migrate() {} },
    sdk: {},
    server: { experimental_appUrl: null },
    log: { info() {}, warn() {} },
    cli: { register: () => trace.push("CLI") },
    events: { on: () => trace.push("event") },
    background: { service: () => trace.push("service") },
  } as unknown as Parameters<typeof plugin>[0];
  await plugin(bb);
  assert.deepEqual(trace, ["CLI"]);
});

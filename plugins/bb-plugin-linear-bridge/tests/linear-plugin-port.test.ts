import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearPluginPort } from "../src/linear-plugin-port.ts";
import { setup } from "./fakes/bb.ts";

test("T11 optional binding falls back only for an unrecognized identifier", async () => {
  const calls: unknown[] = [];
  const port = new LinearPluginPort(async ({ input }) => {
    calls.push(input.issueId);
    return { ok: input.issueId === "GH-1", message: "unknown identifier" };
  }, async () => ({ values: {} }));
  assert.equal(await port.bind("thread", "uuid", "GH-1"), "ok");
  assert.deepEqual(calls, ["uuid", "GH-1"]);
});

test("T11 failing optional bind does not stop mirroring and warning is deduplicated", async () => {
  const f = setup();
  f.bb.bindError = true;
  await f.create();
  await f.create("next");
  assert.equal(f.bb.logs.filter(line => line.includes("linear-rpc-bind")).length, 1);
  assert.equal(f.linear.issues.size, 2);
});

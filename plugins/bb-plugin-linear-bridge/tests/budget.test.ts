import assert from "node:assert/strict";
import { test } from "node:test";
import { parseResetAt } from "../src/linear-client.ts";
import { setup } from "./fakes/bb.ts";

test("T9 reset accepts epoch seconds, milliseconds or a delta", () => {
  const now = 1767225600000;
  assert.deepEqual(["1767225630", "1767225630000", "30"].map(value => parseResetAt(value, now)), Array(3).fill(now + 30000));
  assert.equal(parseResetAt("invalid", now), null);
});

test("T9 throttling, critical priority and 429 survive a restart", async () => {
  const f = setup({ maxRequestsPerHour: 60 });
  const { budget } = f.bridge.linear;
  budget.observe(new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "15" }), false);
  assert.equal(budget.pollDelay(45), 180);
  budget.observe(new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "3" }), false);
  assert.equal(budget.status().mode, "critical");
  await assert.rejects(() => f.bridge.linear.viewer(), /budget/);
  await f.bridge.linear.issue("unknown", true);
  f.linear.once("Issue", () => new Response(null, { status: 429 }));
  await assert.rejects(() => f.bridge.linear.issue("unknown", true), /ratelimited/);
  const restarted = f.restart();
  assert.equal(restarted.bridge.linear.budget.status().blockedUntil, f.bb.now() + 900000);
  f.bb.time += 900001;
  assert.notEqual(restarted.bridge.linear.budget.status().mode, "blocked");
  for (let count = 0; count < 60; count++) budget.record();
  assert.equal(budget.status().mode, "critical");
});

test("T9 authentication diagnostics never expose the key", async () => {
  const f = setup();
  const key = f.bridge.config.apiKey;
  f.linear.once("Viewer", () => Response.json({ errors: [{ message: "Authorization: " + key }] }, { status: 401 }));
  await assert.rejects(() => f.bridge.linear.viewer(), error => error instanceof Error && !error.message.includes(key));
  const result = await f.command.run(["doctor", "--json"], { threadId: "thread-a" });
  assert.ok(!result.stdout?.includes(key));
  assert.ok(!f.bb.logs.join("\n").includes(key));
});

test("T9 the local hourly cap stops poll while Linear still has ample capacity", async () => {
  const f = setup({ maxRequestsPerHour: 60, waitingDebounceSec: 0 });
  const { thread, issue } = await f.create();
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  const pending = f.bb.add("pending-create");
  await f.bridge.reconcile(pending.id);
  const { budget } = f.bridge.linear;
  budget.observe(new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "90" }), false);
  assert.equal(budget.status().mode, "normal");
  while (budget.status().count < budget.maximum) budget.record();
  f.bb.time++;
  f.linear.add(issue, "unpolled");
  await f.inbound.poll();
  assert.equal(f.linear.count("Comments"), 0);
  assert.equal(f.store.one("SELECT 1 FROM inbound_comments"), undefined);
  assert.equal(budget.status().mode, "critical");
  await f.bridge.outbox.drain();
  assert.equal(f.linear.count("CreateIssue"), 2);
  assert.equal(f.store.mirror(pending.id)?.phase, "working");
  assert.ok(issue.labels?.nodes.some(label => label.id === "wait-label"));
  assert.equal(f.linear.count("CreateComment"), 0);
});

test("T9 outbox selects only create and waiting at critical budget and all sends stop until Reset", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const a = await f.create("rename");
  const b = await f.create("waiting");
  a.thread.title = "Renamed during shortage";
  await f.bridge.reconcile(a.thread.id);
  b.thread.status = "idle";
  await f.bridge.reconcile(b.thread.id);
  const c = f.bb.add("create");
  await f.bridge.reconcile(c.id);
  const { budget } = f.bridge.linear;
  budget.observe(new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "3" }), false);
  const start = f.linear.requests.length;
  await f.bridge.outbox.drain();
  const mutations = (from: number) => f.linear.requests.slice(from).filter(r => /^(Create|Update|React)/.test(r.name));
  const critical = mutations(start);
  assert.deepEqual(critical.map(r => r.name).sort(), ["CreateIssue", "UpdateIssue"]);
  assert.deepEqual(critical.find(r => r.name === "UpdateIssue")?.vars.input, { addedLabelIds: ["wait-label"] });
  assert.equal(critical.find(r => r.name === "CreateIssue")?.vars.input.id, f.store.mirror(c.id)?.issue_id);
  assert.equal(a.issue.title, "Coordinator");
  assert.equal(f.linear.comments.length, 0);

  b.thread.status = "active";
  budget.observe(new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "100" }), false);
  await f.bridge.reconcile(b.thread.id);
  await f.bridge.reconcile(f.bb.add("blocked-create").id);
  f.linear.once("Issue", () => new Response(null, { status: 429, headers: { "x-ratelimit-requests-reset": "60" } }));
  await f.bridge.outbox.drain();
  const stoppedAt = f.linear.requests.length;
  const r = f.restart();
  f.bb.time += 59999;
  await r.inbound.poll();
  await r.bridge.outbox.drain();
  assert.equal(f.linear.requests.length, stoppedAt);
  f.bb.time++;
  await r.bridge.outbox.drain();
  assert.equal(a.issue.title, "Renamed during shortage");
  assert.ok(mutations(stoppedAt).some(r => r.name === "CreateIssue"));
  assert.ok(mutations(stoppedAt).some(r => r.vars.input.removedLabelIds?.includes("wait-label")));
});

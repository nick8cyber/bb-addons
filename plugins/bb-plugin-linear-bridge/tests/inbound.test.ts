import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { sdkPort } from "../src/bb-port.ts";
import { setup } from "./fakes/bb.ts";
import type { Fixture } from "./fakes/bb.ts";

function result(fixture: Fixture, id: string) {
  return fixture.store.one<{ status: string }>("SELECT status FROM inbound_comments WHERE comment_id=?", id)?.status;
}

test("T5 owner filter, echo after lost response and edits use immutable comment IDs", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { thread, issue, mirror } = await f.create();
  f.bb.time += 1000;
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  f.linear.lose("CreateComment");
  await f.bridge.outbox.drain();
  const own = f.linear.comments[0]!;
  assert.ok(own);
  f.linear.add(issue, "other", { user: { id: "another" } });
  f.linear.add(issue, "bot", { botActor: { id: "bot-id" } });
  f.linear.add(issue, "external", { externalUser: { id: "external-id" } });
  f.linear.add(issue, "private", { body: " // private" });
  f.linear.add(issue, "old", { createdAt: new Date(mirror.inbound_since).toISOString() });
  f.linear.add(issue, "owner-reply", { body: "Please continue", parent: { id: own.id, body: "Earlier question" } });
  const r = f.restart();
  await r.inbound.poll();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, own.id), "skipped_own");
  for (const id of ["other", "bot", "external"]) assert.equal(result(r, id), "skipped_author");
  assert.equal(result(r, "private"), "skipped_prefix");
  assert.equal(result(r, "old"), undefined);
  assert.deepEqual(f.bb.sends, [{ id: thread.id, text: "[linear GH-1] Комментарий владельца в Linear:\n(ответ на: «Earlier question»)\n\nPlease continue" }]);
  f.linear.comments.find(comment => comment.id === "owner-reply")!.body = "Edited";
  const restarted = r.restart();
  await restarted.inbound.poll();
  await restarted.inbound.deliver();
  assert.equal(f.bb.sends.length, 1);
});

test("T5 a new key requires a new viewer before saved comments can be delivered", async () => {
  const f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "previous-owner");
  await f.inbound.poll();
  assert.equal(result(f, "previous-owner"), "pending");
  const scanned = f.store.mirror("thread-a")?.inbound_scanned_through;
  const r = f.restart({ apiKey: "other-test-placeholder-value" });
  f.linear.viewer = { id: "owner-b", name: "B" };
  f.linear.once("Viewer", () => new Response(null, { status: 503 }));
  const requests = f.linear.count("Viewer");
  await r.inbound.deliver();
  assert.equal(f.linear.count("Viewer"), requests + 1);
  assert.equal(f.bb.sends.length, 0);
  assert.equal(result(r, "previous-owner"), "pending");
  assert.equal(r.store.mirror("thread-a")?.inbound_scanned_through, scanned);
  await r.inbound.deliver();
  assert.equal(result(r, "previous-owner"), "skipped_author");
  f.bb.time++;
  f.linear.add(issue, "current-owner");
  await r.inbound.poll();
  await r.inbound.deliver();
  assert.equal(f.bb.sends.length, 1);
});

test("T5 a shared poll still excludes comments at the later link's own cutoff", async () => {
  const f = setup();
  const earlier = await f.create("earlier");
  f.bb.time += 1000;
  const later = await f.create("later");
  f.linear.add(earlier.issue, "within-earlier-window");
  f.linear.add(later.issue, "at-later-cutoff");
  f.bb.time++;
  f.linear.add(later.issue, "after-later-cutoff");
  await f.inbound.poll();
  const poll = f.linear.requests.find(request => request.name === "Comments")!;
  assert.deepEqual(poll.vars.ids, [earlier.issue.id, later.issue.id]);
  assert.equal(poll.vars.lower, new Date(earlier.mirror.inbound_since).toISOString());
  assert.equal(result(f, "at-later-cutoff"), "skipped_old");
  await f.inbound.deliver();
  assert.deepEqual(f.bb.sends.map(send => send.id), [earlier.thread.id, later.thread.id]);
  assert.equal(result(f, "within-earlier-window"), "delivered");
  assert.equal(result(f, "after-later-cutoff"), "delivered");
});

test("T5 explicit owner, T6 confirmed delivery produces a single reaction", async () => {
  const f = setup({ ownerUserId: "explicit" });
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "viewer");
  f.linear.add(issue, "explicit", { user: { id: "explicit" }, body: "Do the work" });
  await f.inbound.poll();
  await f.inbound.deliver();
  await f.bridge.outbox.drain();
  assert.equal(result(f, "viewer"), "skipped_author");
  assert.equal(result(f, "explicit"), "delivered");
  assert.equal(f.bb.sends[0]?.text, "[linear GH-1] Комментарий владельца в Linear:\n\nDo the work");
  assert.deepEqual(f.linear.reactions, [{ commentId: "explicit", emoji: "👀" }]);
});

test("T6 confirmed rejection retries persisted pending five times, with one failure notice", async () => {
  let f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "retry");
  await f.inbound.poll();
  f.bb.failedSends.push(...Array<"rejected">(5).fill("rejected"));
  await f.inbound.deliver();
  f = f.restart();
  for (let attempt = 0; attempt < 4; attempt++) {
    f.bb.time += 45000;
    await f.inbound.deliver();
  }
  await f.bridge.outbox.drain();
  assert.equal(result(f, "retry"), "failed");
  assert.deepEqual(f.bb.tried, Array(5).fill("thread-a"));
  assert.equal(f.linear.comments.filter(comment => comment.parent?.id === "retry").length, 1);
});

test("T6 ambiguous send and crash during delivery never retry or react", async () => {
  const f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "uncertain");
  f.linear.add(issue, "crash");
  await f.inbound.poll();
  f.store.run("UPDATE inbound_comments SET status='delivering' WHERE comment_id='crash'");
  f.bb.failedSends.push("uncertain");
  await f.inbound.deliver();
  const r = f.restart();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, "uncertain"), "uncertain");
  assert.equal(result(r, "crash"), "uncertain");
  assert.equal(f.bb.tried.length, 1);
  assert.deepEqual(f.linear.reactions, []);
});

test("T6 seven pages continue with fixed bounds, after restart, error, and invalid cursor", async () => {
  const f = setup({ inboundMaxPerWindow: 999, ackReaction: false });
  const { issue, thread } = await f.create();
  f.bb.time += 180001;
  const upper = f.bb.now();
  const ids = Array.from({ length: 601 }, (_, index) => "comment-" + index);
  for (const id of ids) f.linear.add(issue, id, { body: `unique body for ${id}` });
  const old = f.store.mirror(thread.id)?.inbound_scanned_through;
  await f.inbound.poll();
  assert.equal(f.linear.count("Comments"), 5);
  assert.equal(f.store.all("SELECT * FROM inbound_comments").length, 500);
  assert.equal(f.store.one<{ upper_at: number }>("SELECT upper_at FROM comment_scan")?.upper_at, upper);
  assert.equal(f.store.mirror(thread.id)?.inbound_scanned_through, old);
  const r = f.restart({ inboundMaxPerWindow: 999, ackReaction: false });
  f.bb.time += 300000;
  f.linear.add(issue, "new-window", { body: "unique body for new-window" });
  f.linear.once("Issues", () => new Response(null, { status: 503 }));
  await r.inbound.poll();
  assert.equal(f.linear.count("Comments"), 5);
  assert.equal(r.store.one<{ after_cursor: string }>("SELECT * FROM comment_scan")?.after_cursor, "500");
  f.linear.once("Comments", () => new Response(null, { status: 503 }));
  await r.inbound.poll();
  assert.equal(r.store.one<{ after_cursor: string }>("SELECT * FROM comment_scan")?.after_cursor, "500");
  assert.equal(f.linear.requests.filter(request => request.name === "Comments").at(-1)?.vars.after, "500");
  assert.equal(r.store.mirror(thread.id)?.inbound_scanned_through, old);
  f.linear.once("Comments", () => Response.json({ errors: [{ message: "invalid cursor" }] }));
  await r.inbound.poll();
  assert.equal(r.store.one<{ after_cursor: string | null }>("SELECT * FROM comment_scan")?.after_cursor, null);
  assert.equal(r.store.mirror(thread.id)?.inbound_scanned_through, old);
  await r.inbound.poll();
  assert.equal(r.store.mirror(thread.id)?.inbound_scanned_through, old);
  await r.inbound.poll();
  assert.equal(r.store.mirror(thread.id)?.inbound_scanned_through, upper);
  assert.equal(r.store.one("SELECT 1 FROM comment_scan"), undefined);
  assert.equal(r.store.all("SELECT * FROM inbound_comments").length, 601);
  await r.inbound.deliver();
  const expected = (commentIds: string[]) => commentIds.map(id => (
    `[linear ${issue.identifier}] Комментарий владельца в Linear:\n\nunique body for ${id}`
  )).sort();
  assert.deepEqual(f.bb.sends.map(send => send.text).sort(), expected(ids));
  assert.ok(f.bb.sends.every(send => send.id === thread.id));
  for (const id of ids) assert.equal(result(r, id), "delivered", id);
  const mark = f.linear.requests.length;
  await r.inbound.poll();
  const next = f.linear.requests.slice(mark).find(request => request.name === "Comments")!;
  assert.deepEqual(next.vars, { ids: [issue.id], after: null,
    lower: new Date(upper - 120000).toISOString(), upper: new Date(f.bb.now()).toISOString() });
  await r.inbound.poll();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.deepEqual(f.bb.sends.map(send => send.text).sort(), expected([...ids, "new-window"]));
  assert.deepEqual(f.linear.reactions, []);
});

for (const hours of [1, 73]) test(`T6/T10 archived service after restart at ${hours}h`, async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { issue, thread } = await f.create();
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  f.bb.time++;
  f.linear.add(issue, "before-close");
  await f.inbound.poll();
  thread.archivedAt = f.bb.now();
  await f.bridge.reconcile(thread.id);
  f.bb.time += hours * 3600000;
  f.linear.add(issue, "after-close");
  const r = f.restart({ waitingDebounceSec: 0 });
  await r.bridge.reconcile(thread.id);
  await r.inbound.poll();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, "before-close"), "rejected_closed");
  assert.equal(result(r, "after-close"), hours < 72 ? "rejected_closed" : undefined);
  assert.equal(issue.state?.id, "complete");
  assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), false);
  assert.equal(f.bb.tried.length, 0);
  assert.equal(f.linear.comments.filter(comment => comment.body.includes("Тред закрыт")).length, hours < 72 ? 2 : 1);
});

for (const resume of [false, true]) test(`T7 retains interval history with manual resume=${resume}`, async () => {
  const f = setup({ inboundMaxPerWindow: 1 });
  const { issue, thread } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "first");
  f.linear.add(issue, "overflow");
  await f.inbound.poll();
  await f.inbound.deliver();
  assert.equal(result(f, "first"), "delivered");
  assert.equal(result(f, "overflow"), "paused");
  const start = f.bb.now();
  f.linear.add(issue, "at-start");
  f.bb.time += 601000;
  f.linear.add(issue, "inside");
  f.bb.time += 1000;
  const budgetHeaders = new Headers({ "x-ratelimit-requests-limit": "100", "x-ratelimit-requests-remaining": "3",
    "x-ratelimit-requests-reset": "1" });
  f.bridge.linear.budget.observe(budgetHeaders, false);
  assert.equal(f.bridge.linear.budget.status().mode, "critical");
  const oldPolls = f.linear.count("Comments");
  await f.inbound.poll();
  assert.equal(f.linear.count("Comments"), oldPolls);
  assert.equal(result(f, "at-start"), undefined);
  const restartedWhileCritical = f.restart({ inboundMaxPerWindow: 1 });
  await restartedWhileCritical.inbound.poll();
  assert.equal(f.linear.count("Comments"), oldPolls);
  if (resume) {
    f.bb.time += 1000;
    const run = await restartedWhileCritical.command.run(["sync", thread.id, "--resume-inbound", thread.id, "--json"],
      { threadId: thread.id });
    assert.equal(run.exitCode, 0);
  } else f.bb.time = start + 1800000;
  const end = f.bb.now();
  f.linear.add(issue, "at-end");
  f.bb.time++;
  const r = f.restart({ inboundMaxPerWindow: 1 });
  await r.inbound.poll();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, "inside"), "paused");
  assert.equal(result(r, "at-end"), "delivered");
  assert.equal(result(r, "at-start"), "paused");
  assert.equal(f.linear.comments.filter(comment => comment.body.includes("Доставка приостановлена")).length, 1);
  f.bb.time += 601000;
  f.linear.add(issue, "after-end");
  await r.inbound.poll();
  await r.inbound.deliver();
  assert.equal(result(r, "after-end"), "delivered");
  const pause = r.store.one("SELECT 1 FROM inbound_pauses WHERE ended_at=?", end);
  await r.inbound.poll();
  assert.equal(result(r, "at-start"), "paused");
  assert.ok(pause);
});

test("T5/T6 manual link skips history and confirmed SDK sent is acknowledged exactly once", async () => {
  const f = setup({ ownerUserId: "explicit" });
  const { issue } = await f.create("initial");
  await f.bridge.unlink("initial");
  f.bb.add("manual");
  f.bb.time++;
  f.linear.add(issue, "history", { user: { id: "explicit" } });
  await f.bridge.link("manual", issue.identifier, false, false);
  await f.bridge.outbox.drain();
  f.bb.time++;
  f.linear.add(issue, "alien");
  f.linear.add(issue, "new", { user: { id: "explicit" }, body: "Proceed" });
  const sent: unknown[] = [];
  f.bb.send = sdkPort({ threads: { async send(args: unknown) {
    sent.push(args);
    return { ok: true, delivery: "sent" };
  } } } as unknown as BbPluginApi["sdk"]).send;
  await f.inbound.poll();
  await f.inbound.deliver();
  const r = f.restart();
  await r.inbound.poll();
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, "history"), undefined);
  assert.equal(result(r, "alien"), "skipped_author");
  assert.equal(result(r, "new"), "delivered");
  assert.deepEqual(sent, [{ threadId: "manual", mode: "queue-if-active",
    input: [{ type: "text", mentions: [], text: "[linear GH-1] Комментарий владельца в Linear:\n\nProceed" }] }]);
  assert.deepEqual(f.linear.reactions, [{ commentId: "new", emoji: "👀" }]);
});

test("T6 SDK send 404 has uncertain outcome and is never retried", async () => {
  const f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "ambiguous-404");
  await f.inbound.poll();
  let attempts = 0;
  f.bb.send = sdkPort({ threads: { async send() {
    attempts++;
    throw Object.assign(new Error("not found"), { status: 404, code: "thread_not_found" });
  } } } as unknown as BbPluginApi["sdk"]).send;
  await f.inbound.deliver();
  const r = f.restart();
  f.bb.time += 60000;
  await r.inbound.deliver();
  await r.bridge.outbox.drain();
  assert.equal(result(r, "ambiguous-404"), "uncertain");
  assert.equal(attempts, 1);
  assert.deepEqual(f.linear.reactions, []);
});

for (const mode of ["live", "dry-run"] as const) {
  test(`T6 real DRY-123 is polled in ${mode}`, async () => {
    const f = setup({ defaultTeamKey: "DRY" });
    f.linear.teams = [{ ...f.linear.teams[0], key: "DRY" }];
    const thread = f.bb.add();
    const issue = { id: "real-dry", identifier: "DRY-123", url: "", title: "Coordinator",
      team: { id: "team" }, state: { id: "started" }, labels: { nodes: [] } };
    f.linear.issues.set(issue.id, issue);
    await f.bridge.link(thread.id, issue.identifier, false, false);
    const r = mode === "live" ? f : f.restart({ defaultTeamKey: "DRY", mode });
    if (mode === "dry-run") {
      const proposed = f.bb.add("proposed");
      await r.bridge.reconcile(proposed.id);
      await r.bridge.outbox.drain();
      assert.match(r.store.mirror(proposed.id)?.identifier ?? "", /^DRY-/);
    }
    f.bb.time++;
    f.linear.add(issue, "owner-dry");
    await r.inbound.poll();
    await r.inbound.deliver();
    assert.deepEqual(f.linear.requests.filter(request => request.name === "Comments").map(request => request.vars.ids), [[issue.id]]);
    assert.equal(result(r, "owner-dry"), mode === "live" ? "delivered" : "dry_run");
    assert.equal(f.bb.sends.length, mode === "live" ? 1 : 0);
  });
}

test("T1 transfer pauses Linear polling and previously recorded delivery until team recovery", async () => {
  const f = setup();
  const { issue, thread } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "recorded");
  await f.inbound.poll();
  assert.equal(result(f, "recorded"), "pending");
  const originalTeam = issue.team;
  issue.team = { id: "other-team" };
  f.bb.time++;
  f.linear.add(issue, "while-transferred");
  const polls = f.linear.count("Comments");

  await f.inbound.deliver();
  const r = f.restart();
  await r.inbound.poll();
  await r.inbound.deliver();
  assert.equal(f.linear.count("Comments"), polls);
  assert.equal(f.bb.sends.length, 0);
  assert.equal(result(r, "recorded"), "pending");
  assert.equal(result(r, "while-transferred"), undefined);

  issue.team = originalTeam;
  await r.bridge.reconcile(thread.id);
  await r.inbound.poll();
  await r.inbound.deliver();
  assert.equal(f.bb.sends.length, 2);
  assert.equal(result(r, "recorded"), "delivered");
  assert.equal(result(r, "while-transferred"), "delivered");
});

for (const mode of ["critical", "blocked"] as const) {
  test(`T6 saved owner comment is retried in BB under ${mode} budget after restart`, async () => {
    const f = setup({ ownerUserId: "owner", ackReaction: false });
    const { issue } = await f.create();
    f.bb.time++;
    f.linear.add(issue, "budget-pending");
    await f.inbound.poll();
    f.bb.failedSends.push("rejected");
    await f.inbound.deliver();
    assert.equal(result(f, "budget-pending"), "pending");
    f.bb.time += 45000;
    f.bridge.linear.budget.observe(new Headers({ "x-ratelimit-requests-limit": "100",
      "x-ratelimit-requests-remaining": "3", "x-ratelimit-requests-reset": "600" }), mode === "blocked");
    const r = f.restart();
    assert.equal(r.bridge.linear.budget.status().mode, mode);
    const requests = f.linear.requests.length;
    await r.inbound.poll();
    await r.inbound.deliver();
    await r.inbound.deliver();
    assert.equal(f.linear.requests.length, requests);
    assert.deepEqual(f.bb.tried, ["thread-a", "thread-a"]);
    assert.equal(f.bb.sends.length, 1);
    assert.equal(result(r, "budget-pending"), "delivered");
  });
}

test("T6 critical budget uses an already confirmed viewer", async () => {
  const f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "budget-viewer");
  await f.inbound.poll();
  f.bridge.linear.budget.observe(new Headers({ "x-ratelimit-requests-limit": "100",
    "x-ratelimit-requests-remaining": "3" }), false);
  const requests = f.linear.requests.length;
  await f.inbound.deliver();
  assert.equal(f.linear.requests.length, requests);
  assert.equal(result(f, "budget-viewer"), "delivered");
});

test("T6 a delivery check uses recent team evidence after 429 and waits after a transient error", async () => {
  const f = setup({ ownerUserId: "owner", ackReaction: false });
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "budget-switch");
  await f.inbound.poll();
  f.linear.once("Issue", () => new Response(null, { status: 503 }));
  await f.inbound.deliver();
  assert.equal(result(f, "budget-switch"), "pending");
  assert.deepEqual(f.bb.tried, []);
  f.linear.once("Issue", () => new Response(null, { status: 429 }));
  await f.inbound.deliver();
  assert.equal(f.bridge.linear.budget.status().mode, "blocked");
  assert.equal(result(f, "budget-switch"), "delivered");
  assert.deepEqual(f.bb.tried, ["thread-a"]);
});

for (const scenario of ["expired", "transferred", "different-link", "different-project-team"] as const) {
  test(`T6 critical budget holds deliveries with ${scenario} team evidence`, async () => {
    const f = setup({ ownerUserId: "owner" });
    const { issue, thread } = await f.create();
    f.bb.time++;
    f.linear.add(issue, "must-wait");
    await f.inbound.poll();
    assert.equal(result(f, "must-wait"), "pending");
    if (scenario === "expired") f.bb.time += 300000;
    if (scenario === "transferred") {
      issue.team = { id: "another-team" };
      const requests = f.linear.count("Issue");
      await f.bridge.reconcile(thread.id);
      assert.equal(f.linear.count("Issue"), requests + 1);
      assert.equal(f.bridge.recentIssueTeam(f.store.mirror(thread.id)!), false);
    }
    if (scenario === "different-link") {
      await f.bridge.unlink(thread.id);
      f.linear.once("Issue", () => undefined);
      f.linear.once("Issue", () => new Response(null, { status: 503 }));
      await f.bridge.link(thread.id, issue.identifier, false, false);
      f.bb.time++;
      // Only the old link has cached evidence after the post-link reconcile failed.
      const current = f.store.mirror(thread.id)!;
      f.store.run(`INSERT INTO inbound_comments
        (comment_id,issue_id,thread_id,link_id,author_id,created_at,message_text,status,seen_at)
        VALUES (?,?,?,?,?,?,?,'pending',?)`, "new-link", issue.id, thread.id, current.link_id, "owner",
        f.bb.now(), "new link text", f.bb.now());
      assert.equal(result(f, "must-wait"), "superseded");
    }
    f.bridge.linear.budget.observe(new Headers({ "x-ratelimit-requests-limit": "100",
      "x-ratelimit-requests-remaining": "3" }), false);
    const r = f.restart(scenario === "different-project-team" ?
      { ownerUserId: "owner", defaultTeamKey: "" } : undefined);
    const requests = f.linear.requests.length;
    await r.inbound.deliver();
    assert.equal(f.linear.requests.length, requests);
    assert.deepEqual(f.bb.tried, []);
    assert.equal(result(r, scenario === "different-link" ? "new-link" : "must-wait"), "pending");
  });
}

test("T6 status checks batch stale issues, reuse fresh evidence and refresh at five minutes", async () => {
  const f = setup();
  const a = await f.create("a");
  const b = await f.create("b");
  f.bb.time += 300000;
  await f.inbound.poll();
  assert.deepEqual(f.linear.requests.filter(request => request.name === "Issues").map(request => request.vars.ids),
    [[a.issue.id, b.issue.id]]);
  f.bb.time += 45000;
  await f.inbound.poll();
  assert.equal(f.linear.count("Comments"), 2);
  assert.equal(f.linear.count("Issues"), 1);
  const r = f.restart();
  f.bb.time += 254999;
  await r.inbound.poll();
  assert.equal(f.linear.count("Comments"), 3);
  assert.equal(f.linear.count("Issues"), 1);
  f.bb.time++;
  a.issue.state = { id: "manual-state" };
  b.issue.trashed = true;
  await r.inbound.poll();
  assert.equal(f.linear.count("Issues"), 2);
  assert.deepEqual(f.linear.requests.filter(request => request.name === "Comments").at(-1)?.vars.ids, [a.issue.id]);
  assert.equal(r.store.mirror(a.thread.id)?.state_managed, 0);
  assert.equal(r.store.mirror(b.thread.id)?.phase, "orphaned");
});

test("T6 a team transfer in the comment poll supersedes a cached team check", async () => {
  const f = setup({ ownerUserId: "owner", ackReaction: false });
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "pending-before-transfer");
  await f.inbound.poll();
  assert.equal(result(f, "pending-before-transfer"), "pending");

  f.bb.time++;
  f.linear.add(issue, "other-team-comment");
  f.linear.once("Comments", () => {
    issue.team = { id: "other-team" };
    issue.identifier = "OTHER-9";
    return undefined;
  });
  await f.inbound.poll();
  f.bridge.linear.budget.observe(new Headers({ "x-ratelimit-requests-limit": "100",
    "x-ratelimit-requests-remaining": "3" }), false);
  await f.inbound.deliver();
  assert.equal(result(f, "other-team-comment"), undefined);
  assert.equal(result(f, "pending-before-transfer"), "pending");
  assert.deepEqual(f.bb.tried, []);
});

for (const timing of ["during poll", "after poll"] as const) {
  test(`T6 delivers using the identifier observed ${timing}`, async () => {
    const f = setup({ ownerUserId: "owner", ackReaction: false });
    const { issue, mirror } = await f.create();
    f.bb.time++;
    f.linear.add(issue, "new-key");
    if (timing === "during poll") issue.identifier = "RENAMED-1";
    await f.inbound.poll();
    assert.equal(mirror.identifier, "GH-1");
    assert.equal(result(f, "new-key"), "pending");
    if (timing === "after poll") issue.identifier = "RENAMED-1";
    else f.bridge.linear.budget.observe(new Headers({ "x-ratelimit-requests-limit": "100",
      "x-ratelimit-requests-remaining": "3" }), false);
    await f.restart().inbound.deliver();
    assert.equal(f.bb.sends[0]?.text, "[linear RENAMED-1] Комментарий владельца в Linear:\n\nowner comment");
  });
}

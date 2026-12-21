import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes/bb.ts";

const missing = Object.assign(new Error("not found"), { status: 404, code: "thread_not_found" });
const other = Object.assign(new Error("other"), { status: 404, code: "unknown_project" });
const hasWaiting = (issue: Awaited<ReturnType<ReturnType<typeof setup>["create"]>>["issue"]) =>
  issue.labels?.nodes.some(label => label.id === "wait-label");

test("T10 R-11 confirms two consecutive typed missing results separated by 60 seconds across restart", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  f.bb.getErrors.set(thread.id, missing);
  await f.bridge.reconcile(thread.id);
  f.bb.time += 59999;
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.mirror(thread.id)?.phase, "working");
  assert.equal(issue.state?.id, "started");
  f.bb.time++;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(r.store.mirror(thread.id)?.closed_reason, "deleted");
  assert.equal(issue.state?.id, "cancel");
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(f.linear.comments.filter(comment => comment.body.includes("Тред удалён")).length, 1);
});

for (const interruption of [null, new Error("network"), { status: 500, code: "thread_not_found" }, other]) {
  test("T10 R-11 resets confirmation on " + (interruption ? String((interruption as { code?: string }).code ?? "network") : "success"), async () => {
    const f = setup();
    const { thread } = await f.create();
    f.bb.getErrors.set(thread.id, missing);
    await f.bridge.reconcile(thread.id);
    f.bb.time += 60000;
    if (interruption) f.bb.getErrors.set(thread.id, interruption);
    else f.bb.getErrors.delete(thread.id);
    await f.bridge.reconcile(thread.id);
    f.bb.getErrors.set(thread.id, missing);
    await f.bridge.reconcile(thread.id);
    assert.equal(f.store.mirror(thread.id)?.phase, "working");
  });
}

test("T10 R-11 respects saved role denial and current project mapping", async () => {
  const f = setup();
  const { thread } = await f.create();
  f.bb.roles.set(thread.id, "executor");
  await f.bridge.reconcile(thread.id);
  const lost = f.restart();
  f.bb.getErrors.set(thread.id, missing);
  await lost.bridge.reconcile(thread.id);
  f.bb.time += 65000;
  await lost.bridge.reconcile(thread.id);
  assert.equal(lost.store.mirror(thread.id)?.phase, "working");
  f.bb.roles.set(thread.id, "orchestrator");
  f.bb.getErrors.delete(thread.id);
  await lost.bridge.reconcile(thread.id);
  const excluded = lost.restart({ projectTeams: "project-a=-" });
  f.bb.getErrors.set(thread.id, missing);
  await excluded.bridge.reconcile(thread.id);
  f.bb.time += 65000;
  await excluded.bridge.reconcile(thread.id);
  assert.equal(excluded.store.mirror(thread.id)?.phase, "working");
  assert.equal(excluded.store.get(`missing:${thread.id}`), undefined);
});

for (const reason of ["executor", "child", "project"] as const) {
  for (const source of ["reconcile", "deleted event"] as const) {
    test(`T10 R-11 checks a final DTO for ${reason} via ${source}`, async () => {
      const f = setup({ defaultTeamKey: "", projectTeams: "project-a=GH" });
      const { thread, issue, mirror } = await f.create();
      const requestStart = f.linear.requests.length;
      thread.deletedAt = f.bb.now();
      if (reason === "executor") f.bb.roles.set(thread.id, "executor");
      if (reason === "child") thread.parentThreadId = "parent";
      if (reason === "project") thread.projectId = "excluded-project";
      if (source === "reconcile") await f.bridge.reconcile(thread.id);
      else {
        f.bb.threads.delete(thread.id);
        await f.bridge.event(thread.id, { type: "deleted", deletedThread: thread });
      }
      await f.bridge.outbox.drain();
      const r = f.restart();
      await r.bridge.reconcile();
      await r.bridge.outbox.drain();
      assert.deepEqual(f.linear.requests.slice(requestStart).filter(request => /^(Create|Update|React)/.test(request.name)), []);
      assert.equal(issue.state?.id, "started");
      assert.equal(f.linear.comments.length, 0);
      assert.equal(r.store.mirror(thread.id)?.eligibility, "ineligible");
      assert.equal(r.store.mirror(thread.id)?.phase, "working");
      assert.equal(r.store.one("SELECT 1 FROM outbox WHERE link_id=? AND op='comment.create'", mirror.link_id), undefined);
    });
  }
}

test("T10 R-11 rechecks an available deleted DTO before draining queued closure", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  thread.deletedAt = f.bb.now();
  await f.bridge.reconcile(thread.id);
  assert.equal(f.store.mirror(thread.id)?.closed_reason, "deleted");
  assert.ok(f.store.one("SELECT 1 FROM outbox WHERE op='comment.create' AND status='pending'"));
  thread.parentThreadId = "late-parent";
  await f.bridge.outbox.drain();
  assert.equal(f.store.mirror(thread.id)?.eligibility, "ineligible");
  assert.equal(issue.state?.id, "started");
  assert.equal(f.linear.count("UpdateIssue"), 0);
  assert.equal(f.linear.count("CreateComment"), 0);
});

test("T10 reconcile catches missed active, idle, rename, archive and unarchive", async () => {
  const f = setup({ waitingDebounceSec: 60 });
  const { thread, issue } = await f.create();
  thread.status = "idle";
  f.bb.turns.set(thread.id, { seq: 1, at: f.bb.now(), success: true });
  await f.bridge.reconcile(thread.id);
  const first = f.store.mirror(thread.id)?.last_idle_at;
  f.bb.time += 61000;
  f.bb.turns.set(thread.id, { seq: 2, at: f.bb.now(), success: true });
  const r = f.restart({ waitingDebounceSec: 60 });
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.mirror(thread.id)?.last_idle_at, f.bb.now());
  assert.notEqual(first, f.bb.now());
  assert.equal(r.store.mirror(thread.id)?.phase, "working");
  f.bb.time += 59000;
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.mirror(thread.id)?.phase, "working");
  f.bb.time += 1000;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), true);
  thread.status = "active";
  thread.title = "Renamed";
  f.bb.branch = "worktree, ветка `new-branch`";
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), false);
  assert.equal(issue.title, "Renamed");
  assert.match(issue.description!, /new-branch/);
  thread.archivedAt = f.bb.now();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(issue.state?.id, "complete");
  thread.archivedAt = null;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(issue.state?.id, "started");
  const count = r.store.all("SELECT id FROM outbox").length;
  await r.bridge.reconcile(thread.id);
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.all("SELECT id FROM outbox").length, count);
});

test("T10 existing interaction survives unknown list, two questions dedupe and empty snapshot recovers", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  f.bb.work = 1;
  f.bb.requests.set(thread.id, [
    { id: "question-1", kind: "approval", question: "First" },
    { id: "question-2", kind: "approval", question: "Second" },
  ]);
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), true);
  assert.equal(f.linear.count("CreateComment"), 2);
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(r.linear.count("CreateComment"), 2);
  f.bb.requests.set(thread.id, undefined);
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.mirror(thread.id)?.waiting_reason, "interaction");
  f.bb.requests.set(thread.id, []);
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), false);
});

for (const activeWork of [0, 1]) test(`T10 failure recovery starts a new idle period with work=${activeWork}`, async () => {
  const f = setup({ waitingDebounceSec: 60 });
  const { thread, issue } = await f.create();
  thread.status = "error";
  f.bb.turns.set(thread.id, { seq: 2, at: f.bb.now(), success: false });
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(f.store.mirror(thread.id)?.waiting_reason, "failed");
  f.bb.time += 60000;
  thread.status = "idle";
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  assert.equal(r.store.mirror(thread.id)?.waiting_reason, "failed");
  f.bb.turns.set(thread.id, { seq: 3, at: f.bb.now(), success: true });
  f.bb.work = activeWork;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), false);
  assert.equal(r.store.mirror(thread.id)?.last_idle_at, f.bb.now());
  f.bb.time += 61000;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), activeWork === 0);
});

test("T10 fresh pre-write snapshot preserves a manual status even when a read first fails", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { thread, issue } = await f.create();
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  thread.archivedAt = f.bb.now();
  await f.bridge.reconcile(thread.id);
  // Let the label write complete, then fail the state read.
  f.linear.once("Issue", () => undefined);
  f.linear.once("Issue", () => new Response(null, { status: 503 }));
  const counts = () => f.linear.requests.filter(request => request.name === "UpdateIssue" && request.vars.input.stateId).length;
  const before = counts();
  await f.bridge.outbox.drain();
  assert.equal(counts(), before);
  issue.state = { id: "manual" };
  f.bb.time += 30000;
  const mirror = f.store.mirror(thread.id)!;
  f.store.enqueue(mirror, "issue.update", { field: "state", target: "complete", phaseSeq: mirror.phase_seq },
    "future-state-retry", f.bb.now() + 60000);
  const stateRows = () => f.store.all<{ status: string }>(
    "SELECT status FROM outbox WHERE link_id=? AND json_extract(payload_json,'$.field')='state' ORDER BY id", mirror.link_id);
  assert.deepEqual(stateRows().map(row => row.status), ["pending", "pending"]);
  await f.bridge.outbox.drain();
  assert.equal(issue.state.id, "manual");
  assert.equal(counts(), before);
  assert.equal(f.store.mirror(thread.id)?.state_managed, 0);
  assert.equal(hasWaiting(issue), false);
  assert.ok(f.linear.comments.some(comment => comment.body.includes("архивирован")));
  const assertTakeover = () => {
    assert.deepEqual(f.bb.logs.filter(line => line.includes("state-taken-over")),
      [`linear-bridge: state-taken-over:${thread.id}`]);
    assert.deepEqual(stateRows().map(row => row.status), ["superseded", "superseded"]);
  };
  assertTakeover();
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assertTakeover();
});

test("T10 title reversals and repeated label drift yield fresh revisions", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { issue, thread } = await f.create("thread-a", { title: "A", status: "idle" });
  for (const title of ["B", "A", "B"]) {
    thread.title = title;
    issue.labels!.nodes = issue.labels!.nodes.filter(label => label.id !== "wait-label");
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    assert.equal(issue.title, title);
    assert.equal(hasWaiting(issue), true);
    const count = f.store.all("SELECT id FROM outbox").length;
    await f.bridge.reconcile(thread.id);
    assert.equal(f.store.all("SELECT id FROM outbox").length, count);
  }
  assert.equal(f.linear.count("CreateComment"), 1);
});

test("T10 trashed issue becomes orphaned without recreating", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  issue.trashed = true;
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(f.store.mirror(thread.id)?.phase, "orphaned");
  assert.equal(f.linear.count("CreateIssue"), 1);
});

for (const signal of [false, true]) test(`T4/T8 first brief after placeholder with event=${signal}`, async () => {
  const f = setup();
  const thread = f.bb.add();
  f.bb.briefs.set(thread.id, null);
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  const mirror = f.store.mirror(thread.id)!;
  const issue = f.linear.issues.get(mirror.issue_id)!;
  assert.equal(mirror.first_brief, null);
  assert.match(issue.description!, /постановка недоступна/);
  f.bb.briefs.set(thread.id, "actual brief");
  if (signal) await f.bridge.event(thread.id, { type: "dispatched" });
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(r.store.mirror(thread.id)?.issue_id, mirror.issue_id);
  assert.equal(f.linear.count("CreateIssue"), 1);
  assert.match(issue.description!, /actual brief/);
  assert.equal(f.linear.requests.filter(request => request.name === "UpdateIssue" && request.vars.input.description).length, 1);
});

test("T10 discovery resumes after an error and scans old late pages without moving the date boundary", async () => {
  const f = setup({ maxRequestsPerHour: 2000 });
  const start = f.bb.time;
  f.bb.add("too-old", { createdAt: start - 1 });
  for (let index = 0; index < 49; index++) f.bb.add("excluded-" + index, { projectId: "excluded" });
  f.bb.add("boundary", { createdAt: start });
  for (let index = 0; index < 25; index++) f.bb.add("later-" + index, { createdAt: start + index + 1 });
  f.bb.time += 9 * 86400000;
  const r = f.restart({ maxRequestsPerHour: 2000, projectTeams: "excluded=-" });
  f.bb.listFailure = true;
  await assert.rejects(() => r.bridge.reconcile());
  await r.bridge.reconcile();
  await r.bridge.outbox.drain();
  assert.ok(r.store.mirror("boundary"));
  assert.equal(r.store.mirrors().length, 20);
  await r.bridge.reconcile();
  await r.bridge.outbox.drain();
  await r.bridge.event("too-old", { type: "dispatched" });
  await r.bridge.reconcile("too-old");
  assert.equal(r.store.get("mirror_since"), start);
  assert.equal(r.store.mirrors().length, 26);
  assert.equal(f.linear.issues.size, 26);
});

test("T10 R-11 resets missing evidence on a successful admission read", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  f.bb.getErrors.set(thread.id, missing);
  await f.bridge.reconcile(thread.id);
  f.bb.time += 60000;
  f.bb.getErrors.delete(thread.id);
  assert.equal(await f.bridge.canService(f.store.mirror(thread.id)!), true);
  f.bb.getErrors.set(thread.id, missing);
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(f.store.mirror(thread.id)?.phase, "working");
  assert.equal(issue.state?.id, "started");
  f.bb.time += 60000;
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(issue.state?.id, "cancel");
});

test("T10 R-12 reopens despite an immediate transition to waiting and restart", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  thread.archivedAt = f.bb.now();
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(issue.state?.id, "complete");
  thread.archivedAt = null;
  f.bb.requests.set(thread.id, [{ id: "request", kind: "user_question", question: "Approve?" }]);
  await f.bridge.reconcile(thread.id);
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(hasWaiting(issue), true);
  assert.equal(issue.state?.id, "started");
  assert.equal(f.linear.requests.filter(request => request.vars.input?.stateId === "started" &&
    request.name === "UpdateIssue").length, 1);
});

for (const snapshot of ["invalid", "incomplete"]) {
  test(`T10 R-15 retries a fresh ${snapshot} status read and permits one close`, async () => {
    const f = setup();
    const { issue, thread } = await f.create();
    thread.archivedAt = f.bb.now();
    await f.bridge.reconcile(thread.id);
    // Complete label handling first, then target only the state operation's fresh read.
    const stateRow = f.store.one<{ id: number }>("SELECT id FROM outbox WHERE json_extract(payload_json,'$.field')='state'")!;
    f.store.run("UPDATE outbox SET next_attempt_at=? WHERE id=?", f.bb.now() + 1, stateRow.id);
    await f.bridge.outbox.drain();
    f.bb.time++;
    f.linear.once("Issue", () => Response.json(snapshot === "invalid"
      ? { errors: [{ message: "Invalid read projection" }] }
      : { data: { issue: { ...issue, state: undefined } } }));
    const first = f.linear.requests.length;
    await f.bridge.outbox.drain();
    assert.equal(f.store.one<{ status: string }>("SELECT status FROM outbox WHERE id=?", stateRow.id)?.status, "pending");
    assert.deepEqual(f.linear.requests.slice(first).map(request => request.name), ["Issue"]);
    f.bb.time += 30000;
    await f.bridge.outbox.drain();
    assert.deepEqual(f.linear.requests.slice(first, first + 3).map(request => request.name), ["Issue", "Issue", "UpdateIssue"]);
    assert.equal(issue.state?.id, "complete");
  });
}

test("T3 published lifecycle comments appear once per episode and per question across restart", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { thread } = await f.create();
  const expected: RegExp[] = [];
  const observe = async (...newComments: RegExp[]) => {
    expected.push(...newComments);
    const r = f.restart();
    for (let pass = 0; pass < 3; pass++) {
      await r.bridge.reconcile(thread.id);
      await r.bridge.outbox.drain();
      assert.equal(f.linear.comments.length, expected.length);
      f.linear.comments.forEach((comment, index) => assert.match(comment.body, expected[index]));
    }
    f.bb.time++;
  };
  for (const seq of [1, 2]) {
    f.bb.output = async () => `Idle episode ${seq}`;
    thread.status = "idle";
    f.bb.turns.set(thread.id, { seq: 2 * seq - 1, at: f.bb.now(), success: true });
    await observe(new RegExp(`координатор остановился[\\s\\S]*Idle episode ${seq}`));
    thread.status = "error";
    f.bb.turns.set(thread.id, { seq: 2 * seq, at: f.bb.now(), success: false, error: `Failure ${seq}` });
    await observe(new RegExp(`Тред упал[\\s\\S]*Failure ${seq}`));
    thread.status = "active";
    f.bb.requests.set(thread.id, [{ id: "shared", kind: "approval", question: "Shared request" },
      { id: `unique-${seq}`, kind: "approval", question: `Unique request ${seq}` }]);
    await observe(...(seq === 1 ? [/Нужен ответ[\s\S]*Shared request/] : []),
      new RegExp(`Нужен ответ[\\s\\S]*Unique request ${seq}`));
    f.bb.requests.set(thread.id, []);
    await observe();
    thread.archivedAt = f.bb.now();
    await observe(/Тред архивирован/);
    thread.archivedAt = null;
    await observe(/Тред возвращён из архива/);
  }
  thread.deletedAt = f.bb.now();
  await observe(/Тред удалён/);
});

test("T8 removing only the description end marker preserves the owner's paragraph on three reconciles", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  const control = "Owner paragraph that must survive all future updates.";
  const broken = issue.description!.replace("<!-- bb-linear-bridge:end -->", "") + "\n\n" + control;
  issue.description = broken;
  for (const branch of ["next", "later", "later"]) {
    f.bb.branch = `worktree, ветка \`${branch}\``;
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    assert.ok(issue.description!.startsWith(broken + "\n\n"));
    assert.match(issue.description!.slice(broken.length), new RegExp(`ветка \`${branch}\``));
  }
  assert.equal(f.linear.count("UpdateIssue"), 2);
});

test("T8 waiting label rename and recreation use new revisions without duplicating pending work", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  f.linear.labels = f.linear.labels.filter(label => label.id !== "wait-label");
  const { thread, issue } = await f.create();
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(f.linear.count("CreateLabel"), 1);
  thread.status = "active";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  thread.status = "idle";
  const name = "renamed waiting";
  const r = f.restart({ waitingDebounceSec: 0, waitingLabelName: name });
  f.linear.once("CreateLabel", () => new Response(null, { status: 503 }));
  const ensureRows = () => r.store.all<{ dedupe_key: string; status: string }>(
    "SELECT dedupe_key,status FROM outbox WHERE op='label.ensure' AND json_extract(payload_json,'$.name')=? ORDER BY id", name);
  for (let pass = 0; pass < 3; pass++) {
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
    if (pass === 1) f.bb.time += 30000;
  }
  const created = f.linear.labels.find(label => label.name === name);
  assert.ok(created, "the renamed waiting label was created");
  assert.ok(issue.labels?.nodes.some(label => label.id === created.id));
  assert.deepEqual(ensureRows().map(row => row.status), ["sent"]);
  assert.equal(f.linear.comments.filter(comment => comment.body.includes("координатор остановился")).length, 2);
  f.linear.labels = f.linear.labels.filter(label => label.id !== created.id);
  issue.labels = { nodes: issue.labels!.nodes.filter(label => label.id !== created.id) };
  r.bridge.clearTeamCache();
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  const recreated = f.linear.labels.find(label => label.name === name);
  assert.ok(recreated, "the removed waiting label was recreated");
  assert.ok(issue.labels?.nodes.some(label => label.id === recreated.id));
  const rows = ensureRows();
  assert.deepEqual(rows.map(row => row.status), ["sent", "sent"]);
  assert.notEqual(rows[0].dedupe_key, rows[1].dedupe_key);
});

for (const missing of ["idle event after active", "journal with saved seq"]) {
  test(`T10 starts a fresh idle grace period after restart without ${missing}`, async () => {
    const f = setup({ waitingDebounceSec: 60 });
    const { thread, issue } = await f.create();
    thread.status = "idle";
    f.bb.turns.set(thread.id, { seq: 7, at: f.bb.now(), success: true });
    await f.bridge.reconcile(thread.id);
    const previous = f.store.mirror(thread.id)!;
    assert.equal(previous.idle_turn_seq, 7);
    if (missing === "idle event after active") {
      thread.status = "active";
      await f.bridge.event(thread.id, { type: "active" });
      assert.equal(f.store.mirror(thread.id)?.last_idle_at, null);
      assert.equal(f.store.mirror(thread.id)?.idle_turn_seq, null);
      // A stale timer timestamp survived in storage. The next idle event was missed.
      f.store.run("UPDATE mirrors SET last_idle_at=? WHERE thread_id=?", previous.last_idle_at, thread.id);
      thread.status = "idle";
    } else {
      f.bb.latestTurn = async () => { throw new Error("journal unavailable"); };
    }
    f.bb.time += 120000;
    const observed = f.bb.now();
    const r = f.restart();
    const check = () => r.bridge.reconcile(thread.id).then(() => r.bridge.outbox.drain());
    await check();
    assert.equal(r.store.mirror(thread.id)?.last_idle_at, observed);
    assert.equal(hasWaiting(issue), false);
    assert.equal(f.linear.comments.length, 0);
    f.bb.time += 59999;
    await check();
    assert.equal(r.store.mirror(thread.id)?.last_idle_at, observed);
    assert.equal(hasWaiting(issue), false);
    assert.equal(f.linear.comments.length, 0);
    f.bb.time++;
    await check();
    assert.equal(hasWaiting(issue), true);
    assert.equal(f.linear.comments.filter(comment => comment.body.includes("координатор остановился")).length, 1);
  });
}

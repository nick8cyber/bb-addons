import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes/bb.ts";

test("T4 concurrent creation with lost response is confirmed by UUID after a restart", async () => {
  const f = setup();
  const { bb, bridge, linear, store } = f;
  bb.add();
  linear.lose("CreateIssue");
  await Promise.all([bridge.event("thread-a", { type: "created" }), bridge.event("thread-a", { type: "dispatched" })]);
  await bridge.outbox.drain();
  const saved = store.mirror("thread-a")!;
  assert.equal(saved.phase, "creating");
  assert.equal(linear.issues.size, 1);
  const r = f.restart();
  await r.bridge.reconcile("thread-a");
  assert.equal(linear.count("CreateIssue"), 1);
  assert.equal(r.store.mirror("thread-a")?.identifier, "GH-1");
  const create = linear.requests.find(record => record.name === "CreateIssue")?.vars.input;
  assert.equal(create.stateId, "started");
  assert.equal(create.assigneeId, "owner");
  assert.deepEqual(create.labelIds, ["mirror-label"]);
});

test("T4 racing UUID conflict is verified by reading the existing issue", async () => {
  const f = setup();
  f.bb.add();
  await f.bridge.reconcile("thread-a");
  const row = f.store.mirror("thread-a")!;
  f.linear.once("CreateIssue", () => {
    f.linear.issues.set(row.issue_id, { id: row.issue_id, identifier: "GH-8", title: "Coordinator",
      url: "", team: { id: row.team_id }, state: { id: "started" }, labels: { nodes: [] } });
    return Response.json({ errors: [{ message: "already exists" }] });
  });
  await f.bridge.outbox.drain();
  assert.equal(f.store.mirror("thread-a")?.identifier, "GH-8");
});

test("T8 controlled retry, invalid and auth responses terminate or suspend the correct rows", async () => {
  const f = setup();
  const { thread } = await f.create();
  thread.title = "Renamed";
  await f.bridge.reconcile(thread.id);
  f.linear.once("UpdateIssue", () => new Response(null, { status: 503 }));
  await f.bridge.outbox.drain();
  const row = f.store.one<{ next_attempt_at: number; status: string }>("SELECT * FROM outbox WHERE json_extract(payload_json,'$.field')='title' ORDER BY id DESC");
  assert.equal(row?.status, "pending");
  assert.equal(row?.next_attempt_at, f.bb.time + 30000);
  f.bb.time += 30000;
  f.linear.once("UpdateIssue", () => Response.json({ errors: [{ message: "invalid field" }] }));
  await f.bridge.outbox.drain();
  assert.equal(f.store.one<{ status: string }>("SELECT * FROM outbox WHERE json_extract(payload_json,'$.field')='title' ORDER BY id DESC")?.status, "failed");
  f.bb.branch = "worktree, ветка `next`";
  await f.bridge.reconcile(thread.id);
  f.linear.once("UpdateIssue", () => new Response(null, { status: 401 }));
  await f.bridge.outbox.drain();
  assert.equal(f.bridge.linear.authFailed, true);
  assert.equal(f.store.one<{ status: string }>("SELECT * FROM outbox WHERE json_extract(payload_json,'$.field')='description' ORDER BY id DESC")?.status, "pending");
});

test("T8 description write retries re-read current human text and reconcile a lost answer", async () => {
  const f = setup();
  const { issue, thread } = await f.create();
  f.bb.branch = "worktree, ветка `changed`";
  await f.bridge.reconcile(thread.id);
  issue.description = "first\n" + issue.description;
  f.linear.once("Issue", () => new Response(null, { status: 503 }));
  const writes = f.linear.count("UpdateIssue");
  await f.bridge.outbox.drain();
  assert.equal(f.linear.count("UpdateIssue"), writes);
  f.bb.time += 30000;
  issue.description = issue.description!.replace("first", "latest") + "\nmanual footer";
  f.linear.lose("UpdateIssue");
  await f.bridge.outbox.drain();
  assert.match(issue.description!, /^latest\n[\s\S]*changed[\s\S]*\nmanual footer$/);
  issue.description = issue.description!.replace("manual footer", "new footer");
  f.bb.time += 60000;
  await f.bridge.outbox.drain();
  assert.equal(f.linear.count("UpdateIssue"), writes + 1);
  assert.match(issue.description!, /new footer$/);
});

test("T8 outbox uses two parallel issue slots while preserving order within each issue", async () => {
  const f = setup();
  for (const id of ["a", "b", "c"]) await f.create(id);
  for (const thread of f.bb.threads.values()) {
    thread.title = thread.id;
    await f.bridge.reconcile(thread.id);
  }
  let active = 0, maximum = 0;
  const trace: Array<{ issue: string; field: string; phase: string }> = [];
  const original = f.bridge.linear.updateIssue.bind(f.bridge.linear);
  f.bridge.linear.updateIssue = async (issue, patch, priority) => {
    const field = Object.keys(patch)[0];
    trace.push({ issue, field, phase: "start" });
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setImmediate(resolve));
    await original(issue, patch, priority);
    active--;
    trace.push({ issue, field, phase: "done" });
  };
  await f.bridge.outbox.drain();
  assert.equal(maximum, 2);
  for (const issue of f.linear.issues.values()) {
    assert.deepEqual(trace.filter(row => row.issue === issue.id).map(row => [row.field, row.phase]),
      [["title", "start"], ["title", "done"], ["description", "start"], ["description", "done"]]);
  }
});

test("T8 restored active snapshot supersedes queued waiting label", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { thread, issue } = await f.create();
  thread.status = "idle";
  await f.bridge.reconcile(thread.id);
  thread.status = "active";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), false);
  assert.ok(f.store.one("SELECT 1 FROM outbox WHERE op='issue.update' AND status='superseded'"));
});

test("T4 missing labels are ensured once despite overlapping coordinator creation", async () => {
  const f = setup();
  f.linear.labels = [];
  f.bb.add("first");
  f.bb.add("second");
  await f.bridge.reconcile();
  f.linear.lose("CreateLabel");
  await f.bridge.outbox.drain();
  f.bb.time += 30000;
  await f.bridge.outbox.drain();
  assert.equal(f.linear.labels.length, 2);
  assert.equal(f.linear.issues.size, 2);
  for (const issue of f.linear.issues.values()) assert.equal(issue.labels?.nodes.length, 1);
});

for (const existing of [false, true]) {
  test(`T4 first create uses renamed mirror label after restart with old label present: ${existing}`, async () => {
    const f = setup();
    if (!existing) f.linear.labels = f.linear.labels.filter(label => label.id !== "mirror-label");
    const thread = f.bb.add();
    await f.bridge.reconcile(thread.id);
    const initial = f.store.mirror(thread.id)!;
    assert.equal(initial.phase, "creating");
    const create = () => f.store.one<{ attempts: number; status: string }>("SELECT attempts,status FROM outbox WHERE op='issue.create'");
    assert.deepEqual({ ...create() }, { attempts: 0, status: "pending" });
    const name = "bb: новый координатор";
    const r = f.restart({ mirrorLabelName: name });
    for (let pass = 0; pass < 4; pass++) {
      await r.bridge.reconcile();
      await r.bridge.outbox.drain();
    }
    const label = f.linear.labels.find(item => item.name === name);
    assert.ok(label);
    assert.equal(f.linear.count("CreateLabel"), 1);
    assert.equal(f.linear.count("CreateIssue"), 1);
    assert.deepEqual(f.linear.requests.find(request => request.name === "CreateIssue")?.vars.input.labelIds, [label.id]);
    assert.equal(f.linear.issues.size, 1);
    assert.deepEqual(f.linear.issues.get(initial.issue_id)?.labels?.nodes, [{ id: label.id }]);
    assert.equal(r.store.mirror(thread.id)?.phase, "working");
    assert.equal(create()?.status, "sent");
    const ensures = r.store.all<{ status: string }>("SELECT status FROM outbox WHERE op='label.ensure' ORDER BY id");
    assert.deepEqual(ensures.map(row => row.status), existing ? ["sent"] : ["superseded", "sent"]);
  });
}

for (const lost of [false, true]) {
  test(`T8 entering active drops the prior waiting label after rename, lost response: ${lost}`, async () => {
    const f = setup({ waitingDebounceSec: 0 });
    const { thread, issue } = await f.create();
    issue.labels!.nodes.push({ id: "owner-label" });
    thread.status = "idle";
    await f.bridge.reconcile(thread.id);
    if (lost) f.linear.lose("UpdateIssue");
    await f.bridge.outbox.drain();
    assert.ok(issue.labels?.nodes.some(label => label.id === "wait-label"));
    const r = f.restart({ waitingDebounceSec: 0, waitingLabelName: "bb: новое ожидание" });
    await r.bridge.reconcile(thread.id);
    assert.equal(r.store.mirror(thread.id)?.phase, "waiting");
    if (!lost) {
      await r.bridge.outbox.drain();
      const newLabel = f.linear.labels.find(label => label.name === "bb: новое ожидание");
      assert.ok(newLabel && issue.labels?.nodes.some(label => label.id === newLabel.id));
    }
    thread.status = "active";
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
    assert.equal(r.store.mirror(thread.id)?.phase, "working");
    assert.deepEqual(issue.labels?.nodes.map(label => label.id).sort(), ["mirror-label", "owner-label"]);
    assert.ok(f.linear.requests.some(request => request.name === "UpdateIssue" &&
      request.vars.input.removedLabelIds?.includes("wait-label")));
  });
}

test("T8 invalid mutation suppresses unchanged field targets across restart until the facts change", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  thread.title = "Rejected title";
  await f.bridge.reconcile(thread.id);
  f.linear.once("UpdateIssue", () => Response.json({ errors: [{ message: "invalid field" }] }));
  await f.bridge.outbox.drain();
  const titleRows = () => f.store.all("SELECT * FROM outbox WHERE json_extract(payload_json,'$.field')='title'");
  assert.equal(titleRows().length, 1);
  const r = f.restart();
  for (let pass = 0; pass < 2; pass++) {
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
  }
  assert.equal(titleRows().length, 1);
  assert.equal(issue.title, "Coordinator");
  thread.title = "Coordinator";
  await r.bridge.reconcile(thread.id);
  thread.title = "Rejected title";
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.equal(titleRows().length, 2);
  assert.equal(issue.title, "Rejected title");
});

for (const action of ["archived", "deleted", "missing"] as const) {
  test(`T4 R-4 completes saved UUID and closes on ${action} during creation`, async () => {
    const f = setup();
    const thread = f.bb.add();
    await f.bridge.reconcile(thread.id);
    const saved = f.store.mirror(thread.id)!;
    assert.equal(saved.phase, "creating");
    assert.equal(f.linear.count("CreateIssue"), 0);
    if (action === "archived") {
      thread.archivedAt = f.bb.now();
      await f.bridge.event(thread.id, { type: "archived" });
    } else {
      f.bb.threads.delete(thread.id);
      if (action === "deleted") {
        await f.bridge.event(thread.id, { type: "deleted", deletedThread: thread });
      } else {
        await f.bridge.reconcile(thread.id);
        f.bb.time += 60000;
        await f.bridge.reconcile(thread.id);
      }
    }
    const r = f.restart();
    f.linear.lose("CreateIssue");
    await r.bridge.outbox.drain();
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
    await r.bridge.reconcile(thread.id);
    assert.equal(f.linear.count("CreateIssue"), 1);
    assert.equal(f.linear.issues.get(saved.issue_id)?.state?.id, action === "archived" ? "complete" : "cancel");
    assert.equal(r.store.mirror(thread.id)?.closed_reason, action === "archived" ? "archived" : "deleted");
    assert.equal(f.linear.comments.filter(c => /Тред (архивирован|удалён)/.test(c.body)).length, 1);
  });
}

for (const stage of ["waiting", "deleted-before-move", "deleted-after-move"] as const) {
  test(`T1/T8 transfer pauses entire link and preserves queued work: ${stage}`, async () => {
    const f = setup({ defaultTeamKey: "", projectTeams: "project-a=GH", waitingDebounceSec: 0 });
    const { issue, thread } = await f.create();
    const gone = stage !== "waiting";
    thread.status = "idle";
    if (gone) {
      await f.bridge.reconcile(thread.id);
      await f.bridge.outbox.drain();
    } else {
      thread.title = "Renamed";
      f.bb.branch = "worktree, ветка `new`";
      await f.bridge.event(thread.id, { type: "idle", assistant: "Owner-only excerpt" });
    }
    const removeThread = async () => {
      f.bb.threads.delete(thread.id);
      await f.bridge.event(thread.id, { type: "deleted", deletedThread: thread });
    };
    if (stage === "deleted-before-move") await removeThread();
    const before = f.linear.requests.length;
    const mutations = () => f.linear.requests.slice(before).filter(request => /^(Create|Update|React)/.test(request.name));
    const team = issue.team;
    const identifier = issue.identifier;
    issue.team = { id: "other-team" };
    issue.identifier = "OTHER-99";
    if (stage === "deleted-after-move") await removeThread();
    const r = gone ? f.restart() : f;
    if (stage === "deleted-before-move") {
      await r.bridge.outbox.drain();
      assert.deepEqual(mutations(), []);
    }
    if (gone) await r.bridge.reconcile();
    await r.bridge.outbox.drain();
    assert.deepEqual(mutations(), []);
    assert.equal(r.store.mirror(thread.id)?.eligibility, "unknown");
    assert.equal(!!r.store.one("SELECT 1 FROM outbox WHERE status='pending'"), stage !== "deleted-after-move");

    issue.team = team;
    issue.identifier = identifier;
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
    if (gone) {
      assert.equal(issue.state?.id, "cancel");
      assert.ok(!issue.labels?.nodes.some(label => label.id === "wait-label"));
      assert.equal(f.linear.comments.filter(comment => comment.body.includes("Тред удалён")).length, 1);
    } else {
      assert.equal(issue.title, "Renamed");
      assert.match(issue.description!, /ветка .new./);
      assert.ok(issue.labels?.nodes.some(label => label.id === "wait-label"));
      assert.equal(f.linear.comments.filter(comment => comment.body.includes("Owner-only excerpt")).length, 1);
    }
    await r.bridge.reconcile(thread.id);
    const recovered = mutations().length;
    await r.bridge.outbox.drain();
    assert.equal(mutations().length, recovered);
  });
}

for (const op of ["comment.create", "reaction.create", "label.ensure"] as const) {
  test(`T8 ${op} independently checks the target team at dispatch`, async () => {
    const f = setup({ waitingDebounceSec: 0 });
    const { thread, issue, mirror } = await f.create();
    if (op === "comment.create") {
      // Start with the target label already applied so the comment is at the head of the queue.
      issue.labels!.nodes.push({ id: "wait-label" });
      thread.status = "idle";
      await f.bridge.event(thread.id, { type: "idle", assistant: "Owner-only excerpt" });
    } else if (op === "reaction.create") {
      f.bb.time++;
      f.linear.add(issue, "owner-message");
      await f.inbound.poll();
      await f.inbound.deliver();
      assert.equal(f.bb.sends.length, 1);
    } else {
      f.bridge.sink.label(mirror, "bb: ждёт меня", "#F2994A", f.bb.time);
      f.linear.labels = f.linear.labels.filter(label => label.id !== "wait-label");
    }
    const head = () => f.store.one<{ op: string }>("SELECT op FROM outbox WHERE status='pending' ORDER BY id")?.op;
    assert.equal(head(), op);
    const mutation = { "comment.create": "CreateComment", "reaction.create": "React", "label.ensure": "CreateLabel" }[op];
    issue.team = { id: "other-team" };
    await f.bridge.outbox.drain();
    assert.equal(f.linear.count(mutation), 0);
    assert.equal(head(), op);
    issue.team = { id: "team" };
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    assert.equal(f.linear.count(mutation), 1);
  });
}

test("T8 a transient team read before a reaction does not spend the reaction attempt", async () => {
  const f = setup();
  const { issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "owner-message");
  await f.inbound.poll();
  await f.inbound.deliver();
  f.linear.once("Issue", () => new Response(null, { status: 503 }));
  await f.bridge.outbox.drain();
  const row = () => f.store.one<{ attempts: number; status: string }>(
    "SELECT attempts,status FROM outbox WHERE op='reaction.create'")!;
  assert.deepEqual({ ...row() }, { attempts: 0, status: "pending" });
  assert.equal(f.linear.count("React"), 0);
  f.bb.time += 30000;
  await f.bridge.outbox.drain();
  assert.equal(row().status, "sent");
  assert.deepEqual(f.linear.reactions, [{ commentId: "owner-message", emoji: "👀" }]);
});

test("T4 retry retains the mirror label resolved for the first creation attempt", async () => {
  const f = setup();
  const thread = f.bb.add();
  await f.bridge.reconcile(thread.id);
  const name = "bb: новый координатор";
  f.linear.labels.push({ id: "new-mirror-label", name, team: null });
  const r = f.restart({ mirrorLabelName: name });
  f.linear.once("Labels", () => new Response(null, { status: 503 }));
  await r.bridge.outbox.drain();
  assert.equal(f.linear.count("CreateIssue"), 0);
  assert.equal(r.store.one<{ attempts: number }>("SELECT attempts FROM outbox WHERE op='issue.create'")?.attempts, 0);
  f.bb.time += 30000;
  f.linear.once("CreateIssue", () => new Response(null, { status: 503 }));
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();

  f.bb.time += 30000;
  const restarted = r.restart();
  await restarted.bridge.reconcile(thread.id);
  await restarted.bridge.outbox.drain();
  const creates = f.linear.requests.filter(request => request.name === "CreateIssue");
  assert.deepEqual(creates.map(request => request.vars.input.labelIds), [["new-mirror-label"], ["new-mirror-label"]]);
  assert.deepEqual([...f.linear.issues.values()][0].labels?.nodes, [{ id: "new-mirror-label" }]);
});

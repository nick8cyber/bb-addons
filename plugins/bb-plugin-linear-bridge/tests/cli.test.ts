import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes/bb.ts";
import type { Fixture } from "./fakes/bb.ts";
import type { Issue } from "../src/linear-client.ts";
import { endMarker, startMarker } from "../src/format.ts";

async function run(fixture: Fixture, ...argv: string[]) {
  const result = await fixture.command.run([...argv, "--json"], { threadId: "thread-a" });
  return { status: result.exitCode, ...JSON.parse(result.stdout!) };
}

test("T11 off and dry-run isolate SQLite, Linear, BB messages and bindings", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { thread, issue } = await f.create("thread-a", { status: "idle" });
  f.bb.time++;
  f.linear.add(issue, "pending-owner");
  await f.inbound.poll();
  thread.title = "In queue";
  await f.bridge.reconcile(thread.id);
  const tables = ["mirrors", "outbox", "comment_scan", "inbound_comments", "transitions"];
  const snapshot = () => tables.map(table => f.store.all(`SELECT * FROM main.${table}`));
  const live = snapshot();
  const off = f.restart({ mode: "off" });
  assert.equal((await run(off, "sync")).error.code, "mode-off");
  assert.deepEqual(snapshot(), live);
  const dry = f.restart({ mode: "dry-run", waitingDebounceSec: 0 });
  const logsBefore = f.linear.requests.length, bindBefore = f.bb.binds.length;
  thread.archivedAt = f.bb.now();
  f.bb.add("thread-new", { status: "idle" });
  assert.equal((await run(dry, "sync")).ok, true);
  assert.equal(dry.store.mirror(thread.id)?.phase, "closed");
  assert.match(dry.store.mirror("thread-new")!.identifier!, /^DRY-/);
  assert.deepEqual(snapshot(), live);
  assert.equal(f.bb.binds.length, bindBefore);
  assert.equal(f.bb.sends.length, 0);
  assert.ok(f.linear.requests.slice(logsBefore).every(request => !/^(?:Update|Create|React)/.test(request.name)));
  const resumed = dry.restart({ waitingDebounceSec: 0 });
  await run(resumed, "sync");
  assert.equal(issue.state!.id, "complete");
  assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), false);
  assert.equal(f.linear.issues.size, 2);
  await run(resumed, "sync");
  assert.equal(f.linear.issues.size, 2);
});

test("T11 status stays local, doctor reports settings hazards, malformed commands return JSON errors", async () => {
  const f = setup({ projectTeams: "broken" });
  await f.create();
  const requests = f.linear.requests.length;
  assert.equal((await run(f, "status")).ok, true);
  assert.equal(f.linear.requests.length, requests);
  f.bb.values = { threadMovesStatus: true, prTransitions: true, agentWrites: "comment" };
  const diagnostics = await run(f, "doctor");
  for (const code of ["linear-plugin-thread-moves", "linear-plugin-pr-transitions", "linear-agent-writes", "project-teams-parse:1"]) {
    assert.ok(diagnostics.checks.some((check: { code: string }) => check.code === code));
  }
  assert.equal((await run(f, "unlink", "a", "extra")).error.code, "invalid-arguments");
  assert.equal((await run(f, "bad")).error.code, "unknown-command");
});

test("T11 link validates task, configured team, unique association and admission even with force", async () => {
  const f = setup();
  const { issue } = await f.create();
  const other = { ...issue, id: "another-issue", identifier: "GH-88", team: { id: "other-team" } };
  const free = { ...issue, id: "free-issue", identifier: "GH-89" };
  f.linear.issues.set(other.id, other);
  f.linear.issues.set(free.id, free);
  f.bb.add("new");
  f.bb.add("child", { parentThreadId: "thread-a" });
  f.bb.add("archived", { archivedAt: f.bb.now() });
  assert.equal((await run(f, "link", "missing", "GH-1")).error.code, "not-found");
  assert.equal((await run(f, "link", "new", "GH-99")).error.code, "not-found");
  assert.equal((await run(f, "link", "new", "GH-88", "--force")).error.code, "team-mismatch");
  assert.equal((await run(f, "link", "new", "GH-1", "--force", "--take-state")).error.code, "issue-taken");
  assert.equal((await run(f, "link", "child", "GH-89", "--force")).error.code, "not-coordinator");
  assert.equal((await run(f, "link", "archived", "GH-89", "--force")).error.code, "not-coordinator");
  assert.equal((await run(f, "link", "thread-a", "GH-89")).error.code, "already-linked");
});

test("T11 force and unlink remove the older label without reusing its generation", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { issue, thread, mirror } = await f.create("thread-a", { status: "idle" });
  const next: Issue = { ...issue, id: "other", identifier: "GH-2", labels: { nodes: [] } };
  f.linear.issues.set(next.id, next);
  thread.title = "Pending name";
  await f.bridge.reconcile(thread.id);
  assert.equal((await run(f, "link", thread.id, "GH-2", "--force")).ok, true);
  const newLink = f.store.mirror(thread.id)!;
  assert.notEqual(newLink.link_id, mirror.link_id);
  assert.equal(next.labels?.nodes.some(label => label.id === "mirror-label"), true);
  assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), false);
  assert.ok(f.store.one("SELECT 1 FROM outbox WHERE link_id=? AND status='superseded'", mirror.link_id));
  assert.equal((await run(f, "link", thread.id, "GH-2")).ok, true);
  assert.equal(f.store.mirror(thread.id)?.link_id, newLink.link_id);
  assert.equal((await run(f, "unlink", thread.id)).ok, true);
  assert.deepEqual(f.bb.binds.at(-1), { threadId: thread.id, issueId: null });
  assert.equal(next.labels?.nodes.some(label => label.id === "wait-label"), false);
  await f.bridge.reconcile(thread.id);
  assert.equal(f.store.mirror(thread.id)?.phase, "unlinked");
  assert.equal(f.linear.count("CreateIssue"), 1);
});

test("T11 reused issue cancels delayed cleanup and creates new field operations", async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const { issue, thread, mirror } = await f.create("thread-a", { status: "idle" });
  await f.bridge.unlink(thread.id);
  assert.ok(f.store.one("SELECT 1 FROM outbox WHERE terminal_cleanup=1 AND status='pending'"));
  f.bb.add("thread-b", { title: "Next coordinator", status: "idle" });
  await f.bridge.link("thread-b", issue.identifier, false, false);
  await f.bridge.outbox.drain();
  assert.equal(issue.title, "Next coordinator");
  assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), true);
  assert.ok(f.store.one("SELECT 1 FROM outbox WHERE link_id=? AND terminal_cleanup=1 AND status='superseded'", mirror.link_id));
});

test("T10/T11 take-state preserves cursor and allows the next lifecycle change", async () => {
  const f = setup();
  const { thread, mirror, issue } = await f.create();
  f.bb.time++;
  f.linear.add(issue, "saved");
  await f.inbound.poll();
  const cursor = f.store.mirror(thread.id)?.inbound_scanned_through;
  issue.state = { id: "manual" };
  await f.bridge.reconcile(thread.id);
  assert.equal(f.store.mirror(thread.id)?.state_managed, 0);
  assert.equal((await run(f, "link", thread.id, issue.identifier, "--take-state")).ok, true);
  const restored = f.store.mirror(thread.id)!;
  assert.equal(restored.link_id, mirror.link_id);
  assert.equal(restored.inbound_scanned_through, cursor);
  assert.ok(f.store.one("SELECT 1 FROM inbound_comments WHERE comment_id='saved' AND status='pending'"));
  thread.archivedAt = f.bb.now();
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.equal(issue.state?.id, "complete");
});

test("T1 CLI link rejects excluded projects and every non-coordinator under all flag combinations", async () => {
  const f = setup({ projectTeams: "project-a=GH,excluded=-", defaultTeamKey: "" });
  const { issue: original } = await f.create("original");
  const issue = { ...original, id: "free-for-link", identifier: "GH-67" };
  f.linear.issues.set(issue.id, issue);
  const rejected = [
    { id: "outside", extra: { projectId: "outside-map" }, code: "project-out-of-scope" },
    { id: "excluded", extra: { projectId: "excluded" }, code: "project-out-of-scope" },
    { id: "child", extra: { parentThreadId: "original" }, code: "not-coordinator" },
    { id: "archived", extra: { archivedAt: f.bb.now() }, code: "not-coordinator" },
    { id: "deleted", extra: { deletedAt: f.bb.now() }, code: "not-coordinator" },
    ...["executor", "auditor", "release-auditor", "helper", "architect", "researcher", "none"].map(role => ({ id: role, role, code: "not-coordinator" })),
    { id: "unknown", role: null, code: "eligibility-unknown" },
  ];
  const requests = f.linear.requests.length, bindCount = f.bb.binds.length;
  for (const candidate of rejected) {
    f.bb.add(candidate.id, "extra" in candidate ? candidate.extra : undefined);
    if (candidate.role !== undefined) f.bb.roles.set(candidate.id, candidate.role);
    for (const flags of [[], ["--force"], ["--take-state"], ["--force", "--take-state"]]) {
      assert.equal((await run(f, "link", candidate.id, issue.identifier, ...flags)).error?.code, candidate.code,
        candidate.id + " " + flags.join(" "));
    }
  }
  assert.equal(f.store.mirrors().length, 1);
  assert.equal(f.linear.requests.length, requests);
  assert.equal(f.bb.binds.length, bindCount);
});

test("T10/T11 rebind from A to B projects a new brief and closes at identical revisions", async () => {
  const f = setup();
  const threadA = f.bb.add("thread-a", { title: "Coordinator A" });
  const threadB = f.bb.add("thread-b", { title: "Coordinator B" });
  f.bb.briefs.set(threadA.id, "First from coordinator A");
  f.bb.briefs.set(threadB.id, "First from coordinator B");
  const issue: Issue = { id: "manual", identifier: "GH-31", url: "", title: "Operator title",
    description: `Human prose\n\n${startMarker}\nold\n${endMarker}`, team: { id: "team" }, state: { id: "started" },
    labels: { nodes: [{ id: "mirror-label" }] } };
  f.linear.issues.set(issue.id, issue);
  const closed = async (id: string) => {
    f.bb.threads.get(id)!.archivedAt = f.bb.now();
    await f.bridge.reconcile(id);
    await f.bridge.outbox.drain();
    assert.equal(issue.state?.id, "complete");
    return f.store.mirror(id)!;
  };
  assert.equal((await run(f, "link", threadA.id, issue.identifier)).ok, true);
  assert.equal((await run(f, "sync", threadA.id, "--refresh-description")).ok, true);
  assert.match(issue.description!, /First from coordinator A/);
  const a = await closed(threadA.id);
  await f.bridge.unlink(threadA.id);
  issue.title = "Repurposed by owner";
  issue.state = { id: "started" };
  assert.equal((await run(f, "link", threadB.id, issue.identifier)).ok, true);
  assert.match(issue.description!, /^Human prose[\s\S]*First from coordinator B/);
  assert.doesNotMatch(issue.description!, /First from coordinator A/);
  const b = await closed(threadB.id);
  assert.equal(a.issue_id, b.issue_id);
  assert.notEqual(a.link_id, b.link_id);
  assert.equal(a.write_seq, b.write_seq);
  assert.equal(a.phase_seq, b.phase_seq);
  for (const field of ["title", "description", "state"]) {
    assert.equal(f.store.all("SELECT id FROM outbox WHERE link_id IN (?,?) AND status='sent' AND json_extract(payload_json,'$.field')=?",
      a.link_id, b.link_id, field).length, 2);
  }
  assert.deepEqual(f.linear.requests.filter(r => r.name === "UpdateIssue" && r.vars.input.title)
    .map(r => r.vars.input.title), ["Coordinator A", "Coordinator B"]);
  assert.equal(f.linear.requests.filter(r => r.name === "UpdateIssue" && r.vars.input.stateId === "complete").length, 2);
  const r = f.restart();
  await r.bridge.reconcile(threadB.id);
  await r.bridge.outbox.drain();
  assert.equal(r.store.mirror(threadB.id)?.link_id, b.link_id);
  assert.equal(f.linear.requests.filter(r => r.name === "UpdateIssue" && r.vars.input.stateId === "complete").length, 2);
});

for (const persistedOrder of [false, true]) {
  test(`T8 waiting manual link resolves missing label prerequisites with legacy order=${persistedOrder}`, async () => {
    const f = setup({ waitingDebounceSec: 0 });
    f.linear.labels = [];
    const thread = f.bb.add("incoming", { status: "idle" });
    const issue: Issue = { id: "manual", identifier: "GH-27", url: "", title: "Coordinator",
      team: { id: "team" }, state: { id: "started" }, labels: { nodes: [] } };
    f.linear.issues.set(issue.id, issue);
    await f.bridge.link(thread.id, issue.identifier, false, false);
    const queued = f.store.all<{ id: number; op: string }>("SELECT id,op FROM outbox ORDER BY id");
    if (persistedOrder) f.store.run("UPDATE outbox SET id=id+100 WHERE op='label.ensure'");
    else assert.equal(queued[0]?.op, "label.ensure");
    const r = f.restart();
    await r.bridge.outbox.drain();
    assert.equal(r.store.all("SELECT id FROM outbox WHERE status='pending'").length, 0);
    const requests = f.linear.requests.filter(r => r.name === "CreateLabel" || r.name === "UpdateIssue");
    assert.deepEqual(requests.map(r => r.name), ["CreateLabel", "UpdateIssue", "CreateLabel", "UpdateIssue"]);
    for (const label of f.linear.labels) assert.ok(issue.labels?.nodes.some(node => node.id === label.id));
  });
}

for (const [status, code] of [[401, "auth-failed"], [503, "linear-unavailable"], [429, "budget-low"]] as const) {
  test(`T11 doctor reports ${code} for viewer HTTP ${status}`, async () => {
    const f = setup();
    f.linear.once("Viewer", () => new Response(null, { status }));
    const doctor = await run(f, "doctor");
    const relevant = doctor.checks.filter((entry: { code: string }) =>
      ["auth-failed", "linear-unavailable", "budget-low"].includes(entry.code));
    assert.deepEqual(relevant.map((entry: { code: string }) => entry.code), [code]);
  });
}

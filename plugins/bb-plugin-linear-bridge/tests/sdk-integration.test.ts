import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { interaction, sdkPort } from "../src/bb-port.ts";
import { endMarker, startMarker } from "../src/format.ts";
import { setup } from "./fakes/bb.ts";

type Sdk = BbPluginApi["sdk"];
type Request = Awaited<ReturnType<Sdk["threads"]["interactions"]["get"]>>;
const requestBase = {
  status: "pending", threadId: "thread-a", turnId: "turn", createdAt: 1, resolvedAt: null, statusReason: null, resolution: null,
  providerId: "provider", providerRequestId: "provider-request", providerThreadId: "provider-thread",
} as const;

test("T3/T10 raw SDK list and event publish one comment per request across restart", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  const question = (id: string, ...prompts: string[]) => ({
    ...requestBase, id, payload: { kind: "user_question",
      questions: prompts.map(prompt => ({ id: prompt, prompt, required: true, multiSelect: false, allowFreeText: true })) },
  } satisfies Request);
  const first = question("first", "First prompt", "One more prompt");
  const second = { ...question("second", "Second prompt"), status: "resolving" } as const;
  const resolved = { ...question("resolved", "Already answered"), status: "resolved" } as const;
  let listed: Request[] | undefined = [second, first, resolved];
  const port = sdkPort({ threads: { interactions: { async list() {
    if (!listed) throw new Error("snapshot unavailable");
    return listed;
  } } } } as unknown as Sdk);
  f.bb.interactions = port.interactions;
  f.bb.work = 1;
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  assert.ok(issue.labels?.nodes.some(label => label.id === "wait-label"));
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  listed = undefined;
  await r.bridge.event(thread.id, { type: "interaction", interaction: interaction(first) });
  await r.bridge.outbox.drain();
  assert.equal(r.store.mirror(thread.id)?.waiting_reason, "interaction");
  const bodies = f.linear.comments.map(comment => comment.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /user_question[\s\S]*First prompt\nOne more prompt/);
  assert.match(bodies[1], /user_question[\s\S]*Second prompt/);
  listed = [];
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.ok(!issue.labels?.nodes.some(label => label.id === "wait-label"));
});

test("T4/T8 missed first dispatch uses paginated SDK journal through restart and description refresh", async () => {
  const f = setup();
  const thread = f.bb.add();
  const reads: string[] = [];
  let unavailable = true;
  let branch = "original";
  const first = "First request api-key=fixture-first-secret, keep=this-tail\nretain metadata";
  const second = "Second request must stay out";
  const port = sdkPort({
    threads: { events: { async list({ afterSeq }: { afterSeq: string }) {
      reads.push(afterSeq);
      const requested = (seq: number, initiator: string, text: string) => ({
        type: "client/turn/requested", seq, data: { initiator, input: [{ type: "text", text }] },
      });
      if (afterSeq === "0") return Array.from({ length: 20 }, (_, i) => requested(i + 1, "system", "system entry"));
      if (unavailable) throw new Error("page failed");
      return [requested(21, "user", first), requested(22, "user", second)];
    } } },
    environments: { async get() { return { isWorktree: true, branchName: branch, baseBranch: "main" }; } },
  } as unknown as Sdk);
  f.bb.firstBrief = port.firstBrief;
  f.bb.environment = () => port.environment("environment-a");
  await f.bridge.event(thread.id, { type: "dispatched" });
  assert.equal(f.store.mirror(thread.id), undefined);
  const r = f.restart();
  unavailable = false;
  await r.bridge.reconcile(thread.id);
  await r.bridge.outbox.drain();
  assert.deepEqual(reads, ["0", "20", "0", "20"]);
  const issue = [...f.linear.issues.values()][0];
  assert.match(issue.description!, /First request api-key=\[скрыто\], keep=this-tail\n> retain metadata/);
  assert.match(issue.description!, /original/);
  branch = "renamed";
  const restarted = r.restart();
  const refreshed = await restarted.command.run(["sync", thread.id, "--refresh-description", "--json"], { threadId: thread.id });
  assert.equal(refreshed.exitCode, 0);
  assert.match(issue.description!, /renamed/);
  assert.match(issue.description!, /First request/);
  assert.doesNotMatch(issue.description!, /Second request|fixture-first-secret/);
  assert.equal(f.linear.count("CreateIssue"), 1);
});

test("T8 outbox masks whole quoted credentials, journal error.message and approval arguments", async () => {
  const f = setup({ waitingDebounceSec: 0, briefMaxChars: 200, defaultTeamKey: "GH" });
  const thread = f.bb.add();
  const quoted = [
    'Authorization: "demo" private-fragment',
    '"apiKey":',
    "split-value-fragment",
    String.raw`X-API-Key: "top exposed-fragment Bearer interior Authorization: nested value" & apiKey='one \'escaped tail-fragment', keep=ok`,
    "public continuation",
  ].join("\n");
  f.bb.briefs.set(thread.id, quoted);
  const port = sdkPort({ threads: {
    events: { async list() { return [{ type: "turn/completed", seq: 5, createdAt: f.bb.now(),
      data: { status: "error", error: { message: "provider failed " + quoted } } }]; } },
    interactions: { async list() {
      if (thread.status === "error") return [];
      return [{
        ...requestBase, id: "approval",
        payload: { kind: "approval", availableDecisions: ["deny"], reason: "hidden approval details",
          subject: { kind: "command", itemId: "command", command: "unmarked tool argument", actions: [],
            cwd: null, sessionGrant: null } },
      } satisfies Request];
    } },
  } } as unknown as Sdk);
  f.bb.latestTurn = port.latestTurn;
  f.bb.interactions = port.interactions;
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  thread.status = "error";
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  f.bridge.warn("test diagnostic " + quoted);
  f.linear.once("Viewer", () => Response.json({ errors: [{ message: quoted }] }, { status: 401 }));
  const cli = await f.command.run(["doctor", "--json"], { threadId: thread.id });
  const payloads = f.store.all<{ payload_json: string }>("SELECT payload_json FROM outbox").map(r => JSON.parse(r.payload_json));
  assert.match(payloads.find(p => p.body?.includes("Нужен ответ"))?.body ?? "", /approval/);
  const saved = f.store.mirror(thread.id)?.first_brief ?? "";
  const issue = [...f.linear.issues.values()][0];
  const failed = f.linear.comments.find(comment => comment.body.includes("Тред упал"));
  for (const output of [saved, issue.description ?? "", payloads.find(p => p.description)?.description,
    payloads.find(p => p.body?.includes("Тред упал"))?.body, failed?.body ?? ""]) {
    assert.match(output, /Authorization: \[скрыто\]/);
    assert.match(output, /"apiKey":\n(?:> )?\[скрыто\]/);
    assert.match(output, /X-API-Key: \[скрыто\] & apiKey=\[скрыто\], keep=ok\n(?:> )?public continuation/);
  }
  assert.match(cli.stdout!, /auth-failed/);
  const sqlite = JSON.stringify(["mirrors", "outbox", "kv", "bridge_comments", "transitions"]
    .map(table => f.store.all(`SELECT * FROM ${table}`)));
  for (const output of [sqlite, JSON.stringify(f.linear.issues.get(issue.id)), JSON.stringify(f.linear.comments),
    f.bb.logs.join("\n"), cli.stdout!]) {
    assert.doesNotMatch(output, /private-fragment|split-value-fragment|exposed-fragment|interior|nested value|tail-fragment|unmarked tool argument|hidden approval details/);
  }
  assert.ok(f.linear.comments.some(comment => comment.body.includes("provider failed")));
});

test("T8 four reconciles keep one description block with markers in every interpolated field", async () => {
  const markers = `${endMarker} ${startMarker}`;
  const f = setup({ forwardSkipPrefix: markers });
  const thread = f.bb.add("thread-a", { title: markers });
  f.bb.projectName = markers;
  f.bb.branch = markers;
  f.bb.briefs.set(thread.id, markers + " first brief");
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  const issue = [...f.linear.issues.values()][0];
  issue.description = "Human text\n\n" + issue.description;
  for (let count = 0; count < 4; count++) {
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
  }
  assert.equal(issue.description!.split(startMarker).length - 1, 1);
  assert.equal(issue.description!.split(endMarker).length - 1, 1);
  assert.equal(issue.description!.match(/first brief/g)?.length, 1);
  assert.match(issue.description!, /^Human text\n\n/);
  assert.equal(f.linear.count("UpdateIssue"), 0);
});

test("T8 missed SDK failure publishes redacted error.message from the journal", async () => {
  const f = setup();
  const { thread } = await f.create();
  const port = sdkPort({ threads: { events: { async list() {
    return [{ type: "turn/completed", seq: 4, createdAt: f.bb.now(),
      data: { status: "error", error: { message: "provider crashed\nAuthorization: Basic fixture-basic\nretry permitted" } } }];
  } } } } as unknown as Sdk);
  f.bb.latestTurn = port.latestTurn;
  thread.status = "error";
  const r = f.restart();
  await r.bridge.reconcile(thread.id);
  const queued = r.store.one<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE op='comment.create'")!;
  const expected = /provider crashed\nAuthorization: \[скрыто\]\nretry permitted/;
  assert.match(JSON.parse(queued.payload_json).body, expected);
  await r.bridge.outbox.drain();
  assert.match(f.linear.comments[0]!.body, expected);
  assert.doesNotMatch(f.linear.comments[0]!.body, /fixture-basic/);
});

const credentialCases = [
  ['apiKey="line-one\n\nprivate-tail"\npublic', ["line-one", "private-tail"], ["public"]],
  ['apiKey=demo&api_key="head\nprivate-tail"\npublic', ["demo", "head", "private-tail"], ["public"]],
  ["apiKey=demo&keep=ok", ["demo"], ["keep=ok"]],
  ['X-API-Key: "a b", keep=yes', ["a b"], ["keep=yes"]],
  ['apiKey="line-one\nline-two"\npublic', ["line-one", "line-two"], ["public"]],
  [String.raw`clientSecret='head \'escaped tail'; keep=ok`, ["head", "escaped", "tail"], ["keep=ok"]],
  ["password:\r\n  fragment-one; keep=ok", ["fragment-one"], ["keep=ok"]],
] as const;

for (const [index, [input, secrets, publicFields]] of credentialCases.entries()) {
  test(`T8 quoted and bare parameter case ${index + 1} stays clean in SQLite and Linear across restart`, async () => {
    const f = setup({ waitingDebounceSec: 0 });
    const thread = f.bb.add();
    f.bb.briefs.set(thread.id, input);
    await f.bridge.event(thread.id, { type: "dispatched" });
    const payload = (op: string) => JSON.parse(f.store.one<{ payload_json: string }>(
      "SELECT payload_json FROM outbox WHERE op=?", op)!.payload_json);
    const check = (text: string) => {
      assert.match(text, /\[скрыто\]/);
      for (const secret of secrets) assert.ok(!text.includes(secret), `found secret fragment ${secret}`);
      for (const field of publicFields) assert.ok(text.includes(field), `missing public field ${field}`);
    };
    check(f.store.mirror(thread.id)!.first_brief!);
    check(payload("issue.create").description);
    assert.equal(f.linear.count("CreateIssue"), 0);

    const r = f.restart();
    await r.bridge.reconcile(thread.id);
    await r.bridge.outbox.drain();
    thread.status = "idle";
    await r.bridge.event(thread.id, { type: "idle", assistant: input });
    check(payload("comment.create").body);
    await r.bridge.outbox.drain();
    const issue = [...f.linear.issues.values()][0];
    check(issue.description!);
    check(f.linear.comments[0].body);
    assert.equal(f.linear.count("CreateIssue"), 1);
    assert.equal(f.linear.count("CreateComment"), 1);
  });
}

test("T8 issue creation masks PEM after a parameter and complete multiline quoted values", async () => {
  const f = setup();
  const thread = f.bb.add();
  const begin = "-----BEGIN " + "PRIVATE KEY-----";
  const end = "-----END " + "PRIVATE KEY-----";
  f.bb.briefs.set(thread.id, [
    "apiKey=" + begin, "fixture-pem-body", end,
    'X-API-Key: "fixture-quoted-head', 'fixture-quoted-tail", keep=yes',
    "", '"secret":', "", '"fixture-block-head', 'fixture-block-tail"', "", "public paragraph",
  ].join("\n"));
  await f.bridge.reconcile(thread.id);
  await f.bridge.outbox.drain();
  const saved = f.store.mirror(thread.id)?.first_brief;
  const queued = f.store.one<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE op='issue.create'")!;
  const description = [...f.linear.issues.values()][0].description;
  for (const payload of [saved, JSON.parse(queued.payload_json).description, description]) {
    assert.match(payload, /apiKey=\[скрыто\]/);
    assert.match(payload, /X-API-Key: \[скрыто\]/);
    assert.match(payload, /keep=yes[\s\S]*public paragraph/);
    assert.doesNotMatch(payload, /fixture-(?:pem|quoted|block)|BEGIN|END/);
  }
  assert.equal(f.linear.count("CreateIssue"), 1);
});

for (const source of ["lastAssistantText", "threads.output"]) {
  test(`T8 masks full assistant credentials across the clip boundary via ${source}`, async () => {
    const f = setup({ waitingDebounceSec: 0, commentMaxChars: 360 });
    const { thread } = await f.create();
    const begin = "-----BEGIN " + "PRIVATE KEY-----";
    const end = "-----END " + "PRIVATE KEY-----";
    const output = `Assistant excerpt\n${begin}\nfixture-boundary-fragment\n${"x".repeat(480)}\n${end}\nPublic tail`;
    let reads = 0;
    const port = sdkPort({ threads: { async output() { reads++; return { output }; } } } as unknown as Sdk);
    f.bb.output = () => port.output(thread.id);
    thread.status = "idle";
    if (source === "lastAssistantText") await f.bridge.event(thread.id, { type: "idle", assistant: output });
    else await f.bridge.reconcile(thread.id);
    const queued = f.store.one<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE op='comment.create'")!;
    await f.bridge.outbox.drain();
    assert.equal(reads, source === "threads.output" ? 1 : 0);
    assert.equal(f.linear.comments.length, 1);
    for (const body of [JSON.parse(queued.payload_json).body, f.linear.comments[0].body]) {
      assert.match(body, /Assistant excerpt\n> \[скрыто\]\n> Public tail/);
      assert.doesNotMatch(body, /fixture-boundary|BEGIN|END|x{16}/);
      assert.ok(body.length <= 360);
    }
  });
}

test("T10 SDK list accepts wrappers and nested payloads, and malformed rows preserve pending wait", async () => {
  const f = setup();
  const { thread, issue } = await f.create();
  let snapshot: unknown;
  const port = sdkPort({ threads: { interactions: { async list() { return snapshot; } } } } as unknown as Sdk);
  f.bb.interactions = port.interactions;
  const check = () => f.bridge.reconcile(thread.id).then(() => f.bridge.outbox.drain());
  const waiting = () => issue.labels?.nodes.some(label => label.id === "wait-label");

  snapshot = [{ id: "flat", kind: "approval", question: "Flat request" }];
  await check();
  assert.equal(waiting(), true);
  snapshot = { interactions: [{ id: "nested", payload: { kind: "user_question", questions: [{ prompt: "Nested prompt" }] } }] };
  await check();
  assert.equal(waiting(), true);
  assert.deepEqual(f.linear.comments.map(comment => comment.body.split("\n\n")[1]), ["Flat request", "Nested prompt"]);
  for (const malformed of [[{}], { interactions: [{}] }, { interactions: null },
    [{}, { id: "old", kind: "approval", status: "resolved" }],
    [{ id: "unknown", kind: "approval", status: "unexpected" }]]) {
    snapshot = malformed;
    await check();
    assert.equal(waiting(), true);
    assert.equal(f.store.mirror(thread.id)?.waiting_reason, "interaction");
  }
  snapshot = { interactions: [{ id: "stopped", kind: "approval", status: "interrupted" }] };
  await check();
  assert.equal(waiting(), false);
  assert.equal(f.linear.comments.length, 2);
});

for (const { configured, appUrl, expected } of [
  { configured: "https://configured.example.test/bb/", appUrl: "https://app.example.test",
    expected: "[Coordinator](<https://configured.example.test/bb/projects/project-a/threads/thread-a>)" },
  { configured: "", appUrl: "https://app.example.test/subpath/",
    expected: "[Coordinator](<https://app.example.test/subpath/projects/project-a/threads/thread-a>)" },
  { configured: "", appUrl: null, expected: "`bb thread show thread-a`" },
]) {
  test(`T8 published description clips the first brief and links via ${expected}`, async () => {
    const max = 80;
    const suffix = "…(усечено, полностью в треде)";
    const expectedBrief = "🙂".repeat(max - Array.from(suffix).length) + suffix;
    const f = setup({ threadLinkBaseUrl: configured, briefMaxChars: max }, undefined, undefined, undefined, appUrl);
    const thread = f.bb.add();
    f.bb.briefs.set(thread.id, "🙂".repeat(max) + "beyond-limit");
    const port = sdkPort({ environments: { async get() {
      return { isWorktree: true, branchName: "/synthetic/local/branch", baseBranch: "/synthetic/local/base" };
    } } } as unknown as Sdk);
    f.bb.environment = () => port.environment("environment-a");
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    const description = [...f.linear.issues.values()][0].description!;
    assert.ok(description.split("\n").includes(`**Тред BB:** ${expected}`));
    assert.ok(description.split("\n").includes("**Окружение:** worktree"));
    assert.equal(description.split("\n").find(line => line.startsWith("> ")), `> ${expectedBrief}`);
    assert.equal(f.store.mirror(thread.id)?.first_brief, expectedBrief);
    assert.doesNotMatch(description, /\/synthetic\/local\/|beyond-limit/);
  });
}

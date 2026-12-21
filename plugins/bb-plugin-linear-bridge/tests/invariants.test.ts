import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./fakes/bb.ts";

test("T3 220 seeded observations preserve all six invariants", async () => {
  const f = setup({ waitingDebounceSec: 0, maxRequestsPerHour: 2000 });
  const { thread, issue } = await f.create();
  let seed = 0xabcde;
  let unmanaged = false;
  const count = () => f.store.all("SELECT 1 FROM outbox").length;
  const mutations = () => f.linear.requests.filter(request => request.name === "UpdateIssue" && request.vars.input.stateId).length;
  let priorWrites = mutations();
  const expected: string[] = [];
  const episodes = new Set<string>();
  const questions = new Set<string>();
  const published = () => f.linear.comments.map(({ body, issue: publishedOn }) => {
    assert.equal(publishedOn.id, issue.id);
    if (body.includes("координатор остановился")) return "idle";
    if (body.includes("Тред упал")) return "failed";
    if (body.includes("Тред архивирован")) return "archived";
    if (body.includes("Тред возвращён из архива")) return "reopened";
    const question = /Proceed\? (question-\d+)/.exec(body);
    assert.ok(body.includes("Нужен ответ") && question, body);
    return question[1];
  });
  for (let step = 0; step < 220; step++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    f.bb.time += 12000;
    const previous = f.store.mirror(thread.id)!;
    const event = seed % 9;
    if (event === 0) thread.status = "active";
    if (event === 1) thread.status = "idle";
    if (event === 2) thread.status = "error";
    if (event === 3) f.bb.requests.set(thread.id, [{ id: "question-" + step % 7, kind: "approval", question: "Proceed? question-" + step % 7 }]);
    if (event === 4) f.bb.requests.set(thread.id, []);
    if (event === 5) thread.title = "Title " + step % 3;
    if (event === 6) thread.archivedAt = thread.archivedAt === null ? f.bb.now() : null;
    if (step === 120) {
      issue.state = { id: "external-state" };
      priorWrites = mutations();
      unmanaged = true;
    }
    if (step === 210) await f.bridge.unlink(thread.id);
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    const mirror = f.store.mirror(thread.id)!;
    assert.equal(f.store.mirrors().length, 1);
    assert.equal(f.linear.count("CreateIssue"), 1);
    if (mirror.phase === "closed" && previous.phase !== "closed") expected.push("archived");
    if (previous.phase === "closed" && ["working", "waiting"].includes(mirror.phase)) expected.push("reopened");
    if (mirror.phase === "waiting") {
      const reason = mirror.waiting_reason;
      if (reason === "interaction") {
        for (const { id } of f.bb.requests.get(thread.id) ?? []) {
          if (!questions.has(id)) expected.push(id);
          questions.add(id);
        }
      } else {
        const episode = `${mirror.waiting_episode}:${reason}`;
        if (!episodes.has(episode)) expected.push(reason!);
        episodes.add(episode);
      }
    }
    assert.deepEqual(published(), expected, `step ${step}, episode ${mirror.waiting_episode}`);
    assert.equal(issue.labels?.nodes.some(label => label.id === "wait-label"), mirror.phase === "waiting");
    if (unmanaged) assert.equal(mutations(), priorWrites);
    const before = count();
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    assert.equal(count(), before);
    assert.deepEqual(published(), expected, `repeat of step ${step}`);
  }
  assert.equal(f.store.mirror(thread.id)?.phase, "unlinked");
  for (const kind of ["idle", "failed", "archived", "reopened"]) assert.ok(expected.includes(kind), kind);
  assert.ok(questions.size > 1);
});

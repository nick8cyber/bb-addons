// Ordinary chats keep their messages and settings when the provider restarts or the web tab is gone.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadChat, MAX_HISTORY_BYTES, pruneChats, saveChat, trimHistory } from "../src/chat-store.mjs";
import { studioServer, studioWorkspace } from "./fixtures/studio-server.mjs";

const stop = async (app) => { app.proc.stdin.end(); await app.exited; };
const option = (response, id) => response.result.configOptions.find((item) => item.id === id)?.currentValue;
const delivered = (request) => request.prompt + "\n" + request.files.join("\n");

test("a retry after a restart keeps the task, the account and the file mode", async (t) => {
  const workspace = studioWorkspace(t);
  const note = join(workspace.cwd, "note.md");
  writeFileSync(note, "ATTACHED_NOTE");
  const first = await studioServer(t, { workspace, accounts: ["a", "b"], model: `() => { throw new Error("fixture failure"); }` });
  const sessionId = await first.newSession();
  for (const [configId, value] of [["model", "carbon"], ["thinking", "high"], ["account", "b"], ["aistudio_files", "upload"]]) {
    const set = await first.send("session/set_config_option", { sessionId, configId, value });
    assert.ok(set.result, JSON.stringify(set));
  }
  const failed = await first.prompt(sessionId, "ORIGINAL_REQUEST design it", [{ type: "resource_link", uri: pathToFileURL(note).href, name: "note.md" }]);
  assert.ok(failed.error);
  await stop(first);

  const second = await studioServer(t, { workspace, accounts: ["a", "b"] });
  const loaded = await second.send("session/load", { sessionId, cwd: workspace.cwd });
  assert.ok(loaded.result, JSON.stringify(loaded));
  assert.equal(loaded.result.models.currentModelId, "carbon");
  assert.equal(option(loaded, "account"), "b");
  assert.equal(option(loaded, "aistudio_files"), "upload");
  const reply = await second.prompt(sessionId, "Please continue.");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [request] = second.requests();
  assert.equal(request.accountId, "b");
  assert.equal(request.fileMode, "upload");
  assert.equal(request.isNewChat, true);
  assert.match(delivered(request), /ORIGINAL_REQUEST design it/);
  assert.match(delivered(request), /ATTACHED_NOTE/);
  assert.match(request.prompt, /Please continue\./);
});

test("a follow-up after a restart carries both questions and answers", async (t) => {
  const workspace = studioWorkspace(t);
  const first = await studioServer(t, { workspace, model: `() => ({ text: "FIRST_ANSWER" })` });
  const sessionId = await first.newSession();
  await first.prompt(sessionId, "FIRST_QUESTION");
  await stop(first);
  const second = await studioServer(t, { workspace });
  assert.ok((await second.send("session/load", { sessionId, cwd: workspace.cwd })).result);
  await second.prompt(sessionId, "SECOND_QUESTION");
  await second.prompt(sessionId, "THIRD_QUESTION");
  const [restored, live] = second.requests();
  assert.match(delivered(restored), /FIRST_QUESTION[\s\S]*FIRST_ANSWER/);
  assert.equal(live.prompt, "THIRD_QUESTION", "a live conversation gets only the new message");
  assert.deepEqual(live.files, []);
  await stop(second);
  const third = await studioServer(t, { workspace });
  assert.ok((await third.send("session/load", { sessionId, cwd: workspace.cwd })).result);
  await third.prompt(sessionId, "FOURTH_QUESTION");
  const text = delivered(third.requests()[0]);
  for (const part of ["FIRST_QUESTION", "FIRST_ANSWER", "SECOND_QUESTION", "THIRD_QUESTION"]) assert.ok(text.includes(part), part);
});

test("Gemini Web returns to its saved conversation and account", async (t) => {
  const workspace = studioWorkspace(t);
  const env = { WEB_GEMINI_SITE: "gemini" };
  const first = await studioServer(t, { workspace, env, accounts: ["a", "b"] });
  const sessionId = await first.newSession();
  await first.prompt(sessionId, "FIRST_QUESTION");
  const used = first.requests()[0].accountId;
  await stop(first);
  const second = await studioServer(t, { workspace, env, accounts: ["a", "b"] });
  assert.ok((await second.send("session/load", { sessionId, cwd: workspace.cwd })).result);
  await second.prompt(sessionId, "SECOND_QUESTION");
  const [request] = second.requests();
  assert.equal(request.convId, "studio-tab");
  assert.equal(request.accountId, used);
  assert.equal(request.prompt, "SECOND_QUESTION");
});

for (const site of ["aistudio", "gemini"]) {
  test("a lost web conversation is carried on in a new one: " + site, async (t) => {
    const app = await studioServer(t, { env: { WEB_GEMINI_SITE: site }, model: `(call) => {
      if (call.count === 2) throw Object.assign(new AiStudioError("failed", "tab is gone"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
      return { text: "ANSWER_" + call.count };
    }` });
    const sessionId = await app.newSession();
    await app.prompt(sessionId, "FIRST_QUESTION");
    const reply = await app.prompt(sessionId, "SECOND_QUESTION");
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
    const requests = app.requests();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].isNewChat, true);
    assert.equal(requests[2].accountId, requests[0].accountId);
    const text = delivered(requests[2]);
    for (const part of ["FIRST_QUESTION", "ANSWER_1", "SECOND_QUESTION"]) assert.ok(text.includes(part), part);
  });
}

test("a conversation that is lost twice ends with an error, not a loop", async (t) => {
  const app = await studioServer(t, { model: `(call) => {
    if (call.count > 1) throw Object.assign(new AiStudioError("failed", "tab is gone"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
    return { text: "ok" };
  }` });
  const sessionId = await app.newSession();
  await app.prompt(sessionId, "one");
  const reply = await app.prompt(sessionId, "two");
  assert.equal(reply.error?.data?.driverCode, "WEB_GEMINI_CONVERSATION_LOST", JSON.stringify(reply));
  assert.equal(app.requests().length, 3);
});

test("a chat is restored only for its own site, thread and directory", (t) => {
  const { state } = studioWorkspace(t);
  const owner = { site: "aistudio", threadId: "one", cwd: "/repo" };
  saveChat(state, "chat", { ...owner, messages: [{ role: "user", text: "hi" }] });
  assert.equal(loadChat(state, "chat", owner).messages[0].text, "hi");
  for (const change of [{ site: "gemini" }, { threadId: "two" }, { threadId: null }, { cwd: "/other" }]) {
    assert.equal(loadChat(state, "chat", { ...owner, ...change }), null);
  }
  assert.equal(loadChat(state, "absent", owner), null);
  const [name] = readdirSync(join(state, "chats"));
  writeFileSync(join(state, "chats", name), "{broken");
  assert.equal(loadChat(state, "chat", owner), null);
});

test("history keeps the newest messages and old chats are removed", (t) => {
  const big = { role: "assistant", text: "x".repeat(MAX_HISTORY_BYTES - 10) };
  const last = { role: "user", text: "last question" };
  assert.deepEqual(trimHistory([{ role: "user", text: "old" }, big, last]), [last]);
  assert.deepEqual(trimHistory([last, big]), [last, big].slice(1));
  assert.deepEqual(trimHistory([]), []);
  const { state } = studioWorkspace(t);
  mkdirSync(join(state, "chats"));
  for (const [name, days] of [["old.json", 31], ["fresh.json", 1]]) {
    const file = join(state, "chats", name);
    writeFileSync(file, "{}");
    const at = new Date(Date.now() - days * 86_400_000);
    utimesSync(file, at, at);
  }
  pruneChats(state);
  assert.deepEqual(readdirSync(join(state, "chats")), ["fresh.json"]);
});

test("an account that refuses mid-chat is replaced, a picked account is not", async (t) => {
  const model = `(call) => {
    if (call.count === 2) throw new AiStudioError("blocked", "Quota exceeded, try again tomorrow", { code: "WEB_GEMINI_AISTUDIO_SITE_LIMIT" });
    return { text: "ANSWER_" + call.count };
  }`;
  const app = await studioServer(t, { accounts: ["a", "b"], model });
  const sessionId = await app.newSession();
  await app.prompt(sessionId, "FIRST_QUESTION");
  const reply = await app.prompt(sessionId, "SECOND_QUESTION");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const requests = app.requests();
  assert.equal(requests.length, 3);
  assert.notEqual(requests[2].accountId, requests[1].accountId);
  for (const part of ["FIRST_QUESTION", "ANSWER_1", "SECOND_QUESTION"]) assert.ok(delivered(requests[2]).includes(part), part);

  const pinned = await studioServer(t, { accounts: ["a", "b"], model });
  const pinnedId = await pinned.newSession();
  await pinned.send("session/set_config_option", { sessionId: pinnedId, configId: "account", value: "b" });
  await pinned.prompt(pinnedId, "FIRST_QUESTION");
  assert.ok((await pinned.prompt(pinnedId, "SECOND_QUESTION")).error);
  assert.deepEqual(pinned.requests().map((item) => item.accountId), ["b", "b"]);
});

test("a chat leaves an account that went into cooldown between messages", async (t) => {
  const app = await studioServer(t, { accounts: ["a", "b"] });
  const sessionId = await app.newSession();
  await app.prompt(sessionId, "FIRST_QUESTION");
  const used = app.requests()[0].accountId;
  const ledger = app.ledger();
  ledger.accounts[used].sites.aistudio.cooldownUntilMs = Date.now() + 3_600_000;
  writeFileSync(join(app.state, "accounts-state.json"), JSON.stringify(ledger));
  const reply = await app.prompt(sessionId, "SECOND_QUESTION");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [, second] = app.requests();
  assert.notEqual(second.accountId, used);
  assert.match(delivered(second), /FIRST_QUESTION/);
});

test("a task package that could not be uploaded goes to one other account", async (t) => {
  const failure = `throw Object.assign(new Error("upload"), { code: "WEB_GEMINI_DELIVERY_FAILED" });`;
  const options = { task: true, env: { WEB_GEMINI_SITE: "gemini" }, accounts: ["a", "b", "c"] };
  const app = await studioServer(t, { ...options, model: `(call) => { if (call.count === 1) { ${failure} } return { text: "ok" }; }` });
  const reply = await app.prompt(await app.newSession(), "# TEST-42 · verify the input");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [first, second] = app.requests();
  assert.notEqual(second.accountId, first.accountId);
  assert.equal(second.prompt, first.prompt);
  assert.equal(app.ledger().accounts[first.accountId].cooldownUntilMs, 0);

  const broken = await studioServer(t, { ...options, model: `() => { ${failure} }` });
  const refused = await broken.prompt(await broken.newSession(), "# TEST-42 · verify the input");
  assert.match(refused.error?.message, /could not be delivered/);
  assert.equal(broken.requests().length, 2);
});

test("a chat message whose package did not upload goes to another account too", async (t) => {
  const app = await studioServer(t, { env: { WEB_GEMINI_SITE: "gemini" }, accounts: ["a", "b"], model: `(call) => {
    if (call.count === 1) throw Object.assign(new Error("upload"), { code: "WEB_GEMINI_DELIVERY_FAILED", deliveryStep: "attachment", deliveryError: "Timeout" });
    return { text: "ok" };
  }` });
  const reply = await app.prompt(await app.newSession(), "question");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  assert.equal(new Set(app.requests().map((item) => item.accountId)).size, 2);
});

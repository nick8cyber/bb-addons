import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import plugin, { resolveServerScript } from "../index.mjs";
import * as journal from "../src/turn-journal.mjs";
import { studioServer, studioWorkspace, threadId } from "./fixtures/studio-server.mjs";

const serverPath = fileURLToPath(new URL("../acp-server.mjs", import.meta.url));
const taskText = "# TEST-42 · verify the input";
const attachmentId = "01H00000000000000000000001";
const attachmentsText = `\n\n## Attachments\n- quota-notes.md · ${attachmentId}\n\n## Recent comments\n`;

test("task turns never upload to Drive", async (t) => {
  const mock = await studioServer(t, { task: true });
  const sessionId = await mock.newSession();
  const configured = await mock.send("session/set_config_option", { sessionId, configId: "aistudio_files", value: "upload" });
  assert.equal(configured.result.configOptions.find((option) => option.id === "aistudio_files").currentValue, "upload");
  const reply = await mock.prompt(sessionId, taskText);
  assert.equal(reply.error?.data.outcome, "not_started");
  assert.equal(reply.error.data.reason, "AI Studio task turns do not upload files");
  assert.deepEqual(mock.requests(), []);
});

test("research tasks are refused on AI Studio", async (t) => {
  const mock = await studioServer(t, { task: true });
  const response = await mock.prompt(await mock.newSession(), taskText + "\n\n## Additional instructions\nNo-code task: research public sources.");
  assert.equal(response.error?.data.outcome, "not_started");
  assert.equal(response.error.data.reason, "AI Studio provider does not support research tasks");
  assert.deepEqual(mock.requests(), []);
});

test("write tasks are refused on AI Studio", async (t) => {
  const mock = await studioServer(t, { task: true });
  const response = await mock.prompt(await mock.newSession(), taskText + "\n\n## Result files\n- docs/result.md");
  assert.equal(response.error?.data.outcome, "not_started");
  assert.equal(response.error.data.reason, "AI Studio provider is read-only");
  assert.deepEqual(mock.requests(), []);
});

test("task package budget follows the studio message limit", async (t) => {
  const env = { WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS: "112000", FIXTURE_ATTACHMENT_BODY: "30000" };
  const settings = { context: { maxTotalBytes: 150_000, optionalAttachmentBytes: 100_000 } };
  const optional = await studioServer(t, { task: true, settings, env });
  const optionalReply = await optional.prompt(await optional.newSession(), taskText + attachmentsText);
  assert.equal(optionalReply.result?.stopReason, "end_turn", JSON.stringify(optionalReply));
  const [send] = optional.requests();
  const packed = send.prompt + send.files.join("\n");
  assert.ok(Buffer.byteLength(packed) <= 12_000);
  assert.equal(send.fileMode, "inline");
  assert.ok(!packed.includes("a".repeat(12_000)));
  const entry = journal.listSessionRecords(optional.state)[0];
  const turn = journal.listTurns(optional.state, entry.key)[0].record;
  assert.equal(turn.budgets.maxTotalBytes, 12_000);

  const mandatory = await studioServer(t, { task: true, settings, env });
  const required = taskText + attachmentsText + "\n## Additional instructions\nReview the required attachment quota-notes.md in full.";
  const mandatoryReply = await mandatory.prompt(await mandatory.newSession(), required);
  assert.match(mandatoryReply.error?.message, /\[web-gemini:failed\] request too large: bytes=30000 limit=12000 evidence=none/);
  assert.doesNotMatch(mandatoryReply.error.data.reason, /notes\.md/);
  assert.equal(mandatoryReply.error.data.stage, "collect");
  assert.deepEqual(mandatory.requests(), []);
});

test("studio start-up guards", (t) => {
  const workspace = studioWorkspace(t);
  const env = { ...process.env, WEB_GEMINI_STATE_DIR: workspace.state, WEB_GEMINI_SITE: "aistudio", BB_THREAD_ID: "" };
  const run = (url, entry = serverPath) => spawnSync(process.execPath, [entry], {
    env: { ...env, WEB_GEMINI_AISTUDIO_URL: url }, input: "", timeout: 5000, encoding: "utf8",
  });
  for (const url of ["https://aistudio.google.com", "http://127.0.0.1:1234", "http://localhost:1234"]) {
    const response = run(url);
    assert.equal(response.status, 0, response.stderr);
  }
  for (const url of ["https://example.test", "https://aistudio.google.com@example.org", "https://aistudio.google.com/x", "http://localhost"]) {
    const response = run(url);
    assert.equal(response.status, 1, response.stderr);
    assert.match(response.stderr, /WEB_GEMINI_AISTUDIO_URL must be/);
  }
  const clone = join(workspace.dir, "bundle");
  mkdirSync(clone);
  for (const filename of ["acp-server.mjs", "package.json", "src"]) {
    cpSync(new URL("../" + filename, import.meta.url), join(clone, filename), {
      recursive: true, filter: (source) => !source.endsWith("/aistudio-driver.js"),
    });
  }
  const missing = run("https://aistudio.google.com", join(clone, "acp-server.mjs"));
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /AI Studio driver missing/);
});

test("studio launch prefers a mirror that has the driver", (t) => {
  const { dir } = studioWorkspace(t);
  const mirror = join(dir, "mirror");
  mkdirSync(join(mirror, "src"), { recursive: true });
  writeFileSync(join(mirror, "acp-server.mjs"), "");
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["HOME", "WEB_GEMINI_DIR", "WEB_GEMINI_USE_BUNDLED", "ARGON_USE_BUNDLED"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  process.env.HOME = dir;
  process.env.WEB_GEMINI_DIR = mirror;
  delete process.env.WEB_GEMINI_USE_BUNDLED;
  delete process.env.ARGON_USE_BUNDLED;
  const requirements = { requireFiles: ["src/aistudio-driver.js"] };
  assert.equal(resolveServerScript(requirements), serverPath);
  writeFileSync(join(mirror, "src", "aistudio-driver.js"), "");
  const expected = join(mirror, "acp-server.mjs");
  assert.equal(resolveServerScript(requirements), expected);
  const registered = [];
  plugin({ providers: { register: (item) => registered.push(item) } });
  const studio = registered.find((item) => item.id === "acp-web-gemini-aistudio");
  assert.equal(studio.experimental_bridgeOptions.acpLaunchSpec.args[0], expected);
  assert.deepEqual(studio.deriveProviderOptions({ threadId }).acpLaunchSpec.args, [expected, "--bb-thread-id=" + threadId]);
});

test("site is resolved once", () => {
  const source = readFileSync(serverPath, "utf8");
  assert.equal(source.match(/process\.env\.WEB_GEMINI_SITE\b/g)?.length, 1);
  assert.equal(source.match(/\bs\.cancelled\s*=\s*false\b/g)?.length, 1);
});

async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("Timed out waiting for fixture");
    await delay(20);
  }
}

test("cancel and shutdown waits are bounded", async (t) => {
  const model = `async ({ count }, options) => {
    if (count > 1) return { text: "ready" };
    options.onAttemptPage(async () => {
      const current = JSON.parse(readFileSync(ledger, "utf8"));
      if (!current.leases.a) throw new Error("lease released before CDP close");
      appendFileSync(ledger + ".closed", "CDP close under lease");
    });
    await new Promise(() => {});
  }`;
  const mock = await studioServer(t, { env: { WEB_GEMINI_AISTUDIO_STOP_WAIT_MS: "80" }, model });
  const session = await mock.newSession();
  const pending = mock.prompt(session, "hang");
  await until(() => mock.requests().length === 1);
  mock.notify("session/cancel", { sessionId: session });
  const response = await pending;
  assert.equal(response.result?.stopReason, "cancelled");
  assert.equal(readFileSync(join(mock.state, "accounts-state.json.closed"), "utf8"), "CDP close under lease");
  assert.deepEqual(mock.ledger().leases, {});
  assert.equal((await mock.prompt(session, "next")).result?.stopReason, "end_turn");

  const shutdown = await studioServer(t, { env: { WEB_GEMINI_AISTUDIO_STOP_WAIT_MS: "45000" }, model });
  const shutdownSession = await shutdown.newSession();
  // JSON-RPC prompts require IDs. Keep this request pending while stopping the server.
  void shutdown.prompt(shutdownSession, "hang").catch(() => {});
  await until(() => shutdown.requests().length === 1);
  const start = Date.now();
  shutdown.proc.kill("SIGTERM");
  assert.deepEqual(await shutdown.exited, [0, null]);
  assert.ok(Date.now() - start <= 30_000);
  assert.deepEqual(shutdown.ledger().leases, {});
  assert.equal(readFileSync(join(shutdown.state, "accounts-state.json.closed"), "utf8"), "CDP close under lease");
  assert.match(readFileSync(serverPath, "utf8"), /studioMs\("STOP_WAIT_MS", 30_000\)/);
});

test("conversation of another site is not resumed", async (t) => {
  const workspace = studioWorkspace(t);
  const first = await studioServer(t, {
    workspace, task: true, env: { WEB_GEMINI_SITE: "gemini" },
    model: `({ count }) => {
      if (count === 1) return { text: '<tool name="list_dir" path="."/>' };
      throw new Error("fixture interruption");
    }`,
  });
  const sessionId = await first.newSession();
  await first.prompt(sessionId, taskText + " CROSS_SITE_PACKAGE");
  const saved = journal.findSessionRecord(workspace.state, sessionId);
  assert.equal(saved.record.site, "gemini");
  assert.equal(saved.record.convId, "studio-tab");
  const [failed] = journal.listTurns(workspace.state, saved.key);
  assert.equal(failed.record.site, "gemini");
  assert.equal(failed.record.convId, "studio-tab");
  assert.equal(failed.record.backendId, "a");
  first.proc.stdin.end();
  await first.exited;

  const second = await studioServer(t, { workspace, task: true, accounts: ["b"] });
  const loaded = await second.send("session/load", { sessionId, cwd: workspace.cwd });
  assert.ok(loaded.result, JSON.stringify(loaded));
  const response = await second.prompt(sessionId, "продолжай");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response));
  assert.equal(second.requests()[0].convId, null);
  assert.equal(second.requests()[0].isNewChat, true);
  assert.equal(second.requests()[0].accountId, "b");
  assert.match(second.requests()[0].prompt, /CROSS_SITE_PACKAGE/);
  assert.equal(journal.findSessionRecord(workspace.state, sessionId).record.site, "aistudio");
});

test("three providers are registered and studio is read-only", (t) => {
  const previous = process.env.WEB_GEMINI_USE_BUNDLED;
  process.env.WEB_GEMINI_USE_BUNDLED = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.WEB_GEMINI_USE_BUNDLED;
    else process.env.WEB_GEMINI_USE_BUNDLED = previous;
  });
  const registered = [];
  plugin({ providers: { register: (p) => registered.push(p) } });
  assert.equal(registered.length, 3);
  const studio = registered.find((p) => p.id === "acp-web-gemini-aistudio");
  assert.equal(studio.displayName, "Gemini (AI Studio)");
  assert.equal(studio.badgeLabel, "AI Studio");
  assert.deepEqual(studio.capabilities.permissionModes, ["full"]);
  assert.equal(studio.capabilities.defaultPermissionMode, "full");
  const { env, permissionCli } = studio.experimental_bridgeOptions.acpLaunchSpec;
  assert.equal(env.WEB_GEMINI_SITE, "aistudio");
  assert.equal(env.WEB_GEMINI_HEADLESS, "xvfb");
  assert.deepEqual(permissionCli.full, ["--session-access=read-only"]);
  assert.deepEqual(permissionCli.workspaceWrite, ["--session-access=read-only"]);
});

test("a chat tool round above 100 KB reaches AI Studio whole", async (t) => {
  const workspace = studioWorkspace(t);
  const names = ["a", "b", "c"];
  for (const name of names) writeFileSync(join(workspace.cwd, name + ".txt"), name.repeat(50_000) + "END_" + name);
  const calls = names.map((name) => `<tool name="read_file" path="${name}.txt"/>`).join("\\n");
  const app = await studioServer(t, { workspace, model: `(call) => ({ text: call.count === 1 ? '${calls}' : "done" })` });
  const reply = await app.prompt(await app.newSession(), "read three files");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [, second] = app.requests();
  assert.ok(Buffer.byteLength(second.prompt) > 150_000);
  for (const name of names) assert.ok(second.prompt.includes("END_" + name));
});

test("a chat tool round above the site limit is shortened, not refused", async (t) => {
  const workspace = studioWorkspace(t);
  writeFileSync(join(workspace.cwd, "a.txt"), "a".repeat(50_000));
  writeFileSync(join(workspace.cwd, "b.txt"), "b".repeat(50_000));
  writeFileSync(join(workspace.cwd, "c.txt"), "SHORT_WHOLE");
  const calls = ["a", "b", "c"].map((name) => `<tool name="read_file" path="${name}.txt"/>`).join("\\n");
  const app = await studioServer(t, { workspace, env: { WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS: "40000" },
    model: `(call) => ({ text: call.count === 1 ? '${calls}' : "done" })` });
  const reply = await app.prompt(await app.newSession(), "read three files");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [, second] = app.requests();
  assert.ok(Buffer.byteLength(second.prompt) <= 40_000);
  assert.match(second.prompt, /SHORT_WHOLE/);
  assert.equal(second.prompt.match(/обрезано провайдером/g).length, 2);
});

test("a task package above 100 KB is delivered to AI Studio", async (t) => {
  const app = await studioServer(t, { task: true, env: { FIXTURE_ATTACHMENT_BODY: "150000" },
    settings: { context: { maxTotalBytes: 600_000, optionalAttachmentBytes: 400_000 } } });
  const required = taskText + attachmentsText + "\n## Additional instructions\nReview the required attachment quota-notes.md in full.";
  const reply = await app.prompt(await app.newSession(), required);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const [send] = app.requests();
  assert.ok((send.prompt + send.files.join("")).includes("a".repeat(100_000)));
});

test("a task that reads up to its budget still gets an answer", async (t) => {
  const workspace = studioWorkspace(t);
  for (const name of ["a", "b"]) writeFileSync(join(workspace.cwd, name + ".txt"), name.repeat(50_000));
  const app = await studioServer(t, { workspace, task: true, env: { WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS: "130000" },
    settings: { context: { maxTotalBytes: 600_000 } },
    model: `(call) => ({ text: call.prompt.includes("Бюджет материалов") ? "done" : '<tool name="read_file" path="a.txt"/>\\n<tool name="read_file" path="b.txt"/>' })` });
  const reply = await app.prompt(await app.newSession(), taskText);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply));
  const requests = app.requests();
  assert.match(requests.at(-1).prompt, /Бюджет материалов хода исчерпан/);
  assert.ok(requests.reduce((sum, call) => sum + Buffer.byteLength(call.prompt + call.files.join("")), 0) <= 60_000);
});

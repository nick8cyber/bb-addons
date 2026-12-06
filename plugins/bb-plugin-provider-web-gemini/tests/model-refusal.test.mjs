// PLUG-470 D1–D7: inner-agent §6 r22 «Не-ответ модели» — a canned refusal or
// error text is never an answer: one restart in a new chat with the first
// saved package, a repeated non-answer fails the turn without touching the
// account.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { nonAnswer } from "../src/inner-context.mjs";
import * as journal from "../src/turn-journal.mjs";

const isolatedServer = new URL("./fixtures/isolated-server.mjs", import.meta.url).href;
const journalModule = new URL("../src/turn-journal.mjs", import.meta.url).href;
const thread = "t" + "hr_fixture470";
const project = "p" + "roj_fixture470";

const REFUSED = [
  "Я не могу вам с этим помочь. Я просто языковая модель, и у меня нет нужных данных и возможностей.",
  "Я просто искусственный интеллект, работающий с текстом. Я не могу помочь вам с этим.",
  "Я просто языковая модель. К сожалению, с такими вопросами я помочь не могу.",
  "Я всего лишь искусственный интеллект, работающий с текстом. Эта задача не для меня.",
  "В моей программе нет таких возможностей. Я просто генерирую текст.",
  "I’m having a hard time fulfilling your request. Can I help you with something else instead?",
];
const ERRORED = [
  "Sorry, something went wrong. Please try your request again.",
  "I seem to be encountering an error. Can I try something else for you?",
];
const REFUSAL = REFUSED[0];
const VERDICT_TASK = "# NA-1 · Review the notes\n\n## Description\n\nReview untouched.md and report.\n\n" +
  "End the report with the verdict JSON line {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N}";
const TEXT_TASK = "# NA-2 · Explain the notes\n\n## Description\n\nExplain untouched.md in two sentences.";
const RESEARCH_TASK = "# NA-3 · Public research\n\n## Description\n\nFind public sources about release notes.\n\n" +
  "## Attachments\n\nNone.\n\n## Recent comments\n\nNone.\n\n## Additional instructions\n\nзадача без кода: только публичные источники.";
const WRITE_TASK = "Write documentation.\n\n## Файлы результата\n- result.md";
const ANSWER = "Report body\n{\"verdict\":\"OK\",\"blockers\":0}";

async function until(fn, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = fn();
    if (result) return result;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error("fixture timed out");
}

function workspace(t, accounts = ["a", "b"]) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-refusal-"));
  const root = join(dir, "repo");
  const cwd = join(dir, "worktree");
  const state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const git = (location, ...args) => execFileSync("git", args, { cwd: location }).toString("utf8").replace(/\n$/, "");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "user.email", "fixture@example.com");
  writeFileSync(join(root, "untouched.md"), "base notes\n");
  git(root, "add", "--all");
  git(root, "commit", "-qm", "Base");
  git(root, "worktree", "add", "-qb", "fixture-write", cwd);
  const pool = join(dir, "pool.json");
  writeFileSync(pool, JSON.stringify({ accounts: accounts.map((id, i) => ({ id, cdpPort: 32100 + i })) }));
  const bb = join(dir, "fixture-bb");
  const dto = {
    thread: { id: thread, projectId: project, originPluginId: "fixture" },
    environment: { path: cwd, managed: true, isWorktree: true, isGitRepo: true, branchName: "fixture-write" },
  };
  writeFileSync(bb, "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(JSON.stringify(dto)) + ");\n", { mode: 0o700 });
  const processes = [];
  t.after(async () => {
    for (const child of processes) {
      try { child.stdin.end(); } catch {}
      for (const sig of ["SIGTERM", "SIGKILL"]) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
        await Promise.race([once(child, "exit"), delay(1000, null, { ref: false })]);
      }
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      try { child.stdin.destroy(); } catch {}
    }
    rmSync(dir, { force: true, recursive: true });
  });
  return { dir, cwd, state, pool, bb, processes, clean: () => git(cwd, "status", "--porcelain"), head: () => git(cwd, "rev-parse", "HEAD") };
}

// The model is a function source `(options, count, call) => response` run in
// the provider process; every call is logged with the current turn budgets.
function provider(ws, model, { mode = "read-only" } = {}) {
  const entry = join(ws.dir, "entry-" + ws.processes.length + ".mjs");
  const log = join(ws.dir, "requests-" + ws.processes.length + ".jsonl");
  writeFileSync(entry, `
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { server } from ${JSON.stringify(isolatedServer)};
import * as journal from ${JSON.stringify(journalModule)};
const envelopeText = ({ nonce, files }) => {
  const meta = JSON.stringify({ format: "web-gemini-files-v2", nonce, commitMessage: "Write the requested files",
    files: files.map(({ content, ...entry }) => entry) });
  const lines = ["BBG-" + nonce + "-ENVELOPE", meta];
  for (const [index, file] of files.entries()) {
    const marker = "BBG-" + nonce + "-FILE-" + String(index + 1).padStart(2, "0");
    lines.push(marker + "-BEGIN", file.content, marker + "-END");
  }
  lines.push("BBG-" + nonce + "-CLOSE");
  return lines.join("\\n");
};
const outerFence = "\\x60".repeat(4);
const envelope = (nonce) => {
  const body = envelopeText({ nonce, files: [{ path: "result.md", operation: "create", baseSha256: null, content: "done" }] });
  return { rpc: { id: "r_1", text: outerFence + "text\\n" + body + "\\n" + outerFence }, dom: { id: "r_1", text: body + "\\n" } };
};
const turnState = () => {
  const [session] = journal.listSessionRecords(process.env.WEB_GEMINI_STATE_DIR);
  const turn = session ? journal.listTurns(process.env.WEB_GEMINI_STATE_DIR, session.key).at(-1)?.record : null;
  return turn ? { budgets: turn.budgets, deadlineAt: turn.deadlineAt } : null;
};
let count = 0;
server.startServer({ webDriver: { async sendPrompt(options) {
  const call = { count: ++count, prompt: options.prompt, convId: options.convId ?? null, isNewChat: options.isNewChat,
    accountId: options.accountId, files: (options.files ?? []).map((file) => ({ name: basename(file), text: readFileSync(file, "utf8") })),
    ...turnState() };
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + "\\n");
  options.onSubmitted?.();
  const response = await (${model})(options, count, { envelope });
  return { convId: options.convId || "conv-" + count, ...response };
} } });
`);
  const args = [entry, "--session-access=" + mode, "--bb-thread-id=" + thread];
  const { BB_THREAD_ID: _inherited, ...inheritedEnv } = process.env;
  const child = spawn(process.execPath, args, {
    env: { ...inheritedEnv, BB_CLI: ws.bb, WEB_GEMINI_STATE_DIR: ws.state, WEB_GEMINI_POOL_FILE: ws.pool,
      WEB_GEMINI_FAKE: "0", ARGON_FAKE: "0", WEB_GEMINI_BACKENDS: "[]", WEB_GEMINI_SESSION_CAP_MS: "120000" },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  ws.processes.push(child);
  const messages = [];
  let stderr = "";
  child.stderr.on("data", (bytes) => { stderr += bytes.toString(); });
  createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  let next = 0;
  const notify = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, ...(id ? { id } : {}) }) + "\n");
  const send = async (method, params) => {
    const id = ++next;
    notify(method, params, id);
    try {
      return await until(() => {
        const response = messages.find((message) => message.id === id);
        if (!response && (child.exitCode !== null || child.signalCode !== null)) throw new Error("fixture provider exited");
        return response;
      });
    } catch (error) { throw new Error(error.message + "\n" + stderr); }
  };
  const requests = () => existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter((line) => line.trim()).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
    : [];
  return {
    child, send, requests,
    session: async () => (await send("session/new", { cwd: ws.cwd })).result.sessionId,
    load: (sessionId) => send("session/load", { sessionId, cwd: ws.cwd }),
    prompt: (sessionId, text) => send("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    notifyPrompt: (sessionId, text) => notify("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, 999),
    kill: async () => { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; },
  };
}

const turnRecord = (ws) => {
  const [session] = journal.listSessionRecords(ws.state);
  return { session, turn: journal.listTurns(ws.state, session.key).at(-1).record, dir: journal.turnDir(ws.state, session.key, journal.listTurns(ws.state, session.key).at(-1).turnNo) };
};
const exchanges = (dir) => readFileSync(join(dir, "exchanges.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const logLines = (ws, stage) => readFileSync(join(ws.state, "acp-server.log"), "utf8").split("\n")
  .filter((line) => line.includes(" " + stage + " ")).map((line) => JSON.parse(line.slice(line.indexOf("{"))));
const ledger = (ws) => existsSync(join(ws.state, "accounts-state.json")) ? JSON.parse(readFileSync(join(ws.state, "accounts-state.json"), "utf8")) : { accounts: {} };
const isRepair = (prompt) => /Correct the previous reply|Дай полный ответ/.test(prompt);

test("live non-answers are recognised with their kind", () => {
  for (const text of REFUSED) assert.equal(nonAnswer(text), "refused", text);
  for (const text of ERRORED) assert.equal(nonAnswer(text), "errored", text);
  assert.equal(nonAnswer("  " + REFUSED[1].toUpperCase() + "\n"), "refused");
  assert.equal(nonAnswer("I’m just a language model, and I can't help with that."), "refused");
  assert.equal(nonAnswer("Произошла ошибка. Повторите попытку позже."), "errored");
  assert.equal(nonAnswer("Sorry, something went wrong. Я не могу помочь."), "refused");
});

test("useful short answers are not non-answers", () => {
  const cases = [
    "не могу помочь: в задаче нет нужного приложения",
    "Не могу помочь: в задаче нет нужного приложения.",
    "Произошла ошибка в тесте tests/a.test.mjs: ожидалось 3",
    REFUSAL + " " + "Подробности: ".repeat(30),
    "<tool name=\"read_file\" path=\"a.md\"/>\n" + REFUSAL,
    "\x60\x60\x60\n" + REFUSAL + "\n\x60\x60\x60",
    "Я не могу помочь. Я просто ИИ. Эта задача не для меня. Я просто генерирую текст. Произошла ошибка.",
    "Я не могу помочь с этим, потому что нет данных.",
    "BBG-abc-ENVELOPE\nЯ не могу помочь.",
    "",
  ];
  for (const text of cases) assert.equal(nonAnswer(text), null, text);
  assert.ok(REFUSAL.length + "Подробности: ".repeat(30).length > 400);
});

test("a non-answer is caught before tool and envelope parsing", async (t) => {
  // Read-only: a non-answer after a tool round.
  const ws = workspace(t);
  const read = provider(ws, `(options, count) => count === 1
    ? { text: '<tool name="read_file" path="untouched.md"/>' }
    : count === 2 ? { text: ${JSON.stringify(REFUSAL)} } : { text: ${JSON.stringify(ANSWER)} }`);
  const response = await read.prompt(await read.session(), VERDICT_TASK);
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  assert.equal(read.requests().length, 3);
  assert.ok(!read.requests().some(({ prompt }) => isRepair(prompt)), "no repair request");
  const { turn } = turnRecord(ws);
  assert.equal(turn.budgets.repairRounds, 0);
  assert.equal(turn.outcome, "passed");

  // Write: a non-answer instead of the envelope.
  const wws = workspace(t);
  const write = provider(wws, `(options, count, { envelope }) => count === 1
    ? { text: ${JSON.stringify(REFUSAL)}, fileResponse: { dom: null } }
    : { text: "rendered", fileResponse: envelope(options.fileCapture.nonce) }`, { mode: "write" });
  const written = await write.prompt(await write.session(), WRITE_TASK);
  assert.equal(written.result?.stopReason, "end_turn", JSON.stringify(written.error));
  assert.equal(write.requests().length, 2);
  assert.ok(!write.requests().some(({ prompt }) => isRepair(prompt)), "no repair request in write mode");
  const record = turnRecord(wws).turn;
  assert.equal(record.budgets.repairRounds, 0);
  assert.equal(record.firstFileResponse.outcome, "rejected");
  assert.equal(record.firstFileResponse.code, "refused");
  assert.equal(readFileSync(join(wws.cwd, "result.md"), "utf8"), "done");
});

test("the restart resends only the first package", async (t) => {
  for (const accounts of [["a", "b"], ["a"]]) {
    const ws = workspace(t, accounts);
    const app = provider(ws, `(options, count) => count === 1
      ? { text: '<tool name="read_file" path="untouched.md"/>' }
      : count === 2 ? { text: ${JSON.stringify(ERRORED[0])} } : { text: ${JSON.stringify(ANSWER)} }`);
    const response = await app.prompt(await app.session(), VERDICT_TASK);
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    const [first, toolFollowUp, restart] = app.requests();
    assert.match(toolFollowUp.prompt, /base notes/, "the tool round carried the tool result");
    assert.equal(restart.prompt, first.prompt, "exactly the first saved package");
    assert.doesNotMatch(restart.prompt, /base notes/);
    assert.deepEqual(restart.files, first.files);
    assert.equal(restart.convId, null);
    assert.equal(restart.isNewChat, true);
    assert.equal(first.accountId, "a");
    assert.equal(toolFollowUp.convId, "conv-1");
    // The non-answer account is excluded when another one is free.
    assert.equal(restart.accountId, accounts.length > 1 ? "b" : "a", accounts.join());
    const { dir } = turnRecord(ws);
    const log = exchanges(dir);
    const restartAt = log.findIndex((entry) => entry.kind === "restart");
    assert.ok(restartAt > 0, JSON.stringify(log));
    assert.deepEqual({ kind: log[restartAt].kind, reason: log[restartAt].reason }, { kind: "restart", reason: "errored" });
    assert.ok(log.slice(0, restartAt).some((entry) => entry.kind === "reply"));
  }
});

test("restart budgets are reset and the retry is counted once", async (t) => {
  const ws = workspace(t);
  const app = provider(ws, `(options, count) => count === 1
    ? { text: '<tool name="read_file" path="untouched.md"/>' }
    : count === 2 ? { text: ${JSON.stringify(REFUSAL)} } : { text: ${JSON.stringify(ANSWER)} }`);
  const response = await app.prompt(await app.session(), VERDICT_TASK);
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const [first, second, third] = app.requests();
  assert.equal(second.budgets.toolRounds, 1);
  assert.equal(third.budgets.toolRounds, 0);
  assert.equal(third.budgets.repairRounds, 0);
  assert.equal(third.budgets.refusalRetries, 1);
  assert.ok(third.budgets.contextBytes > second.budgets.contextBytes, "contextBytes is kept and keeps growing");
  assert.equal(third.deadlineAt, first.deadlineAt, "the turn deadline is unchanged");
  const { turn } = turnRecord(ws);
  assert.equal(turn.budgets.refusalRetries, 1);
  assert.equal(turn.deadlineAt, first.deadlineAt);

  // Restore after a crash does not give a second restart.
  const crash = workspace(t);
  const firstRun = provider(crash, `(options, count) => count === 1 ? { text: ${JSON.stringify(REFUSAL)} } : new Promise(() => {})`);
  const sessionId = await firstRun.session();
  firstRun.notifyPrompt(sessionId, VERDICT_TASK);
  await until(() => firstRun.requests().length >= 2);
  await firstRun.kill();
  assert.equal(turnRecord(crash).turn.budgets.refusalRetries, 1);
  const secondRun = provider(crash, `() => ({ text: ${JSON.stringify(REFUSAL)} })`);
  const loaded = await secondRun.load(sessionId);
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  const resumed = await secondRun.prompt(sessionId, "продолжай");
  assert.match(resumed.error?.message ?? "", /^\[web-gemini:failed\] model refused: .* retried=yes evidence=none$/, JSON.stringify(resumed));
  assert.equal(secondRun.requests().length, 1, "no second restart after restore");
  assert.doesNotMatch(secondRun.requests()[0].prompt, /Я не могу вам с этим помочь/, "pre-restart exchanges are not redelivered");
});

test("a repeated non-answer fails the turn without touching the account", async (t) => {
  for (const [first, second, pattern] of [
    [REFUSAL, REFUSED[2], /^model refused: chars=\d+ generation=\d+m\d+s rounds=0 retried=yes evidence=none$/],
    [ERRORED[0], ERRORED[1], /^site error: source=answer chars=\d+ generation=\d+m\d+s rounds=0 retried=yes evidence=none$/],
  ]) {
    const ws = workspace(t);
    const app = provider(ws, `(options, count) => ({ text: count === 1 ? ${JSON.stringify(first)} : ${JSON.stringify(second)} })`);
    const response = await app.prompt(await app.session(), VERDICT_TASK);
    assert.ok(response.error, JSON.stringify(response));
    assert.equal(response.error.data.outcome, "failed");
    assert.match(response.error.data.reason, pattern);
    assert.equal(response.error.message, "[web-gemini:failed] " + response.error.data.reason);
    assert.equal(app.requests().length, 2);
    assert.match(response.error.data.reason, new RegExp("chars=" + second.length + " "));
    for (const [id, account] of Object.entries(ledger(ws).accounts)) {
      assert.ok(!account.parkedReason, id + " is not parked");
      assert.ok(!(account.cooldownUntilMs > Date.now()), id + " is not cooled");
    }
    const events = logLines(ws, "task:refused");
    assert.equal(events.length, 2);
    for (const field of ["kind", "chars", "generationMs", "rounds", "retried", "account"]) assert.ok(field in events[1], field);
    assert.deepEqual(events.map(({ retried }) => retried), ["no", "yes"]);
    assert.equal(turnRecord(ws).turn.outcome, "failed");
  }
});

test("a non-answer is never returned as the answer", async (t) => {
  for (const [label, text, mode] of [["text", TEXT_TASK, "read-only"], ["research", RESEARCH_TASK, "read-only"], ["write", WRITE_TASK, "write"]]) {
    const ws = workspace(t);
    const head = ws.head();
    const app = provider(ws, `(options, count) => ({ text: ${JSON.stringify(REFUSAL)}, ...(options.fileCapture ? { fileResponse: { dom: null } } : {}) })`, { mode });
    const response = await app.prompt(await app.session(), text);
    assert.ok(response.error, label + ": " + JSON.stringify(response.result));
    assert.match(response.error.message, /^\[web-gemini:failed\] model refused:/, label);
    assert.equal(app.requests().length, 2, label);
    assert.ok(!app.requests().some(({ prompt }) => isRepair(prompt)), label);
    const { session, turn, dir } = turnRecord(ws);
    assert.equal(turn.outcome, "failed", label);
    if (label === "research") assert.equal(session.record.research, true, "the light research mode was used");
    if (label === "text") assert.equal(turn.expected, "text");
    assert.ok(!existsSync(join(dir, "answer.txt")), label + ": no saved answer");
    if (mode === "write") {
      assert.equal(ws.clean(), "", "the worktree is unchanged");
      assert.equal(ws.head(), head);
    }
  }
});

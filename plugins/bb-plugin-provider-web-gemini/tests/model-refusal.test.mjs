// PLUG-470 D1–D7: inner-agent §6 r22 «Не-ответ модели» — a canned refusal or
// error text is never an answer: one restart in a new chat with the first
// saved package, a repeated non-answer fails the turn without touching the
// account.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { nonAnswer } from "../src/inner-context.mjs";
import * as journal from "../src/turn-journal.mjs";
import { provider, until, workspace } from "./fixtures/task-provider.mjs";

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
  // The restart record follows the reply record of the non-answer in write mode too.
  const log = exchanges(turnRecord(wws).dir);
  const restartAt = log.findIndex((entry) => entry.kind === "restart");
  assert.ok(restartAt > 0, JSON.stringify(log));
  assert.equal(log[restartAt - 1].kind, "reply");
  assert.equal(log[restartAt - 1].text, REFUSAL);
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
  // §6 r23: contextBytes is kept, and the resent first package is not charged twice.
  assert.equal(third.budgets.contextBytes, second.budgets.contextBytes, "contextBytes is kept without a second package charge");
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

test("a refusal retry does not charge the package twice", async (t) => {
  // AI Studio: the package budget is MAX_INLINE_CHARS - 100000 = 200000 bytes;
  // the task package is larger than half of it.
  const ws = workspace(t, ["a", "b"]);
  const filler = Array.from({ length: 1400 }, (_, i) => "Line " + i + ": the notes describe the release checklist.").join("\n");
  const bigTask = VERDICT_TASK.replace("Review untouched.md and report.", "Review untouched.md and report.\n\n" + filler);
  assert.ok(Buffer.byteLength(bigTask) > 60_000);
  const app = provider(ws, `(options, count) => ({ text: count === 1 ? ${JSON.stringify(REFUSAL)} : ${JSON.stringify(ANSWER)} })`,
    { env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS: "300000" } });
  const big = filler + "\n" + filler;
  const response = await app.prompt(await app.session(), bigTask.replace(filler, big));
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const [first, retry] = app.requests();
  assert.ok(retry, "the retry was sent");
  assert.equal(retry.prompt, first.prompt, "the retry resends the first package");
  assert.ok(first.budgets.contextBytes > 100_000, "the package is larger than half of the budget: " + first.budgets.contextBytes);
  assert.equal(retry.budgets.contextBytes, first.budgets.contextBytes, "the retry does not charge the package twice");
  const { turn } = turnRecord(ws);
  assert.equal(turn.outcome, "passed");
  assert.equal(turn.budgets.refusalRetries, 1);
});

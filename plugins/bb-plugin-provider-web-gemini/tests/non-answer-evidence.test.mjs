// PLUG-498 N4–N5: inner-agent r25 §7.6.3, §7.4.5 п. 4, §6 — non-answer page evidence
// (`a<attempt>-s<sendNo>-non-answer.{json,png}`), live DOM reading after the last
// `user-query` without `cloneNode` or measurement `iframe`, masking before 500-char
// truncation, `visibleTextSkipped`, and outcome invariance.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { server } from "./fixtures/isolated-server.mjs";
import * as journal from "../src/turn-journal.mjs";
import { maskForWeb } from "../src/web-tools.mjs";
import { provider, workspace } from "./fixtures/task-provider.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";
import { SYNTHETIC_NPM_EXAMPLE_TOKEN } from "../../bb-plugin-orchestrator/tests/fixtures/leak-samples.ts";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const { sendPrompt, _setDriverHooks } = driver;
const { classifyTaskNonAnswer } = server;

const REFUSAL_RU = "Я не могу вам с этим помочь. Я просто языковая модель, и у меня нет нужных данных и возможностей.";
const REFUSAL_RU_2 = "Эта задача не для меня. Я просто генерирую текст.";
const ERROR_EN = "Sorry, something went wrong. Please try your request again.";
const VERDICT_TASK =
  "# NA-498 · Review notes\n\n## Description\n\nReview untouched.md and report.\n\n" +
  'End the report with the verdict JSON line {"verdict":"OK"|"CHANGES","blockers":N}';
const ANSWER_OK = 'Report body.\n{"verdict":"OK","blockers":0}';

let browser;
test.before(async () => {
  browser = await driver.getPlaywright().chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-nonanswer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const turnRecord = (ws) => {
  const [session] = journal.listSessionRecords(ws.state);
  const lastTurn = journal.listTurns(ws.state, session.key).at(-1);
  return {
    session,
    turn: lastTurn.record,
    dir: journal.turnDir(ws.state, session.key, lastTurn.turnNo),
  };
};

const logLines = (stateDir, stage) => {
  const logFile = join(stateDir, "acp-server.log");
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.includes(" " + stage + " "))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
};

const isRepairPrompt = (prompt) => /Correct the previous reply|Дай полный ответ/.test(prompt);

async function withDriverPage(page, fn, extraHooks = {}) {
  const prevPark = process.env.GEMINI_PARK_IDLE;
  const prevStable = process.env.WEB_GEMINI_STABLE_DURATION_MS;
  process.env.GEMINI_PARK_IDLE = "0";
  process.env.WEB_GEMINI_STABLE_DURATION_MS = "60";
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => page,
    ...extraHooks,
  });
  try {
    return await fn();
  } finally {
    _setDriverHooks(null);
    if (prevPark === undefined) delete process.env.GEMINI_PARK_IDLE;
    else process.env.GEMINI_PARK_IDLE = prevPark;
    if (prevStable === undefined) delete process.env.WEB_GEMINI_STABLE_DURATION_MS;
    else process.env.WEB_GEMINI_STABLE_DURATION_MS = prevStable;
  }
}

async function createRoutedPage(t, html) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close().catch(() => {}));
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("https://gemini.google.com/app")) {
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
      return;
    }
    if (url.startsWith("https://gemini.google.com/")) {
      await route.fulfill({ status: 200, contentType: "text/plain", body: "" });
      return;
    }
    await route.abort();
  });
  const page = await context.newPage();
  await page.goto("https://gemini.google.com/app/c_na_fixture", { waitUntil: "domcontentloaded" });
  return page;
}

function buildBasicNonAnswerHtml({
  answerText = REFUSAL_RU,
  pickerText = "Neon",
  tierLabel = "Ultra",
  afterAnswerBadge = "Site footer warning chip",
  createUserQuery = true,
  wrapUserQueryInDisplayNone = false,
} = {}) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Non-Answer Fixture</title></head>
<body>
  <aside id="sidebar">SIDEBAR_SECRET_HISTORY <span class="mavatar-tier-label" style="display:inline-block">${tierLabel}</span></aside>
  <main id="chat">
    <user-query>PREV_TURN_USER_MSG</user-query>
    <model-response><message-content class="model-response-text">PREV_TURN_MODEL_ANSWER</message-content></model-response>
  </main>
  <input-container class="input-area" style="display:block;padding:8px">
    <button class="input-area-switch" aria-label="Выбор режима, сейчас используется ${pickerText}" style="display:inline-block">${pickerText}</button>
    <div id="chips"><file-preview style="display:inline-block;width:100px;height:22px">pkg-secret-task.md</file-preview></div>
    <div id="editor" contenteditable="true" role="textbox" style="display:block;width:400px;height:50px;border:1px solid #ccc"></div>
    <button id="send-btn" class="send-button" aria-label="Send message" style="display:inline-block">Send</button>
  </input-container>
  <script>
    const createUserQuery = ${JSON.stringify(createUserQuery)};
    const wrapHidden = ${JSON.stringify(wrapUserQueryInDisplayNone)};
    const answerText = ${JSON.stringify(answerText)};
    const afterBadge = ${JSON.stringify(afterAnswerBadge)};
    document.getElementById("send-btn").addEventListener("click", () => {
      const chat = document.getElementById("chat");
      const editor = document.getElementById("editor");
      const chips = document.getElementById("chips");
      if (createUserQuery) {
        const uq = document.createElement("user-query");
        uq.textContent = editor.innerText || "";
        while (chips.firstChild) uq.appendChild(chips.firstChild);
        if (wrapHidden) {
          const hiddenWrap = document.createElement("div");
          hiddenWrap.style.display = "none";
          hiddenWrap.appendChild(uq);
          chat.appendChild(hiddenWrap);
        } else {
          chat.appendChild(uq);
        }
      }
      editor.innerHTML = "";
      const mr = document.createElement("model-response");
      mr.innerHTML =
        '<message-content class="model-response-text"></message-content>' +
        '<div class="actions-container"><button aria-label="Copy" style="display:inline-block">Copy</button></div>';
      mr.querySelector("message-content").textContent = answerText;
      chat.appendChild(mr);
      if (afterBadge) {
        const badge = document.createElement("div");
        badge.className = "site-after-chip";
        badge.textContent = afterBadge;
        chat.appendChild(badge);
      }
    });
  </script>
</body>
</html>`;
}

// Helper source for task-provider child processes: simulates real driver evidence
// writing when options.nonAnswerProbe returns non-null.
const EVIDENCE_DRIVER_HELPER_SRC = `
function maybeWriteNonAnswerEvidence(options, response, selection) {
  if (typeof options.nonAnswerProbe !== "function") return null;
  let kind = null;
  try { kind = options.nonAnswerProbe(response); } catch { kind = null; }
  if (!kind) return null;
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const evDir = path.join(options.screenshotDir, "evidence");
  fs.mkdirSync(evDir, { recursive: true, mode: 0o700 });
  const sendNo = Number(options.sendNo) || 1;
  const base = "a" + (options.attempt || 1) + "-s" + sendNo + "-non-answer";
  const shotAbs = path.join(evDir, base + ".png");
  const jsonAbs = path.join(evDir, base + ".json");
  fs.writeFileSync(shotAbs, Buffer.from("\\x89PNG\\r\\n\\x1a\\nFAKE"), { mode: 0o600 });
  const raw = typeof response.rawText === "string" && response.rawText.trim() ? response.rawText : response.text;
  const record = {
    schema: "web-gemini-stall-evidence/1",
    code: null,
    branch: "non-answer",
    at: new Date().toISOString(),
    attempt: options.attempt || 1,
    account: options.accountId,
    thinking: options.thinking,
    stallMs: null,
    elapsedMs: 150,
    sinceProgressMs: null,
    highWindowMs: null,
    lastThoughtAt: null,
    nonAnswer: { kind, chars: String(raw || "").trim().length, generationMs: 120 },
    selection,
    page: {
      targetFound: true,
      hasStopButton: false,
      isGenerating: false,
      isBusyOrThinking: false,
      hasFinishedContent: true,
      hasActiveThinkingOrTool: false,
      statusText: null,
      targetTextLength: String(raw || "").length,
      lastDomChangeAt: null,
      domIdleMs: null,
      visibleTextTail: options.maskText ? options.maskText(String(raw || "")).slice(-500) : null,
      visibleTextSkipped: 0,
      dialogs: [],
      notices: [],
    },
    snapshot: path.relative(options.stateDir, shotAbs),
    errors: [],
  };
  fs.writeFileSync(jsonAbs, JSON.stringify(record, null, 2), { mode: 0o600 });
  return { path: path.relative(options.stateDir, jsonAbs), record };
}
`;

test("a non-answer leaves page evidence", async (t) => {
  const dir = tempDir(t);
  const turnDir = join(dir, "turn-0001");

  // 1. Direct sendPrompt on offline Playwright page: nonAnswerProbe returns "refused" ->
  // writes a1-s1-non-answer.{json,png} with branch: "non-answer", nonAnswer & selection objects,
  // and returns unchanged answer text + nonAnswerEvidence.
  const page = await createRoutedPage(
    t,
    buildBasicNonAnswerHtml({
      answerText: REFUSAL_RU,
      pickerText: "Neon",
      tierLabel: "Ultra",
      afterAnswerBadge: "Site badge after refusal",
    })
  );
  let probeArg = null;
  const res = await withDriverPage(page, () =>
    sendPrompt({
      prompt: "PROMPT_SECRET_MARKER_N4",
      model: "neon",
      thinking: null,
      convId: "c_na_fixture",
      isNewChat: false,
      strict: true,
      strictModel: true,
      requireFullDelivery: true,
      attempt: 1,
      sendNo: 1,
      accountId: "accA",
      stateDir: dir,
      screenshotDir: turnDir,
      maskText: (s) => s,
      nonAnswerProbe: (result) => {
        probeArg = result;
        return "refused";
      },
    })
  );
  assert.equal(probeArg, res, "nonAnswerProbe receives the exact result object returned by sendPrompt");
  assert.equal(String(res.text), REFUSAL_RU);
  assert.ok(res.nonAnswerEvidence, "sendPrompt returns nonAnswerEvidence");

  const jsonFile = join(turnDir, "evidence", "a1-s1-non-answer.json");
  const pngFile = join(turnDir, "evidence", "a1-s1-non-answer.png");
  assert.ok(existsSync(jsonFile), "a1-s1-non-answer.json must exist");
  assert.ok(existsSync(pngFile), "a1-s1-non-answer.png must exist");
  const saved = JSON.parse(readFileSync(jsonFile, "utf8"));
  assert.equal(saved.code, null);
  assert.equal(saved.branch, "non-answer");
  assert.equal(saved.stallMs, null);
  assert.equal(saved.sinceProgressMs, null);
  assert.equal(saved.highWindowMs, null);
  assert.equal(saved.lastThoughtAt, null);
  assert.equal(saved.page.lastDomChangeAt, null);
  assert.equal(saved.page.domIdleMs, null);
  assert.equal(saved.nonAnswer.kind, "refused");
  assert.equal(saved.nonAnswer.chars, REFUSAL_RU.length);
  assert.equal(typeof saved.nonAnswer.generationMs, "number");
  assert.ok(saved.nonAnswer.generationMs >= 0);
  assert.deepEqual(saved.selection, res.selection);
  assert.equal(saved.selection.pickerText, "Neon");
  assert.equal(saved.selection.shown, true);
  assert.ok(saved.snapshot.endsWith("turn-0001/evidence/a1-s1-non-answer.png"));

  // 2. Provider: "refusal on s1 -> §6 restart -> refusal on s2":
  // two records a1-s1-non-answer and a1-s2-non-answer side by side, neither overwritten,
  // no repair request sent, stallEvidence has sendNo, driver:stall logged twice,
  // task:refused carries evidence & selection, outcome line ends with a1-s2-non-answer.json (<= 284 chars).
  const wsRefused = workspace(t, ["a", "b"]);
  const appRefused = provider(
    wsRefused,
    `(options, count) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: count === 1 ? "clicked" : "already", thinkingStep: "clicked",
        pickerText: count === 1 ? "Neon" : "Deeper analysis",
        pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      const response = { text: count === 1 ? ${JSON.stringify(REFUSAL_RU)} : ${JSON.stringify(REFUSAL_RU_2)}, selection };
      const ev = maybeWriteNonAnswerEvidence(options, response, selection);
      if (ev) response.nonAnswerEvidence = ev;
      return response;
    }`
  );
  const respRefused = await appRefused.prompt(await appRefused.session(), VERDICT_TASK);
  assert.ok(respRefused.error, JSON.stringify(respRefused));
  assert.equal(appRefused.requests().length, 2);
  assert.ok(!appRefused.requests().some(({ prompt }) => isRepairPrompt(prompt)), "no repair request sent");
  assert.ok(respRefused.error.message.length <= 284, `outcome message length ${respRefused.error.message.length} <= 284`);
  assert.match(
    respRefused.error.data.reason,
    /^model refused: chars=\d+ generation=\d+m\d+s rounds=0 retried=yes match=phrase evidence=turn-0001\/evidence\/a1-s2-non-answer\.json$/
  );

  const { turn: turnRefused, dir: dirRefused } = turnRecord(wsRefused);
  const evFilesRefused = readdirSync(join(dirRefused, "evidence")).sort();
  assert.deepEqual(evFilesRefused, [
    "a1-s1-non-answer.json",
    "a1-s1-non-answer.png",
    "a1-s2-non-answer.json",
    "a1-s2-non-answer.png",
  ]);
  const s1Json = JSON.parse(readFileSync(join(dirRefused, "evidence", "a1-s1-non-answer.json"), "utf8"));
  const s2Json = JSON.parse(readFileSync(join(dirRefused, "evidence", "a1-s2-non-answer.json"), "utf8"));
  assert.equal(s1Json.nonAnswer.chars, REFUSAL_RU.length, "s1 record was not overwritten by s2");
  assert.equal(s2Json.nonAnswer.chars, REFUSAL_RU_2.length);
  assert.equal(turnRefused.stallEvidence.length, 2);
  assert.deepEqual(turnRefused.stallEvidence.map((e) => e.sendNo), [1, 2]);
  assert.deepEqual(turnRefused.stallEvidence.map((e) => e.branch), ["non-answer", "non-answer"]);

  const stallLogs = logLines(wsRefused.state, "driver:stall");
  assert.equal(stallLogs.length, 2);
  assert.ok(stallLogs[0].evidence.endsWith("turn-0001/evidence/a1-s1-non-answer.json"));
  assert.ok(stallLogs[1].evidence.endsWith("turn-0001/evidence/a1-s2-non-answer.json"));

  const refusedLogs = logLines(wsRefused.state, "task:refused");
  assert.equal(refusedLogs.length, 2);
  assert.ok(refusedLogs[0].evidence.endsWith("turn-0001/evidence/a1-s1-non-answer.json"));
  assert.equal(refusedLogs[0].selection?.pickerText, "Neon");
  assert.ok(refusedLogs[1].evidence.endsWith("turn-0001/evidence/a1-s2-non-answer.json"));
  assert.equal(refusedLogs[1].selection?.pickerText, "Deeper analysis");

  // Also check site error: source=answer outcome string carries evidence path (<= 284 chars).
  const wsErrored = workspace(t, ["a", "b"]);
  const appErrored = provider(
    wsErrored,
    `(options) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      const response = { text: ${JSON.stringify(ERROR_EN)}, selection };
      const ev = maybeWriteNonAnswerEvidence(options, response, selection);
      if (ev) response.nonAnswerEvidence = ev;
      return response;
    }`
  );
  const respErrored = await appErrored.prompt(await appErrored.session(), VERDICT_TASK);
  assert.ok(respErrored.error);
  assert.ok(respErrored.error.message.length <= 284);
  assert.match(
    respErrored.error.data.reason,
    /^site error: source=answer chars=\d+ generation=\d+m\d+s rounds=0 retried=yes evidence=turn-0001\/evidence\/a1-s2-non-answer\.json$/
  );

  // 3. Turn: "substantive answer without verdict (s1, >400 chars) -> repair request gets error phrase (s2, kind: errored)
  // -> restart gets refusal (s3, kind: refused)":
  // exactly 2 records: a1-s2-non-answer and a1-s3-non-answer, NO s1 record.
  const longNoVerdict = "Подробный технический разбор изменений без финальной строки JSON вердикта. ".repeat(8);
  assert.ok(longNoVerdict.length > 400);
  const wsS2S3 = workspace(t, ["a", "b"]);
  const appS2S3 = provider(
    wsS2S3,
    `(options, count) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      const text = count === 1
        ? ${JSON.stringify(longNoVerdict)}
        : count === 2
          ? ${JSON.stringify(ERROR_EN)}
          : ${JSON.stringify(REFUSAL_RU)};
      const response = { text, selection };
      const ev = maybeWriteNonAnswerEvidence(options, response, selection);
      if (ev) response.nonAnswerEvidence = ev;
      return response;
    }`
  );
  const respS2S3 = await appS2S3.prompt(await appS2S3.session(), VERDICT_TASK);
  assert.ok(respS2S3.error);
  assert.equal(appS2S3.requests().length, 3);
  assert.ok(isRepairPrompt(appS2S3.requests()[1].prompt), "s2 was a repair request");
  assert.ok(!isRepairPrompt(appS2S3.requests()[2].prompt), "s3 was a fresh restart");
  assert.match(
    respS2S3.error.data.reason,
    /^model refused: chars=\d+ generation=\d+m\d+s rounds=0 retried=yes match=phrase evidence=turn-0001\/evidence\/a1-s3-non-answer\.json$/
  );
  const { turn: turnS2S3, dir: dirS2S3 } = turnRecord(wsS2S3);
  const s2s3Files = readdirSync(join(dirS2S3, "evidence")).sort();
  assert.deepEqual(s2s3Files, [
    "a1-s2-non-answer.json",
    "a1-s2-non-answer.png",
    "a1-s3-non-answer.json",
    "a1-s3-non-answer.png",
  ]);
  const recS2 = JSON.parse(readFileSync(join(dirS2S3, "evidence", "a1-s2-non-answer.json"), "utf8"));
  const recS3 = JSON.parse(readFileSync(join(dirS2S3, "evidence", "a1-s3-non-answer.json"), "utf8"));
  assert.equal(recS2.nonAnswer.kind, "errored");
  assert.equal(recS3.nonAnswer.kind, "refused");
  assert.equal(turnS2S3.stallEvidence.length, 2, "at most two non-answer records in one turn");
  assert.deepEqual(turnS2S3.stallEvidence.map((e) => e.sendNo), [2, 3]);

  // 4. Non-answer record never substitutes the outcome line of another failure:
  //    (a) "refusal -> restart -> stall whose evidence collection failed" => stalled (target-lost): ... evidence=none
  const wsStallNoRetry = workspace(t, ["a"]);
  const appStallNoRetry = provider(
    wsStallNoRetry,
    `async (options, count) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      if (count === 1) {
        const response = { text: ${JSON.stringify(REFUSAL_RU)}, selection };
        const ev = maybeWriteNonAnswerEvidence(options, response, selection);
        if (ev) response.nonAnswerEvidence = ev;
        return response;
      }
      await new Promise((r) => setTimeout(r, 1600));
      const err = new Error("generation stalled");
      err.code = "WEB_GEMINI_STALLED";
      err.selection = selection;
      throw err;
    }`,
    { env: { WEB_GEMINI_SEND_DEADLINE_MS: "2000", WEB_GEMINI_SESSION_CAP_MS: "120000" } }
  );
  const respStallAfter = await appStallNoRetry.prompt(await appStallNoRetry.session(), VERDICT_TASK);
  assert.ok(respStallAfter.error);
  assert.equal(respStallAfter.error.data.reason, "stalled (target-lost): evidence=none");
  assert.doesNotMatch(respStallAfter.error.message, /-non-answer\.json/);

  //    (b) "refusal -> turn deadline expired before the next send" => legacy deadline reason, no -non-answer.json
  const wsDeadlineAfter = workspace(t, ["a", "b"]);
  writeFileSync(wsDeadlineAfter.pool, JSON.stringify({
    accounts: [{ id: "a", cdpPort: 32100 }, { id: "b", cdpPort: 32101 }],
    accountOrder: { neon: ["a", "b"] },
  }));
  writeFileSync(join(wsDeadlineAfter.state, "accounts-state.json"), JSON.stringify({
    accounts: {},
    leases: { b: { pid: process.pid, acquiredMs: Date.now(), startedMs: Date.now(), cdp: "32101", model: "neon", site: "gemini" } },
  }));
  const appDeadlineAfter = provider(
    wsDeadlineAfter,
    `async (options, count) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      if (count === 1) {
        const response = { text: ${JSON.stringify(REFUSAL_RU)}, selection };
        const ev = maybeWriteNonAnswerEvidence(options, response, selection);
        if (ev) response.nonAnswerEvidence = ev;
        // PLUG-598: after restart, the current stage deadline is now + 800ms.
        // Account "b" stays busy past that deadline so the turn expires between
        // Send 1 (refusal) and Send 2 (never started), exercising inner-agent §7.4.5.
        await new Promise((r) => setTimeout(r, 900));
        return response;
      }
      return { text: ${JSON.stringify(ANSWER_OK)}, selection };
    }`,
    { env: { WEB_GEMINI_SEND_DEADLINE_MS: "800", WEB_GEMINI_SESSION_CAP_MS: "120000" } }
  );
  const respDeadlineAfter = await appDeadlineAfter.prompt(await appDeadlineAfter.session(), VERDICT_TASK);
  assert.ok(respDeadlineAfter.error, JSON.stringify(respDeadlineAfter));
  assert.equal(appDeadlineAfter.requests().length, 1, "deadline expired before the second send");
  assert.equal(respDeadlineAfter.error.data.reason, "deadline exceeded");
  assert.doesNotMatch(respDeadlineAfter.error.message, /-non-answer\.json/);
  assert.ok(respDeadlineAfter.error.message.length <= 284);
});

test("evidence collection never changes the outcome", async (t) => {
  const dir = tempDir(t);
  const verdictContext = {
    verdict: new Map([
      ["verdict", { kind: "enum", values: ["OK", "CHANGES"] }],
      ["blockers", { kind: "number", values: [] }],
    ]),
    research: false,
    write: false,
    settings: { maskResponse: (s) => s },
  };
  const probeForVerdictTask = (result) => classifyTaskNonAnswer(result, { context: verdictContext, write: false })?.kind ?? null;

  // 1. Working answers never trigger evidence collection:
  //    - single tool call
  //    - parsed verdict (including short single-line verdict)
  //    - file envelope
  //    - reply with generated files (`files` non-empty or `hasGeneratedFile: true`) even if text is a refusal phrase
  //    - non-empty `rawText` wins over `text` (refusal only in `text` -> no record; refusal only in `rawText` -> record)
  const workingCases = [
    { name: "tool-call", res: { text: '<tool name="read_file" path="untouched.md"/>' } },
    { name: "verdict", res: { text: 'Замечаний нет.\n{"verdict":"OK","blockers":0}' } },
    { name: "short-verdict-only", res: { text: '{"verdict":"OK","blockers":0}' } },
    {
      name: "file-envelope",
      res: {
        text: 'BBG-n1-ENVELOPE\n{"format":"web-gemini-files-v2","nonce":"n1","commitMessage":"msg","files":[]}\nBBG-n1-CLOSE',
      },
    },
    { name: "generated-files-array", res: { text: REFUSAL_RU, files: [{ name: "out.txt", path: "/tmp/out.txt" }] } },
    { name: "hasGeneratedFile-flag", res: { text: REFUSAL_RU, files: [], hasGeneratedFile: true } },
    { name: "rawText-valid-text-refusal", res: { text: REFUSAL_RU, rawText: ANSWER_OK } },
  ];
  for (const item of workingCases) {
    assert.equal(probeForVerdictTask(item.res), null, `${item.name} must not be classified as non-answer`);
  }
  assert.equal(
    probeForVerdictTask({ text: ANSWER_OK, rawText: REFUSAL_RU }),
    "refused",
    "refusal in non-empty rawText must be classified as non-answer"
  );

  // Verify through driver sendPrompt (`runTurn` hook) that rawText wins over text and generated files leave no record.
  const subRawWins = join(dir, "turn-raw-wins");
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => ({
      url: () => "http://127.0.0.1/app",
      goto: async () => {},
      screenshot: async () => Buffer.from("PNG"),
      evaluate: async () => null,
    }),
    runTurn: async () => ({ text: REFUSAL_RU, rawText: ANSWER_OK, convId: "c1" }),
  });
  try {
    const r = await sendPrompt({
      prompt: "test",
      stateDir: dir,
      screenshotDir: subRawWins,
      maskText: (s) => s,
      nonAnswerProbe: probeForVerdictTask,
    });
    assert.equal(r.nonAnswerEvidence, undefined);
    assert.equal(existsSync(join(subRawWins, "evidence")), false);
  } finally {
    _setDriverHooks(null);
  }

  const subRawRefusal = join(dir, "turn-0011");
  const pageForRawRefusal = await createRoutedPage(t, buildBasicNonAnswerHtml({ answerText: ANSWER_OK }));
  const prevParkRaw = process.env.GEMINI_PARK_IDLE;
  process.env.GEMINI_PARK_IDLE = "0";
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => pageForRawRefusal,
    runTurn: async (p) => {
      await p.evaluate(() => {
        const uq = document.createElement("user-query");
        uq.textContent = "user msg";
        document.getElementById("chat").appendChild(uq);
        const mr = document.createElement("model-response");
        mr.textContent = "Answer on page";
        document.getElementById("chat").appendChild(mr);
      });
      return { text: ANSWER_OK, rawText: REFUSAL_RU, convId: "c1" };
    },
  });
  try {
    const r = await sendPrompt({
      prompt: "test",
      stateDir: dir,
      screenshotDir: subRawRefusal,
      maskText: (s) => s,
      nonAnswerProbe: probeForVerdictTask,
    });
    assert.ok(r.nonAnswerEvidence, "refusal in rawText leaves evidence");
    assert.ok(existsSync(join(subRawRefusal, "evidence", "a1-s1-non-answer.json")));
  } finally {
    _setDriverHooks(null);
    if (prevParkRaw === undefined) delete process.env.GEMINI_PARK_IDLE;
    else process.env.GEMINI_PARK_IDLE = prevParkRaw;
  }

  // Short reply with a parsed verdict line finishes `passed` with zero `non-answer` records.
  const wsShortVerdict = workspace(t, ["a"]);
  const appShortVerdict = provider(
    wsShortVerdict,
    `(options) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      };
      const response = { text: 'Кратко: всё ок.\\n{"verdict":"OK","blockers":0}', selection };
      const ev = maybeWriteNonAnswerEvidence(options, response, selection);
      if (ev) response.nonAnswerEvidence = ev;
      return response;
    }`
  );
  const resShortVerdict = await appShortVerdict.prompt(await appShortVerdict.session(), VERDICT_TASK);
  assert.equal(resShortVerdict.result?.stopReason, "end_turn", JSON.stringify(resShortVerdict.error));
  const { turn: turnShortV, dir: dirShortV } = turnRecord(wsShortVerdict);
  assert.equal(turnShortV.outcome, "passed");
  assert.equal(turnShortV.stallEvidence ?? undefined, undefined);
  assert.equal(existsSync(join(dirShortV, "evidence")), false);

  // 2. Collection failures (probe throws, screenshot fails, record fails to write) never change
  // answer text, §6 restart, refusalRetries, or turn outcome (`evidence=none` or record with `errors`).
  //    (a) Probe throws inside driver -> sendPrompt still returns exact text, no evidence file;
  //        in provider, §6 restarts once and fails with evidence=none and refusalRetries === 1.
  const turnProbeThrows = join(dir, "turn-probe-throws");
  const pageProbeThrows = await createRoutedPage(t, buildBasicNonAnswerHtml({ answerText: REFUSAL_RU }));
  const resProbeThrows = await withDriverPage(pageProbeThrows, () =>
    sendPrompt({
      prompt: "Probe throws",
      convId: "c_na_fixture",
      isNewChat: false,
      stateDir: dir,
      screenshotDir: turnProbeThrows,
      maskText: (s) => s,
      nonAnswerProbe: () => {
        throw new Error("boom in probe");
      },
    })
  );
  assert.equal(String(resProbeThrows.text), REFUSAL_RU);
  assert.equal(resProbeThrows.nonAnswerEvidence, undefined);
  assert.equal(existsSync(join(turnProbeThrows, "evidence")), false);

  //    (b) Screenshot fails -> JSON record is still written with snapshot: null and errors populated.
  const turnShotFail = join(dir, "turn-shot-fail");
  const pageShotFail = await createRoutedPage(t, buildBasicNonAnswerHtml({ answerText: REFUSAL_RU }));
  const origShot = pageShotFail.screenshot.bind(pageShotFail);
  pageShotFail.screenshot = async () => {
    throw new Error("simulated screenshot failure");
  };
  let resShotFail;
  try {
    resShotFail = await withDriverPage(pageShotFail, () =>
      sendPrompt({
        prompt: "Screenshot throws",
        convId: "c_na_fixture",
        isNewChat: false,
        stateDir: dir,
        screenshotDir: turnShotFail,
        maskText: (s) => s,
        nonAnswerProbe: () => "refused",
      })
    );
  } finally {
    pageShotFail.screenshot = origShot;
  }
  assert.equal(String(resShotFail.text), REFUSAL_RU);
  assert.ok(resShotFail.nonAnswerEvidence);
  assert.equal(resShotFail.nonAnswerEvidence.record.snapshot, null);
  assert.ok(resShotFail.nonAnswerEvidence.record.errors.some((e) => e.includes("simulated screenshot failure")));

  //    (c) Record write fails + provider end-to-end when driver returns no evidence ->
  //        restart per §6, refusalRetries === 1, outcome failed with evidence=none,
  //        and res.generationMs comes from submit->answer-end (excluding upload) even without evidence.
  const turnWriteFail = join(dir, "turn-write-fail");
  mkdirSync(turnWriteFail, { recursive: true });
  const slowUploadFile = join(turnWriteFail, "pkg.md");
  writeFileSync(slowUploadFile, "package body");
  // Place a regular file named "evidence" so mkdir/write inside turnWriteFail/evidence fails!
  writeFileSync(join(turnWriteFail, "evidence"), "not-a-directory");
  const pageWriteFail = await createRoutedPage(t, buildBasicNonAnswerHtml({ answerText: REFUSAL_RU }));
  const sendCallStarted = Date.now();
  const resWriteFail = await withDriverPage(
    pageWriteFail,
    () =>
      sendPrompt({
        prompt: "Disk write fails",
        convId: "c_na_fixture",
        isNewChat: false,
        files: [slowUploadFile],
        stateDir: dir,
        screenshotDir: turnWriteFail,
        maskText: (s) => s,
        nonAnswerProbe: () => "refused",
      }),
    {
      attachFile: async () => {
        await new Promise((r) => setTimeout(r, 1100));
      },
    }
  );
  const sendCallElapsed = Date.now() - sendCallStarted;
  assert.equal(String(resWriteFail.text), REFUSAL_RU);
  assert.equal(resWriteFail.nonAnswerEvidence, undefined);
  assert.ok(sendCallElapsed >= 1050, `sendPrompt with upload took ${sendCallElapsed}ms`);
  assert.equal(typeof resWriteFail.generationMs, "number");
  assert.ok(
    resWriteFail.generationMs >= 0 && resWriteFail.generationMs < 1000,
    `driver generationMs (${resWriteFail.generationMs}ms) excludes pre-submit upload (${sendCallElapsed}ms)`
  );

  const wsWriteFail = workspace(t, ["a", "b"]);
  const appWriteFail = provider(
    wsWriteFail,
    `(options) => {
      try { options.nonAnswerProbe({ text: ${JSON.stringify(REFUSAL_RU)}, generationMs: 7000 }); } catch {}
      // Simulate failed evidence write: driver returns answer + unified generationMs without nonAnswerEvidence.
      return { text: ${JSON.stringify(REFUSAL_RU)}, generationMs: 7000 };
    }`
  );
  const respWriteFail = await appWriteFail.prompt(await appWriteFail.session(), VERDICT_TASK);
  assert.ok(respWriteFail.error);
  assert.equal(appWriteFail.requests().length, 2, "restarted once per §6");
  assert.equal(turnRecord(wsWriteFail).turn.budgets.refusalRetries, 1);
  assert.match(respWriteFail.error.data.reason, /^model refused: chars=\d+ generation=0m7s rounds=0 retried=yes match=phrase evidence=none$/);
  assert.deepEqual(logLines(wsWriteFail.state, "task:refused").map((e) => e.generationMs), [7000, 7000]);

  // 3. Without option (regular chat) and with SITE = "aistudio": no collection, outcome lines unchanged.
  const chatNoProbe = await studioServer(t, {
    task: false,
    accounts: ["a"],
    env: { WEB_GEMINI_SITE: "gemini" },
    model: `(call, options) => {
      if (options.nonAnswerProbe) throw new Error("regular chat must not pass nonAnswerProbe");
      const text = "hasProbe=" + String(typeof options.nonAnswerProbe === "function");
      options.onChunk?.(text);
      return { text };
    }`,
  });
  const chatSid = await chatNoProbe.newSession();
  const chatOut = await chatNoProbe.prompt(chatSid, "Hello");
  assert.equal(chatOut.result?.stopReason, "end_turn");
  assert.equal(
    chatNoProbe.updates.some((u) => JSON.stringify(u).includes("hasProbe=false")),
    true,
    "regular chat must not pass nonAnswerProbe"
  );
  assert.equal(logLines(chatNoProbe.state, "driver:stall").length, 0);

  const wsStudio = workspace(t, ["a", "b"]);
  const appStudio = provider(
    wsStudio,
    `(options) => {
      if (options.nonAnswerProbe) throw new Error("aistudio must not pass nonAnswerProbe");
      return { text: ${JSON.stringify(REFUSAL_RU)} };
    }`,
    { env: { WEB_GEMINI_SITE: "aistudio" } }
  );
  const respStudio = await appStudio.prompt(await appStudio.session(), VERDICT_TASK);
  assert.ok(respStudio.error);
  assert.match(respStudio.error.data.reason, /^model refused: chars=\d+ generation=\d+m\d+s rounds=0 retried=yes match=phrase evidence=none$/);
  assert.equal(logLines(wsStudio.state, "driver:stall").length, 0);

  // 4. Privacy & boundary-crossing masking before 500-char truncation + hidden user-query container:
  //    - JSON record and driver:stall contain neither sent message marker, attachment filename,
  //      sidebar marker, nor earlier user/model messages (both normal user-query and user-query inside display:none);
  //    - secret crossing the last-500-char boundary is masked in full before slicing;
  //    - screenshot PNG is still captured normally.
  const boundarySecret = SYNTHETIC_NPM_EXAMPLE_TOKEN; // 40-char synthetic npm token from leak-samples.ts recognized by maskForWeb
  assert.equal(boundarySecret.length, 40);
  assert.equal(maskForWeb(boundarySecret), "[скрыто: api-key]");
  const postAnswerSuffix = "W".repeat(460) + " TAIL_END_BADGE"; // 475 chars after 40-char secret + 1 space -> 516 raw chars (>500), 493 masked chars (17+1+475 <=500)
  const boundaryBadge = `Notice with ${boundarySecret} ${postAnswerSuffix}`;

  for (const hiddenUq of [false, true]) {
    const subTurn = join(dir, hiddenUq ? "turn-0022" : "turn-0021");
    const p = await createRoutedPage(
      t,
      buildBasicNonAnswerHtml({
        answerText: REFUSAL_RU,
        afterAnswerBadge: boundaryBadge,
        wrapUserQueryInDisplayNone: hiddenUq,
      })
    );
    const r = await withDriverPage(p, () =>
      sendPrompt({
        prompt: "USER_SENT_SECRET_PROMPT_MARKER",
        convId: "c_na_fixture",
        isNewChat: false,
        stateDir: dir,
        screenshotDir: subTurn,
        maskText: maskForWeb,
        nonAnswerProbe: () => "refused",
      })
    );
    const recJsonText = readFileSync(join(subTurn, "evidence", "a1-s1-non-answer.json"), "utf8");
    const rec = JSON.parse(recJsonText);
    const tail = rec.page.visibleTextTail;
    assert.ok(typeof tail === "string" && tail.length <= 500, "tail is at most 500 chars");
    assert.ok(tail.includes("TAIL_END_BADGE"), "after-answer site badge is in tail");
    assert.ok(tail.includes("[скрыто: api-key]"), "boundary-crossing secret was masked in full before slicing");
    // Check that NO 6-char substring of the raw token body survived anywhere in the JSON record:
    const rawSecretBody = boundarySecret.slice(4);
    for (let i = 0; i <= rawSecretBody.length - 6; i++) {
      const frag = rawSecretBody.slice(i, i + 6);
      assert.equal(recJsonText.includes(frag), false, `secret fragment "${frag}" must not appear in JSON`);
    }
    for (const forbidden of [
      "USER_SENT_SECRET_PROMPT_MARKER",
      "pkg-secret-task.md",
      "SIDEBAR_SECRET_HISTORY",
      "PREV_TURN_USER_MSG",
      "PREV_TURN_MODEL_ANSWER",
    ]) {
      assert.equal(recJsonText.includes(forbidden), false, `${forbidden} (hiddenUq=${hiddenUq}) must not leak into JSON`);
    }
    // Screenshot is unaffected by the text exclusion rule and is a real PNG image.
    const shotBytes = readFileSync(join(dir, rec.snapshot));
    assert.deepEqual(shotBytes.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    void r;
  }

  // Also verify no prompt/filename leaks into driver:stall log line in acp-server.log.
  const wsPrivacy = workspace(t, ["a", "b"]);
  const appPrivacy = provider(
    wsPrivacy,
    `(options) => {
      ${EVIDENCE_DRIVER_HELPER_SRC}
      const selection = {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 1,
      };
      const response = { text: ${JSON.stringify(REFUSAL_RU)}, selection };
      const ev = maybeWriteNonAnswerEvidence(options, response, selection);
      if (ev) response.nonAnswerEvidence = ev;
      return response;
    }`
  );
  await appPrivacy.prompt(
    await appPrivacy.session(),
    VERDICT_TASK + "\n\nUNIQUE_TASK_BODY_MARKER_7711 attachment-secret-9911.md"
  );
  const fullServerLog = readFileSync(join(wsPrivacy.state, "acp-server.log"), "utf8");
  for (const line of fullServerLog.split("\n").filter((l) => l.includes("driver:stall"))) {
    assert.equal(line.includes("UNIQUE_TASK_BODY_MARKER_7711"), false);
    assert.equal(line.includes("attachment-secret-9911.md"), false);
  }

  // 5. First fixture page (slots, display:none, display:contents, direct text node, SVG, open shadow roots -> visibleTextSkipped: 4)
  // AND inertness check (MutationObserver === 0, object/embed/iframe network requests === 0, cloneNode === 0,
  // iframe count, scroll, document.activeElement and selection unchanged).
  const httpHits = { total: 0, byPath: {} };
  const page1Html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>N5 Page 1</title></head>
<body style="min-height:1800px;margin:0">
  <aside id="sidebar">SIDEBAR_LABEL_P1 <span class="mavatar-tier-label">Ultra</span></aside>
  <div id="scroll-box" style="height:60px;overflow:auto;border:1px solid #999">
    <div style="height:240px">Scrollable pre-history</div>
  </div>
  <div id="embedded-media">
    <object data="/res/object.html" type="text/html" width="50" height="25"></object>
    <embed src="/res/embed.html" type="text/html" width="50" height="25">
    <iframe src="/res/frame.html" width="50" height="25"></iframe>
  </div>
  <button id="focus-keeper" type="button">Keep Focus Here</button>
  <p id="selection-keeper">Preserved user selection range</p>
  <main id="chat">
    <user-query>EARLIER_UQ_P1</user-query>
    <model-response><message-content class="model-response-text">EARLIER_MR_P1</message-content></model-response>
  </main>
  <input-container class="input-area" style="display:block">
    <button class="input-area-switch" aria-label="Mode picker, currently Neon" style="display:inline-block">Neon</button>
    <div id="chips"><file-preview style="display:inline-block;width:90px;height:20px">secret-upload-p1.md</file-preview></div>
    <div id="editor" contenteditable="true" role="textbox" style="display:block;width:400px;height:50px"></div>
    <button id="send-btn" class="send-button" aria-label="Send message" style="display:inline-block">Send</button>
  </input-container>
  <script>
    document.getElementById("send-btn").addEventListener("click", () => {
      const chat = document.getElementById("chat");
      const editor = document.getElementById("editor");
      const chips = document.getElementById("chips");

      const uq = document.createElement("user-query");
      uq.textContent = editor.innerText || "";
      while (chips.firstChild) uq.appendChild(chips.firstChild);
      editor.innerHTML = "";
      chat.appendChild(uq);

      const mr = document.createElement("model-response");
      mr.innerHTML =
        '<message-content class="model-response-text">' + ${JSON.stringify(REFUSAL_RU)} + '</message-content>' +
        '<div class="actions-container"><button aria-label="Copy" style="display:inline-block">Copy</button></div>';
      chat.appendChild(mr);

      const siteChip = document.createElement("div");
      siteChip.className = "after-site-chip";
      siteChip.textContent = "AFTER_ANSWER_SITE_CHIP";
      chat.appendChild(siteChip);

      // (1) Direct non-whitespace text node in traversed container (#chat): skipped (+1)
      chat.appendChild(document.createTextNode(" DIRECT_CONTAINER_SKIPPED_NODE "));

      // (2) Sibling SVG element without string innerText: skipped (+1)
      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("width", "20");
      svg.setAttribute("height", "20");
      const svgText = document.createElementNS(svgNS, "text");
      svgText.textContent = "SVG_SKIPPED_LABEL";
      svg.appendChild(svgText);
      chat.appendChild(svg);

      // (3) Read element with open shadowRoot AND named slot: skipped (+1)
      // Slotted child enters tail; unassigned light child and intrinsic shadow text do NOT enter tail.
      const slottedHost = document.createElement("div");
      slottedHost.id = "slotted-open-host";
      const slottedChild = document.createElement("span");
      slottedChild.setAttribute("slot", "shown");
      slottedChild.textContent = "SLOTTED_LIGHT_INCLUDED";
      const unassignedChild = document.createElement("span");
      unassignedChild.textContent = "UNASSIGNED_LIGHT_EXCLUDED";
      slottedHost.appendChild(slottedChild);
      slottedHost.appendChild(unassignedChild);
      const srHost = slottedHost.attachShadow({ mode: "open" });
      srHost.innerHTML = '<span>OPEN_SHADOW_HOST_EXCLUDED</span><slot name="shown"></slot>';
      chat.appendChild(slottedHost);

      // Element with display: none -> not in tail, not counted in skipped
      const hiddenDiv = document.createElement("div");
      hiddenDiv.style.display = "none";
      hiddenDiv.textContent = "DISPLAY_NONE_EXCLUDED";
      chat.appendChild(hiddenDiv);

      // Separate display: contents wrapper WITHOUT shadowRoot -> child text enters tail (+0)
      const contentsPlain = document.createElement("div");
      contentsPlain.style.display = "contents";
      const contentsChild = document.createElement("span");
      contentsChild.textContent = "CONTENTS_WRAPPER_CHILD_INCLUDED";
      contentsPlain.appendChild(contentsChild);
      chat.appendChild(contentsPlain);

      // (4) Traversed container with display: contents AND open shadowRoot -> skipped (+1), shadow text excluded
      const contentsShadow = document.createElement("div");
      contentsShadow.id = "contents-open-shadow";
      contentsShadow.style.display = "contents";
      const srContents = contentsShadow.attachShadow({ mode: "open" });
      srContents.innerHTML = '<span>OPEN_SHADOW_CONTENTS_EXCLUDED</span>';
      chat.appendChild(contentsShadow);

      // Prepare scroll, focus, and selection once answer is rendered; exact baseline
      // and MutationObserver are armed in nonAnswerProbe right when evidence collection begins.
      window.scrollTo(0, 140);
      document.getElementById("scroll-box").scrollTop = 55;
      document.getElementById("focus-keeper").focus();
      const range = document.createRange();
      range.selectNodeContents(document.getElementById("selection-keeper"));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
  </script>
</body>
</html>`;

  const localSrv = http.createServer((req, res) => {
    const p = new URL(req.url, "http://127.0.0.1").pathname;
    httpHits.total += 1;
    httpHits.byPath[p] = (httpHits.byPath[p] || 0) + 1;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (p === "/app") res.end(page1Html);
    else res.end(`<!doctype html><html><body>Embedded ${p}</body></html>`);
  });
  await new Promise((resolve) => localSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => localSrv.close());
  const localPort = localSrv.address().port;

  const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => ctx1.close().catch(() => {}));
  const page1 = await ctx1.newPage();
  await page1.goto(`http://127.0.0.1:${localPort}/app`, { waitUntil: "load" });
  assert.equal(httpHits.byPath["/res/object.html"], 1);
  assert.equal(httpHits.byPath["/res/embed.html"], 1);
  assert.equal(httpHits.byPath["/res/frame.html"], 1);

  let hitsAtCollectionStart = null;
  const pageRequestsDuringCollection = [];
  let collectingNow = false;
  page1.on("request", (req) => {
    if (collectingNow) pageRequestsDuringCollection.push(req.url());
  });

  const turnPage1 = join(dir, "turn-0031");
  const resPage1 = await withDriverPage(page1, () =>
    sendPrompt({
      prompt: "PAGE1_SENT_PROMPT_TOKEN",
      model: "neon",
      thinking: null,
      convId: null,
      isNewChat: false,
      strict: true,
      strictModel: true,
      requireFullDelivery: true,
      stateDir: dir,
      screenshotDir: turnPage1,
      maskText: (s) => s,
      nonAnswerProbe: async () => {
        await page1.evaluate(() => {
          window.__cloneCount = 0;
          if (!window.__cloneWrapped) {
            window.__cloneWrapped = true;
            const origClone = Node.prototype.cloneNode;
            Node.prototype.cloneNode = function (...args) {
              window.__cloneCount += 1;
              return origClone.apply(this, args);
            };
          }
          window.__beforeState = {
            iframes: document.querySelectorAll("iframe").length,
            scrollY: window.scrollY,
            scrollX: window.scrollX,
            boxScrollTop: document.getElementById("scroll-box").scrollTop,
            activeId: document.activeElement && document.activeElement.id,
            selectionText: window.getSelection().toString(),
            rangeCount: window.getSelection().rangeCount,
          };
          window.__mutationRecords = 0;
          window.__mo = new MutationObserver((records) => {
            window.__mutationRecords += records.length;
          });
          window.__mo.observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        });
        hitsAtCollectionStart = { total: httpHits.total, byPath: { ...httpHits.byPath } };
        collectingNow = true;
        return "refused";
      },
    })
  );
  collectingNow = false;

  // Verify zero network requests, zero DOM mutations, zero cloneNode calls, and unchanged UI state during collection:
  assert.deepEqual(pageRequestsDuringCollection, [], "zero network requests during evidence collection");
  assert.deepEqual(httpHits, hitsAtCollectionStart, "object, embed, and iframe were not re-requested");
  const afterState = await page1.evaluate(() => {
    window.__mo?.disconnect();
    return {
      mutationRecords: window.__mutationRecords,
      cloneCount: window.__cloneCount,
      before: window.__beforeState,
      after: {
        iframes: document.querySelectorAll("iframe").length,
        scrollY: window.scrollY,
        scrollX: window.scrollX,
        boxScrollTop: document.getElementById("scroll-box").scrollTop,
        activeId: document.activeElement && document.activeElement.id,
        selectionText: window.getSelection().toString(),
        rangeCount: window.getSelection().rangeCount,
      },
    };
  });
  assert.equal(afterState.mutationRecords, 0, "MutationObserver received zero records during collection");
  assert.equal(afterState.cloneCount, 0, "no cloneNode calls during collection");
  assert.deepEqual(afterState.after, afterState.before, "iframe count, scroll, activeElement, and selection are unchanged");

  // Verify Page 1 tail contents and visibleTextSkipped === 4:
  const recPage1 = resPage1.nonAnswerEvidence.record;
  assert.equal(recPage1.page.visibleTextSkipped, 4, "Page 1 must report visibleTextSkipped: 4");
  const tail1 = recPage1.page.visibleTextTail;
  for (const expectedInTail of [
    REFUSAL_RU,
    "AFTER_ANSWER_SITE_CHIP",
    "SLOTTED_LIGHT_INCLUDED",
    "CONTENTS_WRAPPER_CHILD_INCLUDED",
  ]) {
    assert.ok(tail1.includes(expectedInTail), `Page 1 tail must include "${expectedInTail}", got: ${tail1}`);
  }
  for (const excludedFromTail of [
    "PAGE1_SENT_PROMPT_TOKEN",
    "secret-upload-p1.md",
    "SIDEBAR_LABEL_P1",
    "EARLIER_UQ_P1",
    "EARLIER_MR_P1",
    "UNASSIGNED_LIGHT_EXCLUDED",
    "DISPLAY_NONE_EXCLUDED",
    "DIRECT_CONTAINER_SKIPPED_NODE",
    "SVG_SKIPPED_LABEL",
    "OPEN_SHADOW_HOST_EXCLUDED",
    "OPEN_SHADOW_CONTENTS_EXCLUDED",
    "Preserved user selection range",
  ]) {
    assert.equal(tail1.includes(excludedFromTail), false, `Page 1 tail must NOT include "${excludedFromTail}", got: ${tail1}`);
  }

  // 6. Separate second fixture page:
  //    (1) open shadowRoot on the container holding the last user-query
  //    (2) open shadowRoot on a display:contents container standing BEFORE the last user-query
  //    Together they yield page.visibleTextSkipped: 2.
  const page2Html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>N5 Page 2</title></head>
<body>
  <div id="early-contents-shadow" style="display:contents"><span>EARLY_BEFORE_TEXT</span></div>
  <div id="chat-shadow-container"></div>
  <input-container class="input-area" style="display:block">
    <button class="input-area-switch" aria-label="Mode picker, currently Neon" style="display:inline-block">Neon</button>
    <div id="editor" contenteditable="true" role="textbox" style="display:block;width:400px;height:50px"></div>
    <button id="send-btn" class="send-button" aria-label="Send message" style="display:inline-block">Send</button>
  </input-container>
  <script>
    const early = document.getElementById("early-contents-shadow");
    const srEarly = early.attachShadow({ mode: "open" });
    srEarly.innerHTML = '<span>EARLY_SHADOW_INTRINSIC</span><slot></slot>';

    const chatHost = document.getElementById("chat-shadow-container");
    const srChat = chatHost.attachShadow({ mode: "open" });
    srChat.innerHTML = '<span>CHAT_CONTAINER_SHADOW_INTRINSIC</span><slot></slot>';

    document.getElementById("send-btn").addEventListener("click", () => {
      const editor = document.getElementById("editor");
      const uq = document.createElement("user-query");
      uq.textContent = editor.innerText || "";
      editor.innerHTML = "";
      chatHost.appendChild(uq);

      const mr = document.createElement("model-response");
      mr.innerHTML =
        '<message-content class="model-response-text">' + ${JSON.stringify(REFUSAL_RU)} + '</message-content>' +
        '<div class="actions-container"><button aria-label="Copy" style="display:inline-block">Copy</button></div>';
      chatHost.appendChild(mr);
    });
  </script>
</body>
</html>`;
  const page2 = await createRoutedPage(t, page2Html);
  const turnPage2 = join(dir, "turn-0032");
  const resPage2 = await withDriverPage(page2, () =>
    sendPrompt({
      prompt: "PAGE2_SENT_PROMPT_TOKEN",
      model: "neon",
      convId: "c_na_fixture",
      isNewChat: false,
      stateDir: dir,
      screenshotDir: turnPage2,
      maskText: (s) => s,
      nonAnswerProbe: () => "refused",
    })
  );
  const recPage2 = resPage2.nonAnswerEvidence.record;
  assert.equal(recPage2.page.visibleTextSkipped, 2, "Page 2 must report visibleTextSkipped: 2");
  assert.ok(recPage2.page.visibleTextTail.includes(REFUSAL_RU));
  assert.equal(recPage2.page.visibleTextTail.includes("PAGE2_SENT_PROMPT_TOKEN"), false);
  assert.equal(recPage2.page.visibleTextTail.includes("EARLY_BEFORE_TEXT"), false);
  assert.equal(recPage2.page.visibleTextTail.includes("EARLY_SHADOW_INTRINSIC"), false);
  assert.equal(recPage2.page.visibleTextTail.includes("CHAT_CONTAINER_SHADOW_INTRINSIC"), false);

  // 7. Page without any `user-query`: visibleTextTail === null and "sent message not found" in errors.
  const noUqHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>No user-query page</title></head>
<body>
  <aside>SIDEBAR_NO_UQ</aside>
  <div class="changed-user-bubble">NO_UQ_PROMPT_SECRET</div>
  <model-response><message-content class="model-response-text">${REFUSAL_RU}</message-content></model-response>
</body>
</html>`;
  const pageNoUq = await createRoutedPage(t, noUqHtml);
  const turnNoUq = join(dir, "turn-0033");
  const prevParkNoUq = process.env.GEMINI_PARK_IDLE;
  process.env.GEMINI_PARK_IDLE = "0";
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => pageNoUq,
    runTurn: async () => ({ text: REFUSAL_RU, convId: "c_na_fixture" }),
  });
  let resNoUq;
  try {
    resNoUq = await sendPrompt({
      prompt: "NO_UQ_PROMPT_SECRET",
      model: "neon",
      convId: "c_na_fixture",
      isNewChat: false,
      stateDir: dir,
      screenshotDir: turnNoUq,
      maskText: (s) => s,
      nonAnswerProbe: () => "refused",
    });
  } finally {
    _setDriverHooks(null);
    if (prevParkNoUq === undefined) delete process.env.GEMINI_PARK_IDLE;
    else process.env.GEMINI_PARK_IDLE = prevParkNoUq;
  }
  const recNoUq = resNoUq.nonAnswerEvidence.record;
  assert.equal(recNoUq.page.visibleTextTail, null);
  assert.ok(recNoUq.errors.includes("sent message not found"), JSON.stringify(recNoUq.errors));
  assert.equal(JSON.stringify(recNoUq).includes("NO_UQ_PROMPT_SECRET"), false);
  assert.equal(JSON.stringify(recNoUq).includes("SIDEBAR_NO_UQ"), false);
});

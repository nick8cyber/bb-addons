// AI Studio driver against a local mock page (no Google, no account, no network).
// The mock reproduces only the selectors/behaviour the driver relies on, as observed on
// aistudio.google.com on 2026-12-02: prompt textarea, "View more actions" -> "Temporary chat",
// model card, "Thinking Level" select, tool switches, Run button that turns into "Stop" while
// generating, ms-chat-turn user/model turns, "Open options" -> "Copy as markdown", .model-error.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findStudioTab, makeStudioPage } from "./fixtures/studio-page.mjs";

process.env.WEB_GEMINI_SITE = "aistudio";
process.env.WEB_GEMINI_AISTUDIO_FILES = "inline";
const { server: { classifyFailure, configOptionsFor } } = await import("./fixtures/isolated-server.mjs");
let ctx;

test("setup", async (t) => {
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
  ctx = await makeStudioPage();
  t.diagnostic(`Browser: ${ctx.chrome.version} (${ctx.chrome.browserPath})`);
});

const run = (options) => ctx.run(options);

test("happy path: settings are applied and the Markdown answer is returned", { timeout: 60000 }, async () => {
  const events = [];
  const thoughts = [];
  let submitted = 0;
  const diagnostics = fs.mkdtempSync(path.join(os.tmpdir(), "studio-evidence-"));
  const res = await run({ model: "carbon", screenshotDir: diagnostics, onEvent: (e) => events.push(e.msg), onThoughtChunk: (c) => thoughts.push(c), onSubmitted: () => submitted++ });
  assert.equal(res.text, "# Verdict\n\n* finding one\n* finding two with **bold**");
  assert.equal(res.textSource, "aistudio-copy-markdown");
  assert.equal(res.meta.temporary, true, "temporary chat on");
  assert.equal(res.meta.groundingState, false, "grounding switched off");
  assert.equal(res.meta.thinkingShown, "High");
  assert.match(res.meta.modelCard, /gemini-4-carbon/);
  assert.equal(res.meta.insertedChars, "audit this\nline two".length);
  assert.match(res.convId, /^aist-/);
  assert.deepEqual(fs.readdirSync(diagnostics), []);
  fs.rmdirSync(diagnostics);
  assert.equal(submitted, 1);
  assert.ok(thoughts.join("").includes("thinking about it"));
  assert.ok(events.some((m) => m.includes("grounding: true -> false")));
});

test("thinking level is switched when it differs", { timeout: 60000 }, async () => {
  const res = await run({ thinking: "low" });
  assert.equal(res.meta.thinkingShown, "Low");
});

test("temporary chat can be declined", { timeout: 60000 }, async () => {
  const res = await run({ temporary: false });
  assert.equal(res.meta.temporary, false);
});

test("capacity refusal in the model turn becomes a rotatable 'unavailable' error", { timeout: 60000 }, async () => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "studio-failure-"));
  await assert.rejects(
    () => runWithCookie("error", { screenshotDir: evidence, maskText: () => "masked error" }),
    (e) => {
      const record = JSON.parse(fs.readFileSync(path.join(evidence, e.stallEvidence.path)));
      assert.equal(record.message, "masked error");
      assert.ok(fs.existsSync(path.join(evidence, record.snapshot)));
      return e.kind === "capacity" && e.code === "WEB_GEMINI_AISTUDIO_UNAVAILABLE";
    },
  );
  fs.rmSync(evidence, { recursive: true });
});

test("a chat that vanishes after submit is reported, not waited on forever", { timeout: 60000 }, async () => {
  await assert.rejects(() => runWithCookie("reset"), (e) => e.code === "WEB_GEMINI_AISTUDIO_PAGE_ERROR" && /chat was reset/.test(e.message));
});

test("follow-ups reuse the marked AI Studio tab; files are explicit until upload consent", async () => {
  const first = await run();
  const second = await run({ convId: first.convId, isNewChat: false, thinking: 'low', prompt: 'follow up answer' });
  assert.equal(second.text, 'follow up answer');
  assert.equal(second.meta.thinkingShown, 'Low');
  assert.equal(second.meta.beforeModelTurns, 2);
  assert.equal(second.meta.resumed, true);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-file-")), "pkg.md");
  fs.writeFileSync(tmp, "CODEWORD_INLINE\r\nsecond line");
  const inline = await run({ files: [tmp] });
  const browser = await ctx.driver.getPlaywright().chromium.connectOverCDP('http://127.0.0.1:' + ctx.chrome.port);
  try {
    const pages = browser.contexts()[0].pages();
    const bodies = await Promise.all(pages.map((page) => page.evaluate(() => document.body.dataset.received)));
    assert.ok(bodies.some((body) => body?.includes('CODEWORD_INLINE')));
    const block = bodies.find((body) => body?.includes('CODEWORD_INLINE'));
    assert.match(block, /<<<BB_FILE id=([a-f0-9]{24}) name="pkg\.md">>>\nCODEWORD_INLINE\nsecond line\n<<<BB_END_FILE id=\1>>>/);
  } finally { await browser.close(); }
  assert.equal(inline.meta.fileMode, "inline");
  assert.equal(inline.meta.files[0].name, "pkg.md");
  await assert.rejects(() => run({ files: [tmp], fileMode: "upload" }), (e) => e.code === "WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT");
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
});

test("failure classes map onto the pool's rotation rules", async () => {
  const unavailable = classifyFailure(new ctx.driver.AiStudioError("unavailable", "AI Studio model error: Model isn't available right now. Please wait a minute and try again.", { kind: "capacity" }));
  assert.equal(unavailable.category, "site-unavailable");
  assert.equal(unavailable.rotatable, true);
  assert.equal(unavailable.cooldownMs, 0, "a capacity refusal must not park the account for 30 minutes");
  for (const [message, duration] of [
    ["Quota exceeded, resets in 2 hours 3 minutes", 7_380_000],
    ["Quota exceeded, try again tomorrow", 86_400_000],
    ["Quota exceeded, try again later", 60_000],
  ]) {
    const quota = classifyFailure(new ctx.driver.AiStudioError("blocked", message, { code: "WEB_GEMINI_AISTUDIO_SITE_LIMIT" }));
    assert.equal(quota.category, "site-limit");
    assert.equal(quota.cooldownMs, duration);
  }
  const login = classifyFailure(new Error("AI Studio session is not authenticated (sign in required)"));
  assert.equal(login.category, "auth-dead");
  const blocked = classifyFailure(Object.assign(new Error("unknown dialog on AI Studio page: terms"), { code: "WEB_GEMINI_UNKNOWN_DIALOG" }));
  assert.equal(blocked.category, "unknown-dialog");
});

test("AI Studio exposes the file mode session option", async () => {
  const option = configOptionsFor({ model: "neon", thinking: "low", account: "auto" }, [], { accounts: {} })
    .find((x) => x.id === "aistudio_files");
  assert.equal(option.currentValue, "inline");
  assert.deepEqual(option.options.map((x) => x.value), ["inline", "upload"]);
});

test("unknown model has no AI Studio id", async () => {
  assert.equal(ctx.driver.resolveModelId("neon"), "gemini-4-neon");
  assert.equal(ctx.driver.resolveModelId("gemini-3.5-flash-lite", { allowExplicitModelId: true }), "gemini-3.5-flash-lite");
  assert.throws(() => ctx.driver.resolveModelId("nonsense"), (e) =>
    e.code === "WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN" && classifyFailure(e).category === "request-unsupported");
  assert.throws(() => ctx.driver.resolveModelId("gemini-3.5-flash-lite"), { code: "WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN" });
});

test("inline delivery has an explicit size limit", async () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-inline-limit-")), "large.md");
  fs.writeFileSync(tmp, "1234567890");
  const old = process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS;
  process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS = "5";
  try {
    await assert.rejects(() => run({ files: [tmp] }), (e) => e.code === "WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE" && /включите upload/.test(e.message));
  } finally {
    if (old == null) delete process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS;
    else process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS = old;
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
});

test("context overflow in a model turn or toast is a caller error", async () => {
  for (const mode of ["overflow", "overflowtoast"]) {
    await assert.rejects(runWithCookie(mode), (err) => {
      assert.equal(err.code, "WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW");
      assert.match(err.message, /Запрос больше контекста модели/);
      if (mode === "overflowtoast") assert.match(err.message, /1,200,345 токенов при пределе 1,048,576/);
      const failure = classifyFailure(err);
      return !failure.rotatable && failure.cooldownMs === 0;
    });
  }
});

test("a missing conversation gives the user a recovery message", async () => {
  await assert.rejects(
    () => run({ convId: "aist-missing-conversation", isNewChat: false }),
    (e) => e.code === "WEB_GEMINI_CONVERSATION_LOST" && /следующее сообщение начнёт новый чат/.test(e.message),
  );
});

// mock mode travels in a cookie set on the mock origin before the driver opens its own tab
async function runWithCookie(mode, options) {
  const { chromium } = ctx.driver.getPlaywright();
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${ctx.chrome.port}`);
  try {
    await b.contexts()[0].addCookies([{ name: "mockmode", value: mode, url: ctx.mock.url }]);
    return await run(options);
  } finally {
    await b.contexts()[0].clearCookies().catch(() => {});
    await b.close().catch(() => {});
  }
}

test("capacity retry reopens a fresh chat and reruns the failed follow-up", async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  const notices = [];
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "1";
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "1";
  try {
    const foreign = await b.contexts()[0].newPage();
    await foreign.goto(ctx.mock.url);
    await foreign.evaluate(() => { window.name = "user-dashboard"; window.__aistudioLastUsedAt = 1; });
    const seed = await run();
    assert.equal(foreign.isClosed(), false);
    await foreign.close();
    const pageFor = async (id) => {
      for (const page of b.contexts()[0].pages()) {
        if (await page.evaluate(() => window.name) === "bb-aistudio:" + id) return page;
      }
    };
    const seedPage = await pageFor(seed.convId);
    await seedPage.evaluate(() => localStorage.removeItem("tried"));
    const opts = { attempt: 1, prompt: "capacity retry", onEvent: (e) => { if (e.kind) notices.push(e); } };
    const fresh = await run(opts);
    assert.equal(fresh.meta.retries, 1);
    const page = await pageFor(fresh.convId);
    await page.evaluate(() => localStorage.removeItem("tried"));
    const continued = await run({ ...opts, convId: fresh.convId, isNewChat: false });
    assert.equal(continued.meta.retries, 1);
    assert.equal(await page.locator(".chat-turn-container.user").count(), 2);
    assert.equal(notices.length, 2);
    await page.evaluate(() => localStorage.removeItem("tried"));
    await assert.rejects(run({ ...opts, attempt: 2, unavailableRetries: 0 }), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
    assert.equal(notices.length, 2, "rotated accounts must not enter the retry delay");
    const ctl = new AbortController();
    await page.evaluate(() => localStorage.removeItem("tried"));
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "60000";
    await assert.rejects(run({ ...opts, signal: ctl.signal, onEvent(e) { if (e.kind) ctl.abort(); } }), { code: "ARGON_CANCELLED" });
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
    await b.close();
  }
});

test("an internal error mid-conversation is retried in the same chat without losing turns", async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  const notices = [];
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "1";
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "1";
  try {
    const seed = await run();
    let page;
    for (const p of b.contexts()[0].pages()) {
      if (await p.evaluate(() => window.name) === "bb-aistudio:" + seed.convId) page = p;
    }
    await page.evaluate(() => localStorage.removeItem("tried"));
    const userTurnsBefore = await page.locator(".chat-turn-container.user").count();
    const continued = await run({ attempt: 1, prompt: "internal retry", convId: seed.convId, isNewChat: false,
      onEvent: (e) => { if (e.kind) notices.push(e); } });
    assert.equal(continued.convId, seed.convId, "the retry stays in the same conversation");
    assert.equal(continued.meta.retries, 1);
    assert.equal(await page.locator(".chat-turn-container.user").count(), userTurnsBefore + 1, "rerun, not a duplicated user message");
    assert.equal(notices.length, 1);
    assert.match(notices[0].msg, /временный сбой/);
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
    await b.close();
  }
});

test("internal and network errors are transient for account rotation", async () => {
  for (const text of ["An internal error has occurred.", "Network error, try again."]) {
    const e = new ctx.driver.AiStudioError("unavailable", "AI Studio model error: " + text, { kind: "internal" });
    assert.equal(classifyFailure(e).rotatable, true, text);
  }
});

test("copies the verified answer, counts duplicate names and clears a cancelled upload", async () => {
  const chunks = [];
  const first = await run({ prompt: "copy mismatch", onChunk: (chunk) => chunks.push(chunk) });
  assert.equal(first.textSource, "aistudio-copy-markdown");
  assert.equal(first.meta.copyMismatch, true);
  assert.deepEqual(chunks, [first.text]);
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-chips-"));
  try {
    const files = ["one", "two"].map((value) => {
      fs.mkdirSync(path.join(dir, value));
      const file = path.join(dir, value, "sample.txt");
      fs.writeFileSync(file, value);
      return file;
    });
    let tab;
    for (const page of b.contexts()[0].pages()) {
      if (await page.evaluate(() => window.name) === "bb-aistudio:" + first.convId) tab = page;
    }
    await tab.evaluate(() => { document.body.dataset.upload = "ready"; });
    await tab.locator("ms-chat-turn").first().evaluate((turn) => {
      const quote = document.createElement("span");
      quote.setAttribute("role", "alert");
      quote.textContent = "The documentation mentions unusual traffic";
      turn.append(quote);
    });
    const opts = { files, fileMode: "upload", isNewChat: false, convId: first.convId };
    const delivered = await run(opts);
    assert.equal(delivered.meta.uploaded.length, 2);
    await tab.evaluate(() => { document.body.dataset.upload = "slow"; });
    const controller = new AbortController();
    const observed = tab.locator(".composer-attachments-shelf button").first().waitFor().then(() => controller.abort());
    await Promise.all([observed, assert.rejects(run({ ...opts, signal: controller.signal }), { code: "ARGON_CANCELLED" })]);
    assert.equal(await tab.locator("ms-prompt-media").count(), 0);
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel presses Stop and leaves the page", async () => {
  const seed = await run();
  const browser = await ctx.connect();
  try {
    const tab = await findStudioTab(browser, seed.convId);
    const controller = new AbortController();
    await assert.rejects(run({
      convId: seed.convId, isNewChat: false, prompt: "wait for stop",
      signal: controller.signal, onSubmitted: () => controller.abort("cancelled"),
    }), { code: "ARGON_CANCELLED" });
    assert.equal(await tab.evaluate(() => document.body.dataset.stopped), "yes");
    assert.equal(tab.isClosed(), false);
  } finally { await browser.close(); }
});

test("a page that did not answer in time is prepared once more", { timeout: 120000 }, async () => {
  const events = [];
  const res = await runWithCookie("slowmenu", { thinking: "low", prompt: "follow up slow", onEvent: (e) => events.push(e.kind) });
  assert.equal(res.text, "follow up slow");
  assert.equal(res.meta.thinkingShown, "Low");
  assert.equal(events.filter((kind) => kind === "slow-page").length, 1);
});

test("an empty answer is asked for once in the same chat", { timeout: 90000 }, async () => {
  const events = [];
  const res = await run({ prompt: "think only", emptyAnswerMs: 1500, onEvent: (e) => events.push(e.kind) });
  assert.match(res.text, /# Verdict/);
  assert.equal(res.meta.askedForText, true);
  assert.equal(res.meta.resumed, true);
  assert.equal(events.filter((kind) => kind === "empty-answer").length, 1);
  const next = await run({ prompt: "follow up after empty", convId: res.convId, isNewChat: false });
  assert.equal(next.text, "follow up after empty");
  await assert.rejects(() => runWithCookie("thinkalways", { prompt: "anything", emptyAnswerMs: 1500 }),
    (e) => e.code === "WEB_GEMINI_AISTUDIO_PAGE_ERROR" && /empty answer/.test(e.message));
});

// The three wordings seen on live accounts, and one not seen yet: the window's title is enough.
for (const [mode, model] of [["plan", "carbon"], ["noplan", "neon"], ["paidplan", "neon"], ["newwording", "neon"]]) {
  test("a plan dialog after submit means the model is missing on this account: " + mode, { timeout: 60000 }, async () => {
    await assert.rejects(() => runWithCookie(mode, { model }), (e) => {
      const failure = classifyFailure(e);
      return e.code === "WEB_GEMINI_AISTUDIO_MODEL_MISSING" && failure.category === "model-missing" && failure.rotatable;
    });
  });
}

for (const [mode, timedOut, clicked] of [
  ["latepress", true, undefined],
  ["lostpress", true, true],
  ["ignoredpress", undefined, true],
]) {
  test("a key press the page answers late or loses still sends the prompt once: " + mode, { timeout: 60000 }, async () => {
    const res = await runWithCookie(mode, { prompt: "follow up " + mode });
    assert.equal(res.text, "follow up " + mode);
    assert.equal(res.meta.pressTimedOut, timedOut);
    assert.equal(res.meta.runClicked, clicked);
    const browser = await ctx.connect();
    try {
      const tab = await findStudioTab(browser, res.convId);
      assert.equal(await tab.locator("ms-chat-turn .user").count(), 1);
      assert.equal(await tab.evaluate(() => document.body.dataset.stopped), undefined);
    } finally { await browser.close(); }
  });
}

test("teardown", async () => {
  await ctx?.close();
});

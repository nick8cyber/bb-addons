// AI Studio driver recovery, retry, dialog and submit-fallback tests against the local mock page.
// Split out from tests/aistudio-driver.test.mjs so each test file stays well within the 240s per-file timeout under load.
import test from "node:test";
import assert from "node:assert/strict";
import { findStudioTab, makeStudioPage } from "./fixtures/studio-page.mjs";

process.env.WEB_GEMINI_SITE = "aistudio";
process.env.WEB_GEMINI_AISTUDIO_FILES = "inline";
const { server: { classifyFailure } } = await import("./fixtures/isolated-server.mjs");
let ctx;

test("setup", async (t) => {
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
  ctx = await makeStudioPage();
  t.diagnostic(`Browser: ${ctx.chrome.version} (${ctx.chrome.browserPath})`);
});

const run = (options) => ctx.run(options);
const runWithCookie = (mode, options, extraCookies) => ctx.runWithCookie(mode, options, extraCookies);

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

test("a page that did not answer in time is prepared once more", { timeout: 120000 }, async (t) => {
  ctx.driver._setHooks({ pageActionMs: 2_000 });
  t.after(() => ctx.driver._setHooks({ pageActionMs: 45_000 }));
  const events = [];
  const res = await runWithCookie("slowmenu", { thinking: "low", prompt: "follow up slow", onEvent: (e) => events.push(e.kind) }, [["slowmenums", 2_600]]);
  assert.equal(res.text, "follow up slow");
  assert.equal(res.meta.thinkingShown, "Low");
  assert.equal(events.filter((kind) => kind === "slow-page").length, 1);
});

test("an empty answer is asked for once in the same chat", { timeout: 90000 }, async () => {
  const events = [];
  const res = await run({ prompt: "think only", emptyAnswerMs: 300, onEvent: (e) => events.push(e.kind) });
  assert.match(res.text, /# Verdict/);
  assert.equal(res.meta.askedForText, true);
  assert.equal(res.meta.resumed, true);
  assert.equal(events.filter((kind) => kind === "empty-answer").length, 1);
  const next = await run({ prompt: "follow up after empty", convId: res.convId, isNewChat: false });
  assert.equal(next.text, "follow up after empty");
  await assert.rejects(() => runWithCookie("thinkalways", { prompt: "anything", emptyAnswerMs: 300 }),
    (e) => e.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER" && /empty answer/.test(e.message));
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
  test("a key press the page answers late or loses still sends the prompt once: " + mode, { timeout: 60000 }, async (t) => {
    ctx.driver._setHooks({ pressTimeoutMs: 1_500 });
    t.after(() => ctx.driver._setHooks({ pressTimeoutMs: 10_000 }));
    const res = await runWithCookie(mode, { prompt: "follow up " + mode }, [["pressblockms", 2_100]]);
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

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const executablePath = process.env.GEMINI_CHROME_BIN || process.env.CHROME_BIN || "/usr/bin/google-chrome-stable";
const haveChrome = existsSync(executablePath);
const safetyPage = `
<button onclick="window.clicked++">Use Gemini</button>
<script>window.clicked = 0;</script>
`;
const chatPage = `
<button aria-label="Enable temporary chat" onclick="
  this.ariaLabel = 'Disable temporary chat';
  document.querySelector('chat-window').classList.add('is-temporary-chat');
">Temporary chat</button>
<chat-window>
  <div role="textbox" contenteditable="true"></div>
  <button aria-label="Send message" onclick="
    const editor = document.querySelector('[role=textbox]');
    const question = document.createElement('user-query');
    question.textContent = editor.innerText;
    const answer = document.createElement('model-response');
    answer.setAttribute('data-response-id', 'r_0123456789abcdef');
    answer.innerHTML = '<message-content>Fixture reply</message-content><message-actions></message-actions>';
    this.before(question, answer);
    editor.textContent = '';
    document.querySelector('body > button')?.remove();
  ">Send</button>
</chat-window>
`;

test("guarded Gemini Web clicks safe banners only when there is no account gate", { skip: !haveChrome }, async (t) => {
  const browser = await driver.getPlaywright().chromium.launch({ executablePath });
  const dir = mkdtempSync(join(tmpdir(), "gemini-gates-"));
  t.after(async () => { await browser.close(); rmSync(dir, { recursive: true, force: true }); });
  const page = await browser.newPage();
  const opts = { stopOnAccountGate: true, isTurn: true, screenshotDir: dir };
  for (const [dialog, code] of [
    ['<form id="captcha-form"><button onclick="window.clicked++">Verify</button></form>', "WEB_GEMINI_ACCOUNT_GATE"],
    ['<h1>Our systems have detected unusual traffic</h1>', "WEB_GEMINI_ACCOUNT_GATE"],
    ['<div role="dialog">Before you continue<button onclick="window.clicked++">Accept all</button></div>', "WEB_GEMINI_DIALOG_UNCLOSED"],
    ['<div role="dialog">Terms of Service<button onclick="window.clicked++">Use Gemini</button></div>', "WEB_GEMINI_DIALOG_UNCLOSED"],
    ['<div role="dialog">Permission denied<button onclick="window.clicked++">Use Gemini</button></div>', "WEB_GEMINI_PERMISSION"],
  ]) {
    await page.setContent(safetyPage + dialog);
    await assert.rejects(driver.dismissOverlays(page, opts), { code });
    assert.equal(await page.evaluate(() => window.clicked), 0);
  }
  await page.setContent(safetyPage.replace("window.clicked++", "window.clicked++; this.remove()") + `
    <model-response><div role="alert">systems have detected unusual traffic</div>
      <h2>Our systems have detected unusual traffic</h2>
      <button onclick="window.clicked++">Use Gemini</button></model-response>
    <div contenteditable="true"><div role="alert">Verify that you are not a robot</div></div>
    <form id="captcha-form" style="visibility:hidden"><button>Verify</button></form>
  `);
  await driver.dismissOverlays(page, opts);
  assert.equal(await page.evaluate(() => window.clicked), 1);
  assert.deepEqual(await driver.checkRobotVerification(page, opts), { verified: true });
});

test("temporary Gemini Web reuses its own tab and fails closed before attaching or sending", { skip: !haveChrome }, async (t) => {
  const browser = await driver.getPlaywright().chromium.launch({ executablePath });
  const context = await browser.newContext();
  let active = true;
  await context.route("https://gemini.google.com/**", (route) => route.fulfill({
    contentType: "text/html",
    body: active ? chatPage : chatPage.replace(/onclick="[^"]*"/, ""),
  }));
  const duplicate = await context.newPage();
  await duplicate.goto("https://gemini.google.com/app");
  let uploads = 0;
  driver._setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ contexts: () => [context], close: async () => {} }),
    attachFile: async () => { uploads++; },
  });
  t.after(async () => { driver._setDriverHooks(null); await browser.close(); });
  const request = { prompt: "Fixture prompt", temporary: true, files: ["fixture.md"] };
  const first = await driver.sendPrompt({ ...request, isNewChat: true });
  assert.match(first.convId, /^web-temp-/);
  const second = await driver.sendPrompt({ ...request, convId: first.convId, verifyConversation: true });
  assert.equal(second.convId, first.convId);
  assert.match(second.text, /Fixture reply/);
  const [owned] = context.pages().filter((tab) => tab !== duplicate);
  assert.equal(await owned.locator("user-query").count(), 2);
  assert.equal(await duplicate.locator("user-query").count(), 0);
  assert.equal(uploads, 2);

  active = false;
  await assert.rejects(driver.sendPrompt({ ...request, isNewChat: true }), { code: "WEB_GEMINI_TEMP_CHAT_UNAVAILABLE" });
  assert.equal(uploads, 2);
  assert.equal(context.pages().length, 2);
  await owned.close();
  await assert.rejects(driver.sendPrompt({ ...request, convId: first.convId }), { code: "WEB_GEMINI_CONVERSATION_LOST" });
  assert.equal(uploads, 2);
});

test("guarded Web responses with DOM IDs do not trigger internal requests", { skip: !haveChrome }, async (t) => {
  const browser = await driver.getPlaywright().chromium.launch({ executablePath });
  const context = await browser.newContext();
  const requests = [];
  await context.route("https://gemini.google.com/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path !== "/app") requests.push(path);
    await route.fulfill({ contentType: "text/html", body: chatPage + "<script>window.WIZ_global_data = { SNlM0e: 'fixture' };</script>" });
  });
  driver._setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ contexts: () => [context], close: async () => {} }),
  });
  t.after(async () => { driver._setDriverHooks(null); await browser.close(); });
  for (const options of [{ temporary: true }, { stopOnAccountGate: true }]) {
    const reply = await driver.sendPrompt({ prompt: "Fixture prompt", isNewChat: true, ...options });
    assert.match(reply.text, /Fixture reply/);
    assert.equal(reply.responseId, "0123456789abcdef");
    assert.equal(reply.search.status, "unbound");
    assert.deepEqual(reply.search.sources, []);
  }
  assert.deepEqual(requests, []);
});

test("normal Web tab selection skips a temporary tab with query and fragment", { skip: !haveChrome }, async (t) => {
  const browser = await driver.getPlaywright().chromium.launch({ executablePath });
  const context = await browser.newContext();
  t.after(() => browser.close());
  await context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: chatPage }));
  const regular = await context.newPage();
  const temporary = await context.newPage();
  await regular.goto("https://gemini.google.com/app");
  for (const suffix of ["#fixture", "?fixture=1", "?fixture=1#fixture"]) {
    await temporary.goto("https://gemini.google.com/app" + suffix);
    await temporary.evaluate(() => { window.__bbGeminiTemporaryChat = { id: "web-temp-fixture", lastUsed: Date.now() }; });
    assert.equal(await driver.getGeminiPage(browser), regular);
    assert.equal(temporary.isClosed(), false);
  }
});

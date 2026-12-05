// AI Studio driver against a local mock page (no Google, no account, no network).
// The mock reproduces only the selectors/behaviour the driver relies on, as observed on
// aistudio.google.com on 2026-12-02: prompt textarea, "View more actions" -> "Temporary chat",
// model card, "Thinking Level" select, tool switches, Run button that turns into "Stop" while
// generating, ms-chat-turn user/model turns, "Open options" -> "Copy as markdown", .model-error.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const CHROME = process.env.GEMINI_CHROME_BIN || process.env.CHROME_BIN || "/usr/bin/google-chrome-stable";
const haveChrome = fs.existsSync(CHROME);

const MOCK_HTML = `<!doctype html><meta charset="utf-8"><title>Mock AI Studio</title>
<style>.hidden{display:none}</style>
<button class="account-switcher-button" aria-label="Google Account: Test (test@example.com)">test@example.com PRO</button>
<div id="hdr"></div>
<ms-token-count><span class="v3-token-count-value" id="tokcount">0 tokens</span></ms-token-count>
<button aria-label="View more actions" id="more">more_vert</button>
<div id="menu" class="cdk-overlay-pane hidden"><button role="menuitem" id="temp">incognito Temporary chat</button></div>
<button class="model-selector-card" id="card">Gemini 4 Neon gemini-4-neon</button>
<mat-select aria-label="Thinking Level" role="combobox" id="think">High</mat-select>
<div id="opts" class="hidden"><mat-option>Low</mat-option><mat-option>Medium</mat-option><mat-option>High</mat-option></div>
<button role="switch" aria-label="Grounding with Google Search" aria-checked="true" id="grounding"></button>
<button role="switch" aria-label="Code execution" aria-checked="false"></button>
<main id="chat"></main>
<textarea aria-label="Enter a prompt" id="tb"></textarea>
<button class="ctrl-enter-submits" id="run">Run Ctrl keyboard_return</button>
<button data-test-id="add-media-button" aria-label="Insert images, videos, audio, or files" id="plus">+</button>
<div id="upload-menu" class="hidden"><button role="menuitem" class="upload-file-menu-item">Upload files</button></div>
<div class="composer-attachments-shelf" id="shelf"></div>
<input class="file-input" type="file" multiple>
<mat-dialog-container id="copyright-acknowledgement-dialog" class="hidden"><button aria-label="Agree to the copyright acknowledgement">Acknowledge</button></mat-dialog-container>
<script>
const Q = new URLSearchParams(location.search);
const MODE = (document.cookie.match(/mockmode=(\\w+)/) || [])[1] || 'ok';
const $ = (id) => document.getElementById(id);
let temporary = false, generating = false, lastAnswer = '', pending = [];
// Счётчик токенов шапки: растёт с каждым сообщением и ответом, насыщается на 150,000.
let tokenTotal = 0;
function addTokens(n) {
  tokenTotal += n;
  $('tokcount').textContent = Math.min(tokenTotal + Number(document.body.dataset.tokenBase || 0), 150000).toLocaleString('en-US') + ' tokens';
}
function stop() {
  if (document.body.dataset.unstoppable) return;
  setTimeout(() => {
    pending.forEach(clearTimeout); pending = [];
    document.querySelectorAll('ms-chat-loading-indicator').forEach((x) => x.remove());
    generating = false; $('run').textContent = 'Run Ctrl';
  }, Number(document.body.dataset.stopDelay || 0));
}
$('more').onclick = () => $('menu').classList.toggle('hidden');
$('temp').onclick = () => { temporary = true; $('menu').classList.add('hidden'); $('hdr').textContent = "Temporary chat Your conversation won't be saved automatically"; };
$('think').onclick = () => $('opts').classList.toggle('hidden');
document.querySelectorAll('mat-option').forEach((o) => o.onclick = () => { $('think').textContent = o.textContent; $('opts').classList.add('hidden'); });
$('grounding').onclick = (e) => e.target.setAttribute('aria-checked', e.target.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
$('plus').onclick = () => $('upload-menu').classList.remove('hidden');
document.querySelector('.upload-file-menu-item').onclick = () => {
  $('upload-menu').classList.add('hidden');
  if (document.body.dataset.upload) document.querySelector('.file-input').click();
  else $('copyright-acknowledgement-dialog').classList.remove('hidden');
};
document.querySelector('.file-input').onchange = (event) => {
  for (const file of event.target.files) {
    const chip = document.createElement('ms-prompt-media');
    chip.innerHTML = '<span class="name"></span><span data-test-id="token-count"></span><button aria-label="Remove media">Remove</button>';
    chip.querySelector('.name').textContent = file.name;
    chip.querySelector('button').onclick = () => chip.remove();
    if (document.body.dataset.upload !== 'slow') chip.querySelector('[data-test-id]').textContent = '20 tokens';
    $('shelf').append(chip);
  }
  event.target.value = '';
};
function turn(role, inner) {
  const t = document.createElement('ms-chat-turn');
  t.id = "turn-" + crypto.randomUUID();
  t.innerHTML = '<div class="chat-turn-container ' + role + '">' + inner + '</div>';
  $('chat').appendChild(t); return t;
}
function send(rerun = false) {
  if (generating || (!rerun && !$('tb').value)) return;
  const text = rerun ? document.body.dataset.received : $('tb').value;
  document.body.dataset.received = text; $('tb').value = '';
  $('shelf').replaceChildren();
  if (!rerun) turn('user', '<ms-text-chunk>' + text.slice(0, 40).replace(/</g, '') + '</ms-text-chunk>');
  if (!rerun) addTokens(Math.ceil(text.length / 2));
  generating = true; $('run').textContent = 'progress_activity Stop';
  if (MODE === 'reset') { setTimeout(() => { $('chat').innerHTML = ''; generating = false; $('run').textContent = 'Run Ctrl'; }, 800); return; }
  const m = turn('model', '<ms-chat-loading-indicator>Thinking</ms-chat-loading-indicator>');
  if (/url context/i.test(text)) {
    // модель думает, ответа нет, под чатом — подсказка включить URL Context
    setTimeout(() => {
      m.querySelector('.model').innerHTML = '<div class="thought-activity-host"><div class="thought-detail-text">open the linked 0075-adr.md</div></div>';
      if (!$('url-callout')) {
        const callout = document.createElement('div');
        callout.id = 'url-callout';
        callout.innerHTML = '<span>Enable URL Context</span><p>You provided URL(s), but the URL Context tool is required to access their content.</p><button>Enable URL Context</button>';
        callout.querySelector('button').onclick = () => { document.body.dataset.urlContextEnabled = '1'; };
        $('tb').before(callout);
      }
      generating = false; $('run').textContent = 'Run Ctrl';
    }, 600);
    return;
  }
  if (text === 'hang') {
    // генерация молчит; без Stop через hangMs допишет устаревший ответ
    pending.push(setTimeout(() => {
      m.remove(); turn('model', '<ms-text-chunk>STALE ANSWER</ms-text-chunk>');
      generating = false; $('run').textContent = 'Run Ctrl';
    }, Number(document.body.dataset.hangMs || 4000)));
    return;
  }
  if (MODE === 'ratelimit' || MODE === 'ratelimittoast') {
    const error = document.createElement('div');
    error.className = MODE === 'ratelimit' ? 'model-error' : 'v4-toast-error';
    error.textContent = "You've reached your rate limit. Please try again later.";
    (MODE === 'ratelimit' ? m.querySelector('.model') : document.body).append(error);
    generating = false; $('run').textContent = 'Run Ctrl'; return;
  }
  if (MODE === 'overflow' || MODE === 'overflowtoast') {
    if (MODE === 'overflow') m.querySelector('.model').innerHTML = '<div class="model-error">Input token count exceeds the maximum number of tokens allowed for this model.</div>';
    else {
      const toast = document.createElement('div');
      toast.className = 'v4-toast-error';
      toast.textContent = 'too many input tokens: 1,200,345 exceeds the limit of 1,048,576';
      document.body.append(toast);
    }
    generating = false; $('run').textContent = 'Run Ctrl'; return;
  }
  if (text === 'internal retry' && !localStorage.getItem('tried')) {
    localStorage.setItem('tried', 'yes');
    const rerunButton = document.createElement('button');
    rerunButton.setAttribute('aria-label', 'Rerun this turn');
    m.append(rerunButton);
    const rerun = () => { if (generating) return; m.remove(); send(true); };
    // rerun=never — клик не запускает генерацию; rerun=on-input — запуск ровно в момент вставки нового текста
    rerunButton.onclick = () => {
      if (document.body.dataset.rerun === 'never') return;
      if (document.body.dataset.rerun === 'on-input') $('tb').addEventListener('input', rerun, { once: true });
      else rerun();
    };
    setTimeout(() => {
      m.querySelector('.model').innerHTML = '<div class="model-error">error An internal error has occurred.</div>';
      const toast = document.createElement('mat-snack-bar-container');
      toast.className = 'v4-toast-error';
      toast.textContent = 'error Network error, try again. close';
      document.body.append(toast);
      generating = false; $('run').textContent = 'Run Ctrl';
    }, 700);
    return;
  }
  if (text === 'rate limit once' && !localStorage.getItem('tried')) {
    localStorage.setItem('tried', 'yes');
    const rerunButton = document.createElement('button');
    rerunButton.setAttribute('aria-label', 'Rerun this turn');
    m.append(rerunButton);
    rerunButton.onclick = () => { m.remove(); send(true); };
    setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="model-error">You\\'ve reached your rate limit. Please try again later.</div>'; generating = false; $('run').textContent = 'Run Ctrl'; }, 700);
    return;
  }
  const errorOnce = text === 'capacity retry' && !localStorage.getItem('tried');
  if (MODE === 'error' || errorOnce) {
    localStorage.setItem('tried', 'yes');
    const rerunButton = document.createElement('button');
    rerunButton.setAttribute('aria-label', 'Rerun this turn');
    m.append(rerunButton);
    rerunButton.onclick = () => { m.remove(); send(true); };
    setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="model-error">error Model isn\\'t available right now. Please wait a minute and try again.</div>'; generating = false; $('run').textContent = 'Run Ctrl'; }, 700);
    return;
  }
  setTimeout(() => { m.className = 'thought-activity-host'; m.querySelector('.model').innerHTML = '<div class="thought-detail-text">thinking about it</div>'; }, 500);
  setTimeout(() => {
    lastAnswer = '# Verdict\\n\\n* finding one\\n* finding two with **bold**';
    const a = turn('model', '<ms-text-chunk># Verdict\\nfinding one\\nfinding two with bold</ms-text-chunk><button aria-label="Open options">more_vert</button>');
    addTokens(40);
    if (text.startsWith('follow up')) {
      lastAnswer = text;
      a.querySelector('ms-text-chunk').textContent = text;
    }
    generating = false; $('run').textContent = 'Run Ctrl keyboard_return';
    a.querySelector('[aria-label="Open options"]').onclick = () => {
      const mi = document.createElement('button'); mi.setAttribute('role', 'menuitem'); mi.textContent = 'markdown_copy Copy as markdown';
      mi.onclick = () => { const copy = document.createElement('textarea'); copy.value = text === 'copy mismatch' ? 'unrelated response' : lastAnswer; document.body.append(copy); copy.select(); document.execCommand('copy'); copy.remove(); mi.remove(); };
      document.body.appendChild(mi);
    };
  }, 2200);
}
$('tb').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) send(); });
$('run').onclick = () => generating ? stop() : send();
</script>`;

function freePort() {
  return new Promise((res) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
}

async function startMock() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url.startsWith("/blank") ? "<!doctype html><title>Loading</title>" : MOCK_HTML);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

async function startChrome() {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-test-chrome-"));
  const proc = spawn(CHROME, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return { port, proc, dir };
}

const ctx = { mock: null, chrome: null, driver: null };
test("setup", { skip: !haveChrome && "Chrome binary not found" }, async () => {
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = '0';
  ctx.mock = await startMock();
  ctx.chrome = await startChrome();
  process.env.WEB_GEMINI_AISTUDIO_URL = ctx.mock.url;
  ctx.driver = require("../src/aistudio-driver.js");
  ctx.driver._setHooks({ ensureChrome: async ({ headless }) => assert.equal(headless, 'xvfb') }); // Chrome is already running on the test port
});

const run = (extra = {}) => ctx.driver.sendPrompt({
  prompt: "audit this\nline two", model: "neon", thinking: "high", isNewChat: true, cdpPort: ctx.chrome.port, pollMs: 200, ...extra,
});

test("happy path: settings are applied and the Markdown answer is returned", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const events = [];
  const thoughts = [];
  let submitted = 0;
  const diagnostics = fs.mkdtempSync(path.join(os.tmpdir(), "studio-evidence-"));
  const res = await run({ screenshotDir: diagnostics, onEvent: (e) => events.push(e.msg), onThoughtChunk: (c) => thoughts.push(c), onSubmitted: () => submitted++ });
  assert.equal(res.text, "# Verdict\n\n* finding one\n* finding two with **bold**");
  assert.equal(res.textSource, "aistudio-copy-markdown");
  assert.equal(res.meta.temporary, true, "temporary chat on");
  assert.equal(res.meta.groundingState, false, "grounding switched off");
  assert.equal(res.meta.thinkingShown, "High");
  assert.equal(res.meta.insertedChars, "audit this\nline two".length);
  assert.deepEqual(res.meta.tokens, { before: 0, after: 50, saturated: false }, "token counter before send and after the answer");
  assert.match(res.convId, /^aist-/);
  assert.deepEqual(fs.readdirSync(diagnostics), []);
  fs.rmdirSync(diagnostics);
  assert.equal(submitted, 1);
  assert.ok(thoughts.join("").includes("thinking about it"));
  assert.ok(events.some((m) => m.includes("grounding: true -> false")));
});

test("thinking level is switched when it differs", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const res = await run({ thinking: "low" });
  assert.equal(res.meta.thinkingShown, "Low");
});

test("temporary chat can be declined", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const res = await run({ temporary: false });
  assert.equal(res.meta.temporary, false);
});

test("capacity refusal in the model turn becomes a rotatable 'unavailable' error", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "studio-failure-"));
  await assert.rejects(
    () => runWithCookie("error", { screenshotDir: evidence, maskText: () => "masked error" }),
    (e) => {
      const record = JSON.parse(fs.readFileSync(path.join(evidence, e.stallEvidence.path)));
      assert.equal(record.message, "masked error");
      assert.deepEqual(record.tokens, { before: 0, after: 10, saturated: false });
      assert.deepEqual(e.aistudioMeta.tokens, record.tokens);
      assert.ok(fs.existsSync(path.join(evidence, record.snapshot)));
      return e.kind === "unavailable" && e.code === "WEB_GEMINI_AISTUDIO_UNAVAILABLE";
    },
  );
  fs.rmSync(evidence, { recursive: true });
});

test("a chat that vanishes after submit is reported, not waited on forever", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  await assert.rejects(() => runWithCookie("reset"), (e) => e.kind === "failed" && /chat was reset/.test(e.message));
});

test("follow-ups reuse the marked AI Studio tab; files are explicit until upload consent", { skip: !haveChrome && "no Chrome" }, async () => {
  const first = await run();
  const second = await run({ convId: first.convId, isNewChat: false, thinking: 'low', prompt: 'follow up answer' });
  assert.equal(second.text, 'follow up answer');
  assert.equal(second.meta.thinkingShown, 'Low');
  assert.equal(second.meta.beforeModelTurns, 2);
  assert.equal(second.meta.resumed, true);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-file-")), "pkg.md");
  fs.writeFileSync(tmp, "CODEWORD_INLINE");
  const inline = await run({ files: [tmp] });
  const browser = await ctx.driver.getPlaywright().chromium.connectOverCDP('http://127.0.0.1:' + ctx.chrome.port);
  try {
    const pages = browser.contexts()[0].pages();
    const bodies = await Promise.all(pages.map((page) => page.evaluate(() => document.body.dataset.received)));
    assert.ok(bodies.some((body) => body?.includes('CODEWORD_INLINE')));
  } finally { await browser.close(); }
  assert.equal(inline.meta.fileMode, "inline");
  assert.equal(inline.meta.files[0].name, "pkg.md");
  await assert.rejects(() => run({ files: [tmp], fileMode: "upload" }), (e) => e.code === "WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT");
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
});

test("inline files with CRLF or CR line endings are delivered whole", { skip: !haveChrome && "no Chrome" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-crlf-"));
  const file = path.join(dir, "windows.txt");
  fs.writeFileSync(file, "line one\r\nline two\r\nold mac\rend\r\n");
  try {
    const res = await run({ prompt: "check\r\nthis", files: [file] });
    assert.equal(res.meta.files[0].name, "windows.txt");
    const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
    try {
      const bodies = await Promise.all(b.contexts()[0].pages().map((page) => page.evaluate(() => document.body.dataset.received)));
      const body = bodies.find((value) => value?.includes("line one"));
      assert.ok(body.includes("check\nthis"));
      assert.ok(body.includes("line one\nline two\nold mac\nend\n"));
      assert.equal(res.meta.insertedChars, body.length);
    } finally { await b.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

async function studioTab(b, convId) {
  for (const page of b.contexts()[0].pages()) {
    if (await page.evaluate(() => window.name) === "bb-aistudio:" + convId) return page;
  }
}

test("a stalled follow-up is stopped before the tab serves the next turn", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  try {
    const seed = await run();
    const tab = await studioTab(b, seed.convId);
    await tab.evaluate(() => { document.body.dataset.hangMs = "4000"; document.body.dataset.stopDelay = "600"; });
    const follow = { convId: seed.convId, isNewChat: false };
    await assert.rejects(run({ ...follow, prompt: "hang", stallMs: 800 }), (e) => e.kind === "stalled" && e.aistudioMeta.stoppedAfterFailure === true);
    assert.match(await tab.locator("#run").innerText(), /^Run/, "the driver waited until Run returned");
    const next = await run({ ...follow, prompt: "follow up after stall" });
    assert.equal(next.text, "follow up after stall");
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(await tab.getByText("STALE ANSWER").count(), 0, "the stopped generation never lands in a later turn");
  } finally { await b.close(); }
});

test("cancelling a follow-up waits for Stop to take effect", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  try {
    const seed = await run();
    const tab = await studioTab(b, seed.convId);
    await tab.evaluate(() => { document.body.dataset.hangMs = "60000"; document.body.dataset.stopDelay = "800"; });
    const controller = new AbortController();
    await assert.rejects(run({ convId: seed.convId, isNewChat: false, prompt: "hang", signal: controller.signal,
      onSubmitted: () => setTimeout(() => controller.abort(), 300) }), { code: "ARGON_CANCELLED" });
    assert.equal(tab.isClosed(), false);
    assert.match(await tab.locator("#run").innerText(), /^Run/);
    const next = await run({ convId: seed.convId, isNewChat: false, prompt: "follow up after cancel" });
    assert.equal(next.text, "follow up after cancel");
  } finally { await b.close(); }
});

test("a generation that cannot be stopped closes the conversation tab", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  process.env.WEB_GEMINI_AISTUDIO_STOP_SETTLE_MS = "1500";
  try {
    const seed = await run();
    const tab = await studioTab(b, seed.convId);
    await tab.evaluate(() => { document.body.dataset.hangMs = "60000"; document.body.dataset.unstoppable = "1"; });
    // Потеря разговора сообщается в том же ходе: сервер сразу забывает convId.
    await assert.rejects(run({ convId: seed.convId, isNewChat: false, prompt: "hang", stallMs: 800 }), (e) =>
      e.code === "WEB_GEMINI_CONVERSATION_LOST" && e.conversationClosed === true && e.cause?.kind === "stalled" &&
      /не удалось остановить/.test(e.message) && !/generation stalled|stalled generation/i.test(e.message));
    assert.equal(tab.isClosed(), true);
    await assert.rejects(run({ convId: seed.convId, isNewChat: false, prompt: "follow up" }), { code: "WEB_GEMINI_CONVERSATION_LOST" });
    // Отмена остаётся отменой, но тоже помечает закрытый разговор.
    const second = await run();
    const secondTab = await studioTab(b, second.convId);
    await secondTab.evaluate(() => { document.body.dataset.hangMs = "60000"; document.body.dataset.unstoppable = "1"; });
    const controller = new AbortController();
    await assert.rejects(run({ convId: second.convId, isNewChat: false, prompt: "hang", signal: controller.signal,
      onSubmitted: () => setTimeout(() => controller.abort(), 300) }),
    (e) => e.code === "ARGON_CANCELLED" && e.conversationClosed === true && e.convId === second.convId);
    assert.equal(secondTab.isClosed(), true);
  } finally {
    delete process.env.WEB_GEMINI_AISTUDIO_STOP_SETTLE_MS;
    await b.close();
  }
});

test("an unconfirmed Rerun reserves the retried send once", { skip: !haveChrome && "no Chrome", timeout: 90000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "1";
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "1";
  process.env.WEB_GEMINI_AISTUDIO_RERUN_CONFIRM_MS = "300";
  try {
    // never: Rerun не запустился — сообщение уходит заново в счёт того же резерва.
    // on-input: Rerun запустился поздно, в момент вставки — сообщение второй раз не уходит.
    for (const [mode, resent] of [["never", true], ["on-input", false]]) {
      const seed = await run();
      const tab = await studioTab(b, seed.convId);
      await tab.evaluate((value) => { localStorage.removeItem("tried"); document.body.dataset.rerun = value; }, mode);
      const userTurns = await tab.locator(".chat-turn-container.user").count();
      let reservations = 0;
      const res = await run({ attempt: 1, prompt: "internal retry", convId: seed.convId, isNewChat: false, beforeRetry: () => { reservations++; } });
      assert.equal(res.meta.retries, 1, mode);
      assert.equal(reservations, 1, mode + ": one retry, one reservation");
      assert.equal(Boolean(res.meta.duplicatedUserMessage), resent, mode);
      assert.equal(await tab.locator(".chat-turn-container.user").count(), userTurns + (resent ? 2 : 1), mode);
      assert.equal(await tab.locator("#tb").inputValue(), "", mode + ": nothing is left in the prompt box");
      assert.equal(res.text, "# Verdict\n\n* finding one\n* finding two with **bold**", mode);
    }
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
    delete process.env.WEB_GEMINI_AISTUDIO_RERUN_CONFIRM_MS;
    await b.close();
  }
});

test("a URL Context callout after thoughts keeps the conversation for a corrective message", { skip: !haveChrome && "no Chrome", timeout: 90000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  try {
    let failure;
    await assert.rejects(run({ prompt: "read [0075](0075-adr.md) with url context" }), (e) => { failure = e; return true; });
    assert.equal(failure.code, "WEB_GEMINI_AISTUDIO_URL_CONTEXT");
    assert.equal(failure.urlContext, true);
    assert.match(failure.convId, /^aist-/);
    const tab = await studioTab(b, failure.convId);
    assert.ok(tab && !tab.isClosed(), "the tab stays open for the corrective message");
    // поручение в том же чате получает ответ, хотя старая подсказка ещё видна
    const corrected = await run({ convId: failure.convId, isNewChat: false, prompt: "follow up corrected" });
    assert.equal(corrected.text, "follow up corrected");
    assert.equal(corrected.convId, failure.convId);
    // повторная подсказка снова даёт тот же код
    await assert.rejects(run({ convId: failure.convId, isNewChat: false, prompt: "still url context" }),
      (e) => e.code === "WEB_GEMINI_AISTUDIO_URL_CONTEXT" && e.convId === failure.convId);
    assert.equal(await tab.evaluate(() => document.body.dataset.urlContextEnabled), undefined, "URL Context is never enabled");
  } finally { await b.close(); }
});

test("tab preparation stops on cancellation", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort("cancelled"), 300);
  // промпт-поле не появится: без отмены драйвер ждал бы его 45 с
  const original = process.env.WEB_GEMINI_AISTUDIO_URL;
  process.env.WEB_GEMINI_AISTUDIO_URL = ctx.mock.url + "/blank";
  try {
    await assert.rejects(run({ signal: controller.signal }), { code: "ARGON_CANCELLED" });
  } finally { process.env.WEB_GEMINI_AISTUDIO_URL = original; }
  assert.ok(Date.now() - started < 10_000, "cancellation is honoured during preparation");
});

test("failure classes map onto the pool's rotation rules", async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
  const unavailable = classifyFailure(Object.assign(new Error("AI Studio model error: Model isn't available right now. Please wait a minute and try again."), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" }));
  assert.equal(unavailable.category, "transient");
  assert.equal(unavailable.rotatable, true);
  assert.equal(unavailable.cooldownMs, 0, "a capacity refusal must not park the account for 30 minutes");
  for (const [message, duration] of [
    ["Quota exceeded, resets in 2 hours 3 minutes", 7_380_000],
    ["Quota exceeded, try again tomorrow", 86_400_000],
    ["Quota exceeded, try again later", 60_000],
  ]) {
    const quota = classifyFailure(Object.assign(new Error(message), { code: "WEB_GEMINI_AISTUDIO_QUOTA" }));
    assert.equal(quota.cooldownMs, duration);
  }
  const login = classifyFailure(new Error("AI Studio session is not authenticated (sign in required)"));
  assert.equal(login.category, "auth-dead");
  const blocked = classifyFailure(Object.assign(new Error("unknown dialog on AI Studio page: terms"), { code: "WEB_GEMINI_UNKNOWN_DIALOG" }));
  assert.equal(blocked.category, "unknown-dialog");
});

test("identity checks keep the pre-fallback classification on ordinary Gemini Web", async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
  const dialog = (text) => Object.assign(new Error("unknown dialog"), { code: "WEB_GEMINI_UNKNOWN_DIALOG", dialogText: text });
  // Ожидаемое — результат classifyFailure из origin/main на тех же объектах ошибки.
  const before = [
    [dialog("Verify it's you"), { category: "unknown-dialog", cooldownMs: 900_000, rotatable: true, parkedReason: "unknown-dialog" }],
    [dialog("We noticed unusual activity"), { category: "unknown-dialog", cooldownMs: 900_000, rotatable: true, parkedReason: "unknown-dialog" }],
    [new Error("Google Robot Verification (CAPTCHA) Required."), { category: "transient", cooldownMs: 0, rotatable: false, parkedReason: null }],
  ];
  for (const [err, expected] of before) {
    for (const cls of [classifyFailure(err), classifyFailure(err, null, "gemini")]) {
      const { category, cooldownMs, rotatable, parkedReason } = cls;
      assert.deepEqual({ category, cooldownMs, rotatable, parkedReason }, expected, err.dialogText ?? err.message);
    }
  }
  // Без ротации — только AI Studio и коды защищённого пути. Пауза — только у пары «аккаунт × AI Studio»:
  // проверка на защищённом Web-маршруте не закрывает аккаунт для обычного Gemini Web.
  for (const [err, site, paused] of [
    [dialog("Verify it's you"), "aistudio", true],
    [Object.assign(new Error("gate"), { code: "WEB_GEMINI_ACCOUNT_GATE" }), "gemini", false],
    [Object.assign(new Error("blocked"), { code: "WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED" }), "aistudio", true],
  ]) {
    const cls = classifyFailure(err, null, site);
    assert.equal(cls.category, "human-action");
    assert.equal(cls.rotatable, false);
    assert.equal(cls.parkedReason, null);
    if (paused) assert.ok(cls.cooldownMs > 0 && cls.untilMs > Date.now());
    else assert.deepEqual([cls.cooldownMs, cls.untilMs], [0, 0]);
  }
});

test("AI Studio exposes the file mode session option", async () => {
  const { configOptionsFor } = await import("../acp-server.mjs");
  const option = configOptionsFor({ model: "neon", thinking: "low", account: "auto", siteMode: "auto" }, [], { accounts: {} })
    .find((x) => x.id === "aistudio_files");
  assert.equal(option.currentValue, "inline");
  assert.deepEqual(option.options.map((x) => x.value), ["inline", "upload"]);
});

test("unknown model has no AI Studio id", { skip: !haveChrome && "no Chrome" }, async () => {
  assert.equal(ctx.driver.resolveModelId("neon"), "gemini-4-neon");
  assert.equal(ctx.driver.resolveModelId("gemini-3.5-flash-lite"), "gemini-3.5-flash-lite");
  assert.throws(() => ctx.driver.resolveModelId("nonsense"), (e) => e.code === "ARGON_MODEL_UNAVAILABLE");
});

test("inline delivery has an explicit size limit", { skip: !haveChrome && "no Chrome" }, async () => {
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

test("context overflow in a model turn or toast is a caller error", { skip: !haveChrome }, async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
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

test("AI Studio rate limit ends the attempt without a fast retry", { skip: !haveChrome }, async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "2";
  try {
    for (const mode of ["ratelimit", "ratelimittoast"]) {
      const events = [];
      await assert.rejects(runWithCookie(mode, { onEvent: (e) => { if (e.kind) events.push(e); } }), (error) => {
        assert.equal(error.code, "WEB_GEMINI_AISTUDIO_RATE_LIMIT");
        assert.equal(events.length, 0, "a new chat moves on to the next account instead of waiting");
        assert.equal(classifyFailure(error).cooldownMs, 3_600_000);
        return true;
      });
    }
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
  }
});

test("a missing conversation gives the user a recovery message", { skip: !haveChrome && "no Chrome" }, async () => {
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

test("capacity retry reopens a fresh chat and reruns the failed follow-up", { skip: !haveChrome }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  const notices = [];
  let retryReservations = 0;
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
    const opts = {
      attempt: 1, prompt: "capacity retry",
      onEvent: (e) => { if (e.kind) notices.push(e); },
      beforeRetry: () => { retryReservations++; },
    };
    const fresh = await run(opts);
    assert.equal(fresh.meta.retries, 1);
    const page = await pageFor(fresh.convId);
    await page.evaluate(() => localStorage.removeItem("tried"));
    const continued = await run({ ...opts, convId: fresh.convId, isNewChat: false });
    assert.equal(continued.meta.retries, 1);
    assert.equal(await page.locator(".chat-turn-container.user").count(), 2);
    assert.equal(notices.length, 2);
    await page.evaluate(() => localStorage.removeItem("tried"));
    await assert.rejects(run({ ...opts, attempt: 2 }), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
    assert.equal(notices.length, 2, "rotated accounts must not enter the retry delay");
    assert.equal(retryReservations, 2, "reserve both retried sends, including Rerun");
    const ctl = new AbortController();
    await page.evaluate(() => localStorage.removeItem("tried"));
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "60000";
    await assert.rejects(run({ ...opts, signal: ctl.signal, onEvent(e) { if (e.kind) ctl.abort(); } }), { code: "ARGON_CANCELLED" });
    assert.equal(retryReservations, 2, "cancellation during the backoff does not reserve a send");
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
    await b.close();
  }
});

test("an internal error mid-conversation is retried in the same chat without losing turns", { skip: !haveChrome }, async () => {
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
    const retried = [];
    await page.evaluate(() => { document.body.dataset.tokenBase = "149990"; });
    const continued = await run({ attempt: 1, prompt: "internal retry", convId: seed.convId, isNewChat: false,
      beforeRetry: (error) => retried.push(error?.code), onEvent: (e) => { if (e.kind) notices.push(e); } });
    assert.deepEqual(retried, ["WEB_GEMINI_AISTUDIO_UNAVAILABLE"], "the failed attempt is passed to beforeRetry");
    assert.equal(continued.meta.tokens.after, 150000);
    assert.equal(continued.meta.tokens.saturated, true);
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

test("AI Studio retries three times with growing pauses, and always in a continuation", () => {
  const saved = { retries: process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES, delays: process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS };
  delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES;
  delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
  try {
    const policy = (options) => { const { retries, delays } = ctx.driver.retryPolicy(options); return [retries, delays]; };
    assert.deepEqual(policy({ attempt: 1 }), [3, [60_000, 120_000, 240_000]]);
    assert.deepEqual(policy({ attempt: 2 }), [0, [60_000, 120_000, 240_000]], "a later account of a new chat switches instead of waiting");
    assert.deepEqual(policy({ attempt: 3, convId: "aist-x", isNewChat: false })[0], 3, "a continuation has nowhere to switch");
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "1";
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "5000";
    assert.deepEqual(policy({ attempt: 1 }), [1, [5000]]);
  } finally {
    if (saved.retries === undefined) delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES; else process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = saved.retries;
    if (saved.delays === undefined) delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS; else process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = saved.delays;
  }
});

test("a continuation waits out a rate limit and a capacity error on later attempts", { skip: !haveChrome && "no Chrome", timeout: 90000 }, async () => {
  const b = await ctx.driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + ctx.chrome.port);
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "1";
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "1";
  try {
    for (const prompt of ["rate limit once", "capacity retry"]) {
      const seed = await run();
      const tab = await studioTab(b, seed.convId);
      await tab.evaluate(() => localStorage.removeItem("tried"));
      const events = [];
      const res = await run({ attempt: 3, prompt, convId: seed.convId, isNewChat: false, onEvent: (e) => { if (e.kind) events.push(e); } });
      assert.equal(res.meta.retries, 1, prompt);
      assert.equal(res.convId, seed.convId, prompt);
      assert.equal(events.length, 1, prompt);
    }
    const seed = await run();
    await (await studioTab(b, seed.convId)).evaluate(() => localStorage.removeItem("tried"));
    await assert.rejects(run({ attempt: 1, prompt: "rate limit once" }), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
  } finally {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
    await b.close();
  }
});

test("internal and network errors are transient for account rotation", async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
  for (const text of ["An internal error has occurred.", "Network error, try again."]) {
    const e = Object.assign(new Error("AI Studio model error: " + text), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
    assert.equal(classifyFailure(e).rotatable, true, text);
  }
});

test("copies the verified answer, counts duplicate names and clears a cancelled upload", { skip: !haveChrome }, async () => {
  const chunks = [];
  const first = await run({ prompt: "copy mismatch", onChunk: (chunk) => chunks.push(chunk) });
  assert.equal(first.textSource, "aistudio-dom");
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

test("teardown", async () => {
  try { ctx.mock?.srv.close(); } catch {}
  try { ctx.chrome?.proc.kill("SIGKILL"); } catch {}
  try { fs.rmSync(ctx.chrome?.dir, { recursive: true, force: true }); } catch {}
  delete process.env.WEB_GEMINI_AISTUDIO_URL;
});

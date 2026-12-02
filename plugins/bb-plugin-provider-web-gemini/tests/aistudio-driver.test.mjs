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
<input class="file-input" type="file" multiple>
<mat-dialog-container id="copyright-acknowledgement-dialog" class="hidden"><button aria-label="Agree to the copyright acknowledgement">Acknowledge</button></mat-dialog-container>
<script>
const Q = new URLSearchParams(location.search);
const MODE = (document.cookie.match(/mockmode=(\\w+)/) || [])[1] || 'ok';
const $ = (id) => document.getElementById(id);
let temporary = false, generating = false, lastAnswer = '';
$('more').onclick = () => $('menu').classList.toggle('hidden');
$('temp').onclick = () => { temporary = true; $('menu').classList.add('hidden'); $('hdr').textContent = "Temporary chat Your conversation won't be saved automatically"; };
$('think').onclick = () => $('opts').classList.toggle('hidden');
document.querySelectorAll('mat-option').forEach((o) => o.onclick = () => { $('think').textContent = o.textContent; $('opts').classList.add('hidden'); });
$('grounding').onclick = (e) => e.target.setAttribute('aria-checked', e.target.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
$('plus').onclick = () => $('upload-menu').classList.remove('hidden');
document.querySelector('.upload-file-menu-item').onclick = () => { $('copyright-acknowledgement-dialog').classList.remove('hidden'); };
function turn(role, inner) {
  const t = document.createElement('ms-chat-turn');
  t.innerHTML = '<div class="chat-turn-container ' + role + '">' + inner + '</div>';
  $('chat').appendChild(t); return t;
}
function send() {
  if (generating || !$('tb').value) return;
  const text = $('tb').value; $('tb').value = '';
  turn('user', '<ms-text-chunk>' + text.slice(0, 40).replace(/</g, '') + '</ms-text-chunk>');
  generating = true; $('run').textContent = 'progress_activity Stop';
  if (MODE === 'reset') { setTimeout(() => { $('chat').innerHTML = ''; generating = false; $('run').textContent = 'Run Ctrl'; }, 800); return; }
  const m = turn('model', '<ms-chat-loading-indicator>Thinking</ms-chat-loading-indicator>');
  if (MODE === 'error') {
    setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="model-error">error Model isn\\'t available right now. Please wait a minute and try again.</div>'; generating = false; $('run').textContent = 'Run Ctrl'; }, 700);
    return;
  }
  setTimeout(() => { m.querySelector('.model').innerHTML = '<ms-thought-chunk><ms-text-chunk>thinking about it</ms-text-chunk></ms-thought-chunk>'; }, 500);
  setTimeout(() => {
    lastAnswer = '# Verdict\\n\\n* finding one\\n* finding two with **bold**';
    const a = turn('model', '<ms-text-chunk># Verdict\\nfinding one\\nfinding two with bold</ms-text-chunk><button aria-label="Open options">more_vert</button>');
    m.remove(); generating = false; $('run').textContent = 'Run Ctrl keyboard_return';
    a.querySelector('[aria-label="Open options"]').onclick = () => {
      const mi = document.createElement('button'); mi.setAttribute('role', 'menuitem'); mi.textContent = 'markdown_copy Copy as markdown';
      mi.onclick = () => { navigator.clipboard.writeText(lastAnswer); mi.remove(); };
      document.body.appendChild(mi);
    };
  }, 2200);
}
$('tb').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) send(); });
$('run').onclick = send;
</script>`;

function freePort() {
  return new Promise((res) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
}

async function startMock() {
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(MOCK_HTML); });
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
  ctx.mock = await startMock();
  ctx.chrome = await startChrome();
  process.env.WEB_GEMINI_AISTUDIO_URL = ctx.mock.url;
  ctx.driver = require("../src/aistudio-driver.js");
  ctx.driver._setHooks({ ensureChrome: async () => {} }); // Chrome is already running on the test port
});

const run = (extra = {}) => ctx.driver.sendPrompt({
  prompt: "audit this\nline two", model: "neon", thinking: "high", isNewChat: true, cdpPort: ctx.chrome.port, pollMs: 200, ...extra,
});

test("happy path: settings are applied and the Markdown answer is returned", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  const events = [];
  const thoughts = [];
  let submitted = 0;
  const res = await run({ onEvent: (e) => events.push(e.msg), onThoughtChunk: (c) => thoughts.push(c), onSubmitted: () => submitted++ });
  assert.equal(res.text, "# Verdict\n\n* finding one\n* finding two with **bold**");
  assert.equal(res.textSource, "aistudio-copy-markdown");
  assert.equal(res.meta.temporary, true, "temporary chat on");
  assert.equal(res.meta.groundingState, false, "grounding switched off");
  assert.equal(res.meta.thinkingShown, "High");
  assert.equal(res.meta.insertedChars, "audit this\nline two".length);
  assert.match(res.convId, /^aist-/);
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
  await assert.rejects(
    () => runWithCookie("error"),
    (e) => e.kind === "unavailable" && e.code === "WEB_GEMINI_AISTUDIO_UNAVAILABLE" && /isn.t available/.test(e.message),
  );
});

test("a chat that vanishes after submit is reported, not waited on forever", { skip: !haveChrome && "no Chrome", timeout: 60000 }, async () => {
  await assert.rejects(() => runWithCookie("reset"), (e) => e.kind === "failed" && /chat was reset/.test(e.message));
});

test("follow-ups reuse the marked AI Studio tab; files are explicit until upload consent", { skip: !haveChrome && "no Chrome" }, async () => {
  const first = await run();
  const second = await run({ convId: first.convId, isNewChat: false });
  assert.equal(second.meta.resumed, true);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-file-")), "pkg.md");
  fs.writeFileSync(tmp, "CODEWORD_INLINE");
  const inline = await run({ files: [tmp] });
  assert.equal(inline.meta.fileMode, "inline");
  assert.equal(inline.meta.files[0].name, "pkg.md");
  await assert.rejects(() => run({ files: [tmp], fileMode: "upload" }), (e) => e.code === "WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT");
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
});

test("failure classes map onto the pool's rotation rules", async () => {
  const { classifyFailure } = await import("../acp-server.mjs");
  const unavailable = classifyFailure(Object.assign(new Error("AI Studio model error: Model isn't available right now. Please wait a minute and try again."), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" }));
  assert.equal(unavailable.category, "transient");
  assert.equal(unavailable.rotatable, true);
  assert.equal(unavailable.cooldownMs, 0, "a capacity refusal must not park the account for 30 minutes");
  const login = classifyFailure(new Error("AI Studio session is not authenticated (sign in required)"));
  assert.equal(login.category, "auth-dead");
  const blocked = classifyFailure(Object.assign(new Error("unknown dialog on AI Studio page: terms"), { code: "WEB_GEMINI_UNKNOWN_DIALOG" }));
  assert.equal(blocked.category, "unknown-dialog");
});

test("AI Studio exposes the file mode session option", async () => {
  const { configOptionsFor } = await import("../acp-server.mjs");
  const oldSite = process.env.WEB_GEMINI_SITE;
  const oldMode = process.env.WEB_GEMINI_AISTUDIO_FILES;
  process.env.WEB_GEMINI_SITE = "aistudio";
  process.env.WEB_GEMINI_AISTUDIO_FILES = "inline";
  try {
    const option = configOptionsFor({ model: "neon", thinking: "low", account: "auto" }, [], { accounts: {} })
      .find((x) => x.id === "aistudio_files");
    assert.equal(option.currentValue, "inline");
    assert.deepEqual(option.options.map((x) => x.value), ["inline", "upload"]);
  } finally {
    if (oldSite == null) delete process.env.WEB_GEMINI_SITE; else process.env.WEB_GEMINI_SITE = oldSite;
    if (oldMode == null) delete process.env.WEB_GEMINI_AISTUDIO_FILES; else process.env.WEB_GEMINI_AISTUDIO_FILES = oldMode;
  }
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

test("a missing conversation gives the user a recovery message", { skip: !haveChrome && "no Chrome" }, async () => {
  await assert.rejects(
    () => run({ convId: "aist-missing-conversation", isNewChat: false }),
    (e) => e.code === "WEB_GEMINI_CONVERSATION_LOST" && /следующее сообщение начнёт новый чат/.test(e.message),
  );
});

// mock mode travels in a cookie set on the mock origin before the driver opens its own tab
async function runWithCookie(mode) {
  const { chromium } = ctx.driver.getPlaywright();
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${ctx.chrome.port}`);
  try {
    await b.contexts()[0].addCookies([{ name: "mockmode", value: mode, url: ctx.mock.url }]);
    return await run();
  } finally {
    await b.contexts()[0].clearCookies().catch(() => {});
    await b.close().catch(() => {});
  }
}

test("teardown", async () => {
  try { ctx.mock?.srv.close(); } catch {}
  try { ctx.chrome?.proc.kill("SIGKILL"); } catch {}
  try { fs.rmSync(ctx.chrome?.dir, { recursive: true, force: true }); } catch {}
  delete process.env.WEB_GEMINI_AISTUDIO_URL;
});

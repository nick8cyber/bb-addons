import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);


const MOCK_HTML = `<!doctype html><meta charset="utf-8"><title>Mock AI Studio</title>
<style>.hidden{display:none}</style>
<button class="account-switcher-button" aria-label="Google Account: Test (test@example.com)">test@example.com PRO</button>
<div id="hdr"></div>
<aside id="settings-panel">SETTINGS_SIDEBAR_SHOULD_NOT_BE_IN_EMPTY_TAIL</aside>
<button aria-label="View more actions" id="more">more_vert</button>
<div id="menu" class="cdk-overlay-pane hidden"><button role="menuitem" id="temp">incognito Temporary chat</button></div>
<button class="model-selector-card" id="card">Gemini 4 Neon gemini-4-neon</button>
<div id="model-rows" class="cdk-overlay-pane hidden">
  <button id="model-carousel-row-models/gemini-4-neon">Gemini 4 Neon gemini-4-neon</button>
  <button id="model-carousel-row-models/gemini-4-carbon">Gemini 4 Carbon gemini-4-carbon</button>
</div>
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
const SLOW_MENU_MS = Number((document.cookie.match(/slowmenums=(\\d+)/) || [])[1]) || 47000;
const PRESS_BLOCK_MS = Number((document.cookie.match(/pressblockms=(\\d+)/) || [])[1]) || 11500;
const $ = (id) => document.getElementById(id);
let temporary = false, generating = false, lastAnswer = '';
$('more').onclick = () => $('menu').classList.toggle('hidden');
$('temp').onclick = () => { temporary = true; $('menu').classList.add('hidden'); $('hdr').textContent = "Temporary chat Your conversation won't be saved automatically"; };
$('card').onclick = () => $('model-rows').classList.toggle('hidden');
$('model-rows').querySelectorAll('button').forEach((row) => row.onclick = () => {
  $('card').textContent = row.textContent;
  $('model-rows').classList.add('hidden');
});
$('think').onclick = () => {
  $('opts').classList.toggle('hidden');
  if (MODE === 'slowmenu' && !localStorage.getItem('slowed')) {
    localStorage.setItem('slowed', 'yes');
    const until = Date.now() + SLOW_MENU_MS; while (Date.now() < until);
  }
};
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
    // The following markup is a fixed fixture string. File names use textContent.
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
  const container = document.createElement('div');
  container.classList.add('chat-turn-container', role);
  // Only test-defined markup goes through innerHTML.
  container.innerHTML = inner;
  t.append(container);
  $('chat').appendChild(t); return t;
}
function send(rerun = false) {
  if (generating || (!rerun && !$('tb').value)) return;
  const text = rerun ? document.body.dataset.received : $('tb').value;
  document.body.dataset.received = text; $('tb').value = '';
  $('shelf').replaceChildren();
  if (!rerun) turn('user', '<ms-text-chunk></ms-text-chunk>').querySelector('ms-text-chunk').textContent = text.slice(0, 40);
  generating = true; $('run').textContent = 'progress_activity Stop';
  if (MODE === 'reset') { setTimeout(() => { $('chat').innerHTML = ''; generating = false; $('run').textContent = 'Run Ctrl'; }, 150); return; }
  const m = turn('model', '<ms-chat-loading-indicator>Thinking</ms-chat-loading-indicator>');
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
    rerunButton.onclick = () => { m.remove(); send(true); };
    setTimeout(() => {
      m.querySelector('.model').innerHTML = '<div class="model-error">error An internal error has occurred.</div>';
      const toast = document.createElement('mat-snack-bar-container');
      toast.className = 'v4-toast-error';
      toast.textContent = 'error Network error, try again. close';
      document.body.append(toast);
      generating = false; $('run').textContent = 'Run Ctrl';
    }, 80);
    return;
  }
  const errorOnce = text === 'capacity retry' && !localStorage.getItem('tried');
  if (text === 'wait for stop') return;
  if (MODE === 'unrecognized') {
    setTimeout(() => {
      m.querySelector('.model').innerHTML =
        '<div class="unrecognized-wrapper"><span class="unrecognized-body">UNRECOGNIZED_MODEL_PAYLOAD_TEXT</span></div>' +
        '<button aria-label="Open options">more_vert</button>';
      m.querySelector('[aria-label="Open options"]').onclick = () => {
        const mi = document.createElement('button');
        mi.setAttribute('role', 'menuitem');
        mi.textContent = 'markdown_copy Copy as markdown';
        mi.onclick = () => {
          const copy = document.createElement('textarea');
          copy.value = 'COPIED_MARKDOWN_FROM_EMPTY_TURN_42';
          document.body.append(copy);
          copy.select();
          document.execCommand('copy');
          copy.remove();
          mi.remove();
        };
        document.body.appendChild(mi);
      };
      generating = false;
      $('run').textContent = 'Run Ctrl';
    }, 50);
    return;
  }
  if (MODE === 'thinkthenhang') {
    if (!localStorage.getItem('emptied_once')) {
      localStorage.setItem('emptied_once', 'yes');
      setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="thought-detail-text">thinking only</div>'; generating = false; $('run').textContent = 'Run Ctrl'; }, 50);
      return;
    }
    // Second send (the ask) stays generating with Stop visible until recovery timeout clicks Stop.
    return;
  }
  if (text === 'think only' || text.startsWith('think always') || (MODE === 'thinkalways')) {
    setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="thought-detail-text">thinking only</div>'; generating = false; $('run').textContent = 'Run Ctrl'; }, 50);
    return;
  }
  if (MODE === 'error' || MODE === 'throttled' || errorOnce) {
    localStorage.setItem('tried', 'yes');
    const rerunButton = document.createElement('button');
    rerunButton.setAttribute('aria-label', 'Rerun this turn');
    m.append(rerunButton);
    rerunButton.onclick = () => { m.remove(); send(true); };
    setTimeout(() => { m.querySelector('.model').innerHTML = '<div class="model-error">error Model isn\\'t available right now. Please wait a minute and try again.</div>'; if (MODE === 'throttled') m.querySelector('.model-error').textContent = 'Rate limit exceeded'; generating = false; $('run').textContent = 'Run Ctrl'; }, 80);
    return;
  }
  setTimeout(() => { m.className = 'thought-activity-host'; m.querySelector('.model').innerHTML = '<div class="thought-detail-text">thinking about it</div>'; }, 50);
  setTimeout(() => {
    lastAnswer = '# Verdict\\n\\n* finding one\\n* finding two with **bold**';
    const a = turn('model', '<ms-text-chunk># Verdict\\nfinding one\\nfinding two with bold</ms-text-chunk><button aria-label="Open options">more_vert</button>');
    if (text.startsWith('follow up')) {
      lastAnswer = text;
      a.querySelector('ms-text-chunk').textContent = text;
    }
    generating = false; $('run').textContent = 'Run Ctrl keyboard_return';
    a.querySelector('[aria-label="Open options"]').onclick = () => {
      const mi = document.createElement('button'); mi.setAttribute('role', 'menuitem'); mi.textContent = 'markdown_copy Copy as markdown';
      mi.onclick = () => { document.body.dataset.copies = String(Number(document.body.dataset.copies || 0) + 1); if (text === 'empty capture') { mi.remove(); return; } const copy = document.createElement('textarea'); copy.value = text === 'copy mismatch' ? 'unrelated response' : lastAnswer; document.body.append(copy); copy.select(); document.execCommand('copy'); copy.remove(); mi.remove(); };
      document.body.appendChild(mi);
    };
  }, 150);
}
$('tb').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.ctrlKey) return;
  document.body.dataset.presses = String(Number(document.body.dataset.presses || 0) + 1);
  if (MODE === 'latepress' || MODE === 'lostpress') { const until = Date.now() + PRESS_BLOCK_MS; while (Date.now() < until); }
  const planDialogs = {
    plan: 'Unlock Gemini Carbon close Gemini Carbon needs a Google AI Ultra plan or a Gemini API key.',
    noplan: 'Unlock Gemini Neon close Gemini Neon needs a Google AI plan or a Gemini API key.',
    paidplan: 'Unlock Gemini Neon close Gemini Neon is available on a paid Google AI plan, or with a Gemini API key.',
    newwording: 'Unlock Gemini Neon close Upgrade to keep going.',
  };
  if (planDialogs[MODE]) {
    const dialog = document.createElement('mat-dialog-container');
    dialog.textContent = planDialogs[MODE];
    document.body.append(dialog);
    return;
  }
  if (MODE !== 'lostpress' && MODE !== 'ignoredpress') send();
});
$('run').onclick = () => {
  if (!generating) { send(); return; }
  document.body.dataset.stopped = 'yes';
  generating = false;
  $('run').textContent = 'Run Ctrl';
};
if (sessionStorage.getItem('mock-restore-turn')) {
  turn('user', '<ms-text-chunk>restored</ms-text-chunk>');
}
</script>`;

function freePort() {
  return new Promise((res) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
}

async function startMock() {
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(MOCK_HTML); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

async function stopChrome(proc, dir) {
  const signalGroup = (signal) => {
    if (!proc.pid) return false;
    try { return process.kill(-proc.pid, signal); }
    catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  };
  try {
    if (signalGroup("SIGTERM")) {
      const deadline = Date.now() + 2500;
      while (signalGroup(0)) {
        if (Date.now() >= deadline) {
          const exited = proc.exitCode === null && proc.signalCode === null
            ? new Promise((resolve) => proc.once("exit", resolve)) : null;
          signalGroup("SIGKILL");
          await exited;
          break;
        }
        await delay(50);
      }
    }
  } finally {
    // Removing a temporary profile is best-effort, including after a failed launch.
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    catch {}
  }
}

async function startChrome() {
  // provider-argon §6 п. 35 (r37): библиотека браузера — тем же путём, что у
  // драйвера (getPlaywright), а не прямым require.
  const { chromium } = require("../../src/aistudio-driver.js").getPlaywright();
  const browserPath = process.env.GEMINI_CHROME_BIN || process.env.CHROME_BIN || chromium.executablePath();
  fs.accessSync(browserPath, fs.constants.X_OK);
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-test-chrome-"));
  const proc = spawn(browserPath, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "about:blank"], {
    detached: true, stdio: "ignore",
  });
  let spawnError;
  proc.on("error", (error) => { spawnError = error; });
  try {
    for (let i = 0; i < 60; i++) {
      if (spawnError) throw spawnError;
      if (proc.exitCode !== null) throw new Error(`Browser exited with code ${proc.exitCode}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (response.ok) return { port, proc, dir, browserPath, version: (await response.json()).Browser };
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("Browser did not open the CDP endpoint at " + browserPath);
  } catch (error) {
    await stopChrome(proc, dir);
    throw error;
  }
}

export async function makeStudioPage() {
  const mock = await startMock();
  let chrome;
  try { chrome = await startChrome(); }
  catch (error) { mock.srv.close(); throw error; }
  const oldUrl = process.env.WEB_GEMINI_AISTUDIO_URL;
  process.env.WEB_GEMINI_AISTUDIO_URL = mock.url;
  const driver = require("../../src/aistudio-driver.js");
  driver._setHooks({
    ensureChrome: async ({ headless }) => {
      if (headless !== "xvfb") throw new Error("expected xvfb");
    },
    submitPollMs: 50,
    uiSettleMs: 10,
  });
  const connect = () => driver.getPlaywright().chromium.connectOverCDP("http://127.0.0.1:" + chrome.port);
  const run = (options) => driver.sendPrompt({ prompt: "audit this\nline two", model: "neon", thinking: "high",
    isNewChat: true, cdpPort: chrome.port, pollMs: 50, ...options });
  return {
    mock, chrome, driver, connect, run,
    async runWithCookie(mode, options, extraCookies = []) {
      const b = await connect();
      try {
        await b.contexts()[0].addCookies([
          { name: "mockmode", value: mode, url: mock.url },
          ...extraCookies.map(([name, value]) => ({ name, value: String(value), url: mock.url })),
        ]);
        return await run(options);
      } finally {
        await b.contexts()[0].clearCookies().catch(() => {});
        await b.close().catch(() => {});
      }
    },
    async close() {
      driver._resetHooks();
      mock.srv.close();
      try { await stopChrome(chrome.proc, chrome.dir); }
      finally {
        if (oldUrl === undefined) delete process.env.WEB_GEMINI_AISTUDIO_URL;
        else process.env.WEB_GEMINI_AISTUDIO_URL = oldUrl;
      }
    },
  };
}

export async function findStudioTab(browser, convId) {
  for (const page of browser.contexts()[0].pages()) {
    if (await page.evaluate(() => window.name).catch(() => "") === "bb-aistudio:" + convId) return page;
  }
  throw new Error("Cannot find the marked test tab " + convId);
}

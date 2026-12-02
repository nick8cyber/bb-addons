'use strict';
// AI Studio driver for provider-web-gemini (selected with WEB_GEMINI_SITE=aistudio or by the
// "Gemini (AI Studio)" provider). It drives the ordinary aistudio.google.com web UI of an already
// signed-in pool Chrome over CDP, in its own tab. It does the same things a person does with the
// mouse and keyboard: no header spoofing, no calls to internal endpoints, no captcha handling.
// When the page wants a human (sign-in, terms, captcha) it stops with a distinct error.
//
// Scope, on purpose: one prompt -> one answer in a fresh chat (temporary chat by default).
// Not supported: follow-up turns in the same conversation, file attachments, generated files.
// Account pool, leases, Chrome launch and error classification stay in acp-server.mjs / gemini-driver.js.

const gemini = require('./gemini-driver.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// test seam (like _setDriverHooks in gemini-driver): tests replace Chrome launch with a prepared browser
const hooks = { ensureChrome: (o) => gemini.ensureChrome(o) };
function _setHooks(h) { Object.assign(hooks, h); }
const baseUrl = () => String(process.env.WEB_GEMINI_AISTUDIO_URL || 'https://aistudio.google.com').replace(/\/+$/, '');

// plugin model value -> AI Studio model id (ids as listed by the AI Studio model picker on 2026-12-02)
const MODEL_IDS = {
  neon: 'gemini-4-neon',
  carbon: 'gemini-4-carbon',
  hydrogen: 'gemini-4-hydrogen',
  flash: 'gemini-3.8-flash',
  'flash-lite': 'gemini-3.5-flash-lite',
};

const SEL = {
  prompt: 'textarea[aria-label="Enter a prompt"]',
  run: 'button.ctrl-enter-submits',
  moreActions: 'button[aria-label="View more actions"]',
  modelCard: 'button.model-selector-card',
  thinking: 'mat-select[aria-label="Thinking Level"]',
  account: 'button.account-switcher-button',
};
const SWITCHES = ['Structured outputs', 'Code execution', 'Function calling', 'Grounding with Google Search', 'Grounding with Google Maps', 'Browse the url context'];

// codes understood by classifyFailure() in acp-server.mjs
const CODE = {
  login: undefined, // classified by message: "not authenticated"
  blocked: 'WEB_GEMINI_UNKNOWN_DIALOG',
  unavailable: 'WEB_GEMINI_AISTUDIO_UNAVAILABLE',
  stalled: 'WEB_GEMINI_STALLED',
  timeout: 'WEB_GEMINI_STREAM_TIMEOUT',
  cancelled: 'ARGON_CANCELLED',
};

class AiStudioError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'AiStudioError';
    this.kind = kind; // login | blocked | layout | model | unavailable | stalled | timeout | failed | truncated | cancelled | unsupported
    if (CODE[kind]) this.code = CODE[kind];
    Object.assign(this, extra);
  }
}

function resolveModelId(model) {
  const m = String(model || 'neon').toLowerCase().trim();
  if (MODEL_IDS[m]) return MODEL_IDS[m];
  if (/^gemini-[\w.-]+$/.test(m)) return m; // explicit AI Studio id
  throw new gemini.ModelUnavailable('model', `${model} has no known AI Studio model id`);
}

function envFlag(name, dflt) {
  const v = process.env[name];
  if (v == null || v === '') return dflt;
  return !/^(0|false|no|off)$/i.test(v);
}

async function readState(page) {
  return page.evaluate(() => {
    const run = document.querySelector('button.ctrl-enter-submits');
    const runTxt = run ? run.innerText.replace(/\s+/g, ' ').trim() : null;
    const turns = [...document.querySelectorAll('ms-chat-turn')];
    const model = turns.filter((t) => t.querySelector('.chat-turn-container.model'));
    const last = model[model.length - 1];
    const thought = last ? [...last.querySelectorAll('ms-thought-chunk')].map((x) => x.innerText).join('\n') : '';
    const answerLen = last
      ? [...last.querySelectorAll('ms-text-chunk')].filter((x) => !x.closest('ms-thought-chunk')).reduce((n, x) => n + (x.innerText || '').trim().length, 0)
      : 0;
    const loading = last ? last.querySelector('ms-chat-loading-indicator') : null;
    const errEl = last ? last.querySelector('.model-error') : null;
    const alerts = [...document.querySelectorAll('[role=alert], ms-callout, .error-container, .error-message, snack-bar-container, simple-snack-bar')]
      .map((x) => (x.innerText || '').trim()).filter(Boolean).map((s) => s.slice(0, 300));
    return {
      runTxt,
      stopVisible: /stop/i.test(runTxt || ''),
      busy: !!document.querySelector('ms-chat-loading-indicator'),
      phase: loading ? loading.innerText.replace(/\s+/g, ' ').trim().slice(0, 60) : '',
      turns: turns.length,
      modelTurns: model.length,
      answerLen,
      thought,
      modelError: errEl ? errEl.innerText.replace(/\s+/g, ' ').trim().slice(0, 300) : '',
      alerts,
      tokens: (document.body.innerText.match(/([\d,.]+)\s+tokens/) || [])[1] || null,
      temporary: /won.?t be saved automatically/i.test(document.body.innerText),
      url: location.href,
    };
  });
}

async function switchState(page, label) {
  const sw = page.locator(`button[role=switch][aria-label="${label}"]`);
  if (!(await sw.count())) return null;
  return (await sw.first().getAttribute('aria-checked')) === 'true';
}

async function assertUsable(page, log) {
  const url = page.url();
  if (/accounts\.google\.com|\/sorry\//.test(url)) {
    throw new AiStudioError('login', `AI Studio session is not authenticated: redirected to ${url.slice(0, 100)}`);
  }
  try {
    await page.locator(SEL.prompt).waitFor({ timeout: 45_000 });
  } catch {
    const t = await page.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => '');
    if (/sign in|войти/i.test(t)) throw new AiStudioError('login', 'AI Studio session is not authenticated (sign in required)');
    if (/verify|captcha|unusual|terms|условия/i.test(t)) throw new AiStudioError('blocked', `unknown dialog on AI Studio page: ${t.replace(/\s+/g, ' ').slice(0, 160)}`);
    throw new AiStudioError('layout', `AI Studio prompt box not found; url=${page.url().slice(0, 100)}`);
  }
  const txt = await page.evaluate(() => document.body.innerText).catch(() => '');
  if (/unusual traffic|verify (it'?s|you'?re) (you|human)|подтвердите, что вы не робот/i.test(txt)) {
    throw new AiStudioError('blocked', 'unknown dialog: captcha / unusual traffic page on AI Studio');
  }
  const acct = await page.locator(SEL.account).first().getAttribute('aria-label').catch(() => null);
  log(`account: ${acct}`);
  return acct;
}

async function ensureTemporary(page, want, log) {
  const isOn = () => page.evaluate(() => /won.?t be saved automatically/i.test(document.body.innerText));
  // the mode is sticky in the browser session, so read the current state before toggling
  if ((await isOn()) === want) return want;
  await page.locator(SEL.moreActions).click();
  const item = page.locator('button[role=menuitem]', { hasText: 'Temporary chat' }).first();
  await item.waitFor({ timeout: 10_000 });
  await item.click();
  await sleep(1500);
  const ok = await isOn();
  log(`temporary chat: ${ok}`);
  return ok;
}

async function ensureModel(page, modelId, log) {
  const card = page.locator(SEL.modelCard).first();
  const txt = (await card.innerText()).replace(/\s+/g, ' ');
  if (txt.includes(modelId)) return txt;
  log(`model card shows "${txt.slice(0, 60)}", selecting ${modelId}`);
  await card.click();
  await sleep(800);
  const row = page.locator('.cdk-overlay-pane button', { hasText: modelId }).first();
  if (!(await row.count())) {
    await page.keyboard.press('Escape').catch(() => {});
    throw new gemini.ModelUnavailable('model', `${modelId} not in AI Studio model list`);
  }
  await row.click();
  await sleep(1200);
  const after = (await page.locator(SEL.modelCard).first().innerText()).replace(/\s+/g, ' ');
  if (!after.includes(modelId)) throw new gemini.ModelUnavailable('model', `could not select ${modelId}; card: ${after.slice(0, 80)}`);
  return after;
}

async function ensureThinking(page, level, log) {
  if (!level) return null;
  const sel = page.locator(SEL.thinking).first();
  if (!(await sel.count())) return null;
  const want = String(level).toLowerCase();
  const cur = (await sel.innerText()).trim();
  if (cur.toLowerCase() === want) return cur;
  await sel.click();
  const opt = page.locator('mat-option', { hasText: new RegExp(`^\\s*${want}\\s*$`, 'i') }).first();
  try {
    await opt.waitFor({ timeout: 8000 });
  } catch {
    const all = await page.locator('mat-option').allInnerTexts().catch(() => []);
    await page.keyboard.press('Escape').catch(() => {});
    throw new gemini.ModelUnavailable('thinking', `${level} level not offered; options: ${all.join(', ')}`);
  }
  await opt.click();
  await sleep(500);
  const after = (await sel.innerText()).trim();
  log(`thinking: ${cur} -> ${after}`);
  if (after.toLowerCase() !== want) throw new AiStudioError('layout', `thinking level is "${after}", wanted "${level}"`);
  return after;
}

async function ensureGrounding(page, wanted, log) {
  const label = 'Grounding with Google Search';
  const cur = await switchState(page, label);
  if (cur === null) { log('grounding switch not offered for this model'); return null; }
  if (cur !== wanted) {
    await page.locator(`button[role=switch][aria-label="${label}"]`).first().click();
    await sleep(600);
  }
  const after = await switchState(page, label);
  log(`grounding: ${cur} -> ${after}`);
  if (after !== wanted) throw new AiStudioError('layout', `grounding switch stayed ${after}`);
  return after;
}

async function copyLastAsMarkdown(page, ctx, log) {
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl() });
  } catch (e) { log(`grantPermissions: ${String(e.message).slice(0, 80)}`); }
  const turn = page.locator('ms-chat-turn').filter({ has: page.locator('.chat-turn-container.model') }).last();
  await turn.scrollIntoViewIfNeeded().catch(() => {});
  await turn.hover();
  await turn.locator('button[aria-label="Open options"]').click({ force: true });
  const item = page.locator('[role=menuitem]', { hasText: /Copy as markdown/i }).first();
  await item.waitFor({ timeout: 8000 });
  await item.click();
  await sleep(700);
  return page.evaluate(() => navigator.clipboard.readText());
}

async function lastModelTurnText(page) {
  return page.evaluate(() => {
    const t = [...document.querySelectorAll('ms-chat-turn')].filter((x) => x.querySelector('.chat-turn-container.model')).pop();
    if (!t) return '';
    return [...t.querySelectorAll('ms-text-chunk')].filter((x) => !x.closest('ms-thought-chunk')).map((x) => x.innerText).join('\n').trim();
  });
}

/**
 * Same call shape as gemini-driver.sendPrompt (the fields acp-server passes), AI Studio behind it.
 * Returns a String object with .text / .rawText / .convId / .meta like the Gemini driver does.
 */
async function sendPrompt({
  prompt,
  model = 'neon',
  thinking = 'high',
  convId = null,
  isNewChat = true,
  signal = null,
  onChunk = null,
  onThoughtChunk = null,
  headless = null,
  profile = null,
  restart = false,
  files = null,
  file = null,
  onSubmitted = null,
  cdpPort = null,
  shouldCancel = null,
  stateDir = null,
  screenshotDir = null,
  snapshotPath = null,
  accountId = null,
  stallMs = null,
  grounding = false,
  temporary = null,
  maxMs = null,
  pollMs = 3000,
  onEvent = null,
} = {}) {
  if (convId && !isNewChat) {
    throw new AiStudioError('unsupported', 'AI Studio driver does not support follow-up turns in an existing conversation');
  }
  if ((Array.isArray(files) && files.length) || file) {
    throw new AiStudioError('unsupported', 'AI Studio driver does not attach files');
  }
  const modelId = resolveModelId(model);
  const useTemporary = temporary == null ? envFlag('WEB_GEMINI_AISTUDIO_TEMPORARY', true) : Boolean(temporary);
  const stallLimit = Number(stallMs) > 0 ? Number(stallMs) : Number(process.env.WEB_GEMINI_AISTUDIO_STALL_MS) || 30 * 60_000;
  const maxLimit = Number(maxMs) > 0 ? Number(maxMs) : Number(process.env.WEB_GEMINI_AISTUDIO_MAX_MS) || 60 * 60_000;
  const t0 = Date.now();
  const log = (msg) => {
    try { if (typeof onEvent === 'function') onEvent({ t: Date.now() - t0, msg }); } catch {}
  };
  const port = cdpPort != null ? String(cdpPort) : undefined;

  // Shared account Chrome: reuse a running one, launch (windowed/xvfb/native) only when absent.
  await hooks.ensureChrome({ headless, port, profile, stateDir, restart });

  const pw = gemini.getPlaywright();
  const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${port || process.env.GEMINI_CDP_PORT || '9222'}`);
  let page = null;
  const meta = { site: 'aistudio', model: modelId, thinking, grounding: Boolean(grounding), temporary: useTemporary, promptChars: prompt.length, account: accountId };
  const cancelReason = () => {
    try {
      if (signal && signal.aborted) return 'cancelled';
      return shouldCancel ? shouldCancel() : false;
    } catch { return false; }
  };
  try {
    const ctx = browser.contexts()[0];
    page = await ctx.newPage(); // own tab: other tabs of the account's Chrome are never touched
    await page.bringToFront().catch(() => {});
    const url = `${baseUrl()}/prompts/new_chat?model=${encodeURIComponent(modelId)}`;
    log(`goto ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    meta.accountLabel = await assertUsable(page, log);
    await sleep(2500);
    meta.temporary = await ensureTemporary(page, useTemporary, log);
    if (meta.temporary !== useTemporary) throw new AiStudioError('layout', `temporary chat is ${meta.temporary}, wanted ${useTemporary}`);
    meta.modelCard = (await ensureModel(page, modelId, log)).slice(0, 160);
    meta.thinkingShown = await ensureThinking(page, thinking, log);
    meta.groundingState = await ensureGrounding(page, Boolean(grounding), log);
    meta.switches = {};
    for (const l of SWITCHES) meta.switches[l] = await switchState(page, l);

    const text = String(prompt).replace(/\r\n/g, '\n');
    const tb = page.locator(SEL.prompt);
    await tb.fill(text);
    await sleep(800);
    const got = await tb.inputValue();
    meta.insertedChars = got.length;
    log(`inserted ${got.length}/${text.length} chars`);
    if (got.length !== text.length) throw new AiStudioError('truncated', `prompt box holds ${got.length} of ${text.length} chars`);
    if (cancelReason()) throw new AiStudioError('cancelled', 'prompt cancelled before submit');

    await tb.press('Control+Enter');
    const tSend = Date.now();
    log('run pressed (Ctrl+Enter)');
    for (let i = 0; ; i++) {
      const s = await readState(page);
      if (s.turns >= 1) break;
      if (i > 40) throw new AiStudioError('failed', `prompt was not submitted; run=${s.runTxt} alerts=${s.alerts.join(' | ')}`);
      await sleep(1000);
    }
    log('submitted');
    if (typeof onSubmitted === 'function') { try { onSubmitted(); } catch {} }

    let lastProgress = Date.now(), lastSig = '', lastLog = 0, doneStreak = 0, errStreak = 0, resetStreak = 0, st = null, sentThought = '';
    for (;;) {
      await sleep(pollMs);
      const why = cancelReason();
      if (why) {
        // stop generation the way a user would: press the Stop button
        await page.locator(SEL.run).click({ timeout: 3000 }).catch(() => {});
        throw new AiStudioError('cancelled', `prompt cancelled (${why})`);
      }
      try { st = await readState(page); errStreak = 0; } catch (e) {
        if (++errStreak >= 8) throw new AiStudioError('failed', `AI Studio page unreadable: ${String(e.message).slice(0, 160)}`);
        continue;
      }
      const working = st.stopVisible || st.busy;
      if (typeof onThoughtChunk === 'function' && st.thought.length > sentThought.length) {
        const delta = st.thought.startsWith(sentThought) ? st.thought.slice(sentThought.length) : st.thought;
        sentThought = st.thought;
        try { onThoughtChunk(delta); } catch {}
      }
      const sig = `${st.answerLen}/${st.thought.length}/${st.modelTurns}/${working}/${st.phase}`;
      const changed = sig !== lastSig;
      if (changed) { lastSig = sig; lastProgress = Date.now(); }
      if ((changed && Date.now() - lastLog > 20_000) || Date.now() - lastLog > 60_000) {
        lastLog = Date.now();
        log(`state run="${st.runTxt}" working=${working} phase="${st.phase}" answer=${st.answerLen} thought=${st.thought.length} tokens=${st.tokens}`);
      }
      if (!baseUrl().startsWith('file:') && !/aistudio\.google\.com/.test(st.url) && !st.url.startsWith(baseUrl())) {
        throw new AiStudioError('failed', `tab left AI Studio: ${st.url.slice(0, 100)}`);
      }
      if (st.alerts.length) meta.alerts = st.alerts;
      if (st.modelError && !working) {
        meta.modelError = st.modelError;
        // "Model isn't available right now. Please wait a minute and try again." = capacity refusal
        throw new AiStudioError(/isn.t available|try again|overloaded|capacity|unavailable/i.test(st.modelError) ? 'unavailable' : 'failed', `AI Studio model error: ${st.modelError}`);
      }
      if (st.alerts.length && !working && st.answerLen === 0 && /fail|error|quota|exceed|try again|unable|blocked|safety|limit/i.test(st.alerts.join(' '))) {
        throw new AiStudioError('failed', `AI Studio error: ${st.alerts.join(' | ').slice(0, 300)}`);
      }
      if (st.turns === 0) { if (++resetStreak >= 3) throw new AiStudioError('failed', 'chat was reset: no turns on the page after submit'); } else resetStreak = 0;
      if (!working && st.modelTurns >= 1 && st.answerLen > 0) { if (++doneStreak >= 3) break; } else doneStreak = 0;
      if (!working && st.modelTurns === 0 && st.turns > 0 && Date.now() - tSend > 60_000) throw new AiStudioError('failed', `no model turn 60s after submit; run="${st.runTxt}"`);
      if (!working && st.modelTurns >= 1 && st.answerLen === 0 && Date.now() - lastProgress > 90_000) throw new AiStudioError('failed', 'model turn finished with an empty answer');
      // while the Run button shows Stop the model is working: wait, do not cut on short silence
      if (working && Date.now() - lastProgress > stallLimit) throw new AiStudioError('stalled', `generation stalled: still working but nothing changed for ${Math.round((Date.now() - lastProgress) / 1000)}s`);
      if (Date.now() - tSend > maxLimit) throw new AiStudioError('timeout', `stream_timeout: exceeded ${Math.round(maxLimit / 1000)}s`);
    }
    meta.generationSeconds = Math.round((Date.now() - tSend) / 1000);
    meta.tokensShown = st.tokens;
    meta.temporaryAfter = st.temporary;
    log(`generation finished after ${meta.generationSeconds}s, answer=${st.answerLen} chars`);

    let markdown = null;
    try { markdown = await copyLastAsMarkdown(page, ctx, log); } catch (e) { log(`copy-as-markdown failed: ${String(e.message).slice(0, 120)}`); }
    const domText = await lastModelTurnText(page);
    const answer = markdown && markdown.trim() ? markdown : domText;
    meta.markdownFromClipboard = Boolean(markdown && markdown.trim());
    meta.markdownChars = markdown ? markdown.length : 0;
    meta.domTextChars = domText.length;
    if (screenshotDir) {
      try {
        require('fs').mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
        await page.screenshot({ path: require('path').join(screenshotDir, `aistudio-${Date.now()}.png`) });
      } catch {}
    }
    if (snapshotPath) await page.screenshot({ path: snapshotPath }).catch(() => {});
    if (typeof onChunk === 'function') { try { onChunk(answer); } catch {} }

    const res = new String(answer);
    res.text = answer;
    res.rawText = answer;
    res.textSource = markdown ? 'aistudio-copy-markdown' : 'aistudio-dom';
    res.thinking = null;
    res.meta = meta;
    res.convId = null; // temporary chat has no id; every turn starts a new chat
    res.downloaded = null;
    res.files = [];
    res.search = { status: 'unbound', queries: [], sources: [], unknownRows: [] };
    res.responseId = null;
    return res;
  } catch (e) {
    if (e && typeof e === 'object') e.aistudioMeta = meta;
    if (page && snapshotPath) await page.screenshot({ path: snapshotPath.replace(/\.png$/, '') + '-error.png' }).catch(() => {});
    if (page && screenshotDir) {
      try {
        require('fs').mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
        await page.screenshot({ path: require('path').join(screenshotDir, `aistudio-error-${Date.now()}.png`) });
      } catch {}
    }
    throw e;
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {}); // only disconnects from the shared Chrome
  }
}

module.exports = {
  ...gemini,
  sendPrompt,
  AiStudioError,
  resolveModelId,
  MODEL_IDS,
  isAiStudio: true,
  _setHooks,
};

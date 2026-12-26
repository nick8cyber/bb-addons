'use strict';
// AI Studio driver for provider-web-gemini (selected with WEB_GEMINI_SITE=aistudio or by the
// "Gemini (AI Studio)" provider). It drives the ordinary aistudio.google.com web UI of an already
// signed-in pool Chrome over CDP, in its own tab. It does the same things a person does with the
// mouse and keyboard: no header spoofing, no calls to internal endpoints, no captcha handling.
// When the page wants a human (sign-in, terms, captcha) it stops with a distinct error.
//
// Вкладка временного чата живёт между ходами и помечается synthetic convId.
// Текстовые файлы вставляются inline; upload использует обычный file chooser.
// Account pool, leases, Chrome launch and error classification stay in acp-server.mjs / gemini-driver.js.

const gemini = require('./gemini-driver.js');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// A loaded server answers a click late: on 2026-12-24 the menu was already open when 10 s ran out.
const PAGE_ACTION_MS = 45_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// test seam (like _setDriverHooks in gemini-driver): tests replace Chrome launch and shorten fixed waits
const DEFAULT_HOOKS = Object.freeze({
  ensureChrome: (o) => gemini.ensureChrome(o),
  pageActionMs: PAGE_ACTION_MS,
  pressTimeoutMs: 10_000,
  submitPollMs: 1_000,
  uiSettleMs: null,
});
const hooks = { ...DEFAULT_HOOKS };
function _setHooks(h) { Object.assign(hooks, h); }
function _resetHooks() { Object.assign(hooks, DEFAULT_HOOKS); }
const uiSleep = (ms) => sleep(hooks.uiSettleMs != null ? Math.min(ms, hooks.uiSettleMs) : ms);
function baseUrl() {
  const raw = process.env.WEB_GEMINI_AISTUDIO_URL || 'https://aistudio.google.com';
  if (/^https:\/\/aistudio\.google\.com\/?$|^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+\/?$/i.test(raw)) {
    try { return new URL(raw).origin; } catch {}
  }
  throw new Error('WEB_GEMINI_AISTUDIO_URL must be the official AI Studio or a loopback HTTP address with a port');
}

// plugin model value -> AI Studio model id (ids as listed by the AI Studio model picker on 2026-12-02)
const MODEL_IDS = {
  neon: 'gemini-4-neon',
  carbon: 'gemini-4-carbon',
  hydrogen: 'gemini-4-hydrogen',
  flash: 'gemini-3.8-flash',
  'flash-lite': 'gemini-3.5-flash-lite',
  fast: 'gemini-3.5-flash-lite',
  pro: 'gemini-3.1-pro-preview',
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
  login: 'WEB_GEMINI_AISTUDIO_AUTH',
  layout: 'WEB_GEMINI_AISTUDIO_LAYOUT',
  failed: 'WEB_GEMINI_AISTUDIO_PAGE_ERROR',
  empty: 'WEB_GEMINI_AISTUDIO_EMPTY_ANSWER',
  truncated: 'WEB_GEMINI_AISTUDIO_LAYOUT',
  unsupported: 'WEB_GEMINI_AISTUDIO_PAGE_ERROR',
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
    this.failureType = kind;
    if (CODE[kind]) this.code = CODE[kind];
    Object.assign(this, extra);
  }
}

function resolveModelId(model, { allowExplicitModelId = false } = {}) {
  const m = String(model || 'neon').toLowerCase().trim();
  if (Object.hasOwn(MODEL_IDS, m)) return MODEL_IDS[m];
  if (allowExplicitModelId && /^gemini-[\w.-]+$/.test(m)) return m;
  throw new AiStudioError('unsupported', `${model} has no known AI Studio model id`, { code: 'WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN' });
}

// PLUG-600 review: --model may be an alias in any case ("NEON") or a full AI Studio
// id ("gemini-4-neon"); map it back to the pool key used by accountOrder/busyWaitMs.
function poolModelKey(model) {
  const m = String(model || '').toLowerCase().trim();
  if (Object.hasOwn(MODEL_IDS, m)) return m;
  let id = null;
  try { id = resolveModelId(model, { allowExplicitModelId: true }); } catch { return null; }
  return Object.keys(MODEL_IDS).find((k) => MODEL_IDS[k] === id) ?? null;
}

function envFlag(name, dflt) {
  const v = process.env[name];
  if (v == null || v === '') return dflt;
  return !/^(0|false|no|off)$/i.test(v);
}

async function readState(page, { afterModelTurns = 0, baselineAlerts = [] } = {}) {
  return page.evaluate(({ afterModelTurns, baselineAlerts }) => {
    const run = document.querySelector('button.ctrl-enter-submits');
    const runTxt = run ? run.innerText.replace(/\s+/g, ' ').trim() : null;
    const turns = [...document.querySelectorAll('ms-chat-turn')];
    const model = turns.filter((t) => t.querySelector('.chat-turn-container.model'));
    const newModel = model.slice(afterModelTurns);
    const last = newModel[newModel.length - 1];
    const thoughtNodes = newModel.flatMap((turn) => [...turn.querySelectorAll('.thought-activity-host .thought-detail-text')]);
    if (!thoughtNodes.length) thoughtNodes.push(...newModel.flatMap((turn) => [...turn.querySelectorAll('ms-thought-chunk')]));
    const thought = thoughtNodes.map((x) => x.innerText).join('\n');
    const answerLen = last
      ? [...last.querySelectorAll('ms-text-chunk')].filter((x) => !x.closest('ms-thought-chunk')).reduce((n, x) => n + (x.innerText || '').trim().length, 0)
      : 0;
    const answerText = last
      ? [...last.querySelectorAll('ms-text-chunk')].filter((x) => !x.closest('ms-thought-chunk')).map((x) => x.innerText || '').join('\n').trim()
      : '';
    const loading = last ? last.querySelector('ms-chat-loading-indicator') : null;
    const errEl = last ? last.querySelector('.model-error') : null;
    const alerts = [...document.querySelectorAll('[role=alert], ms-callout, .error-container, .error-message, snack-bar-container, mat-snack-bar-container, .v4-toast-error, simple-snack-bar')]
      .map((x) => (x.innerText || '').trim()).filter(Boolean).map((s) => s.slice(0, 300))
      .filter((s) => !baselineAlerts.includes(s));
    return {
      runTxt,
      stopVisible: /stop/i.test(runTxt || ''),
      busy: !!document.querySelector('ms-chat-loading-indicator'),
      phase: loading ? loading.innerText.replace(/\s+/g, ' ').trim().slice(0, 60) : '',
      turns: turns.length,
      modelTurns: model.length,
      newModelTurns: newModel.length,
      turnId: last?.id || null,
      answerLen,
      answerText,
      thought,
      modelError: errEl ? errEl.innerText.replace(/\s+/g, ' ').trim().slice(0, 300) : '',
      alerts,
      tokens: (document.body.innerText.match(/([\d,.]+)\s+tokens/) || [])[1] || null,
      temporary: /won.?t be saved automatically/i.test(document.body.innerText),
      url: location.href,
    };
  }, { afterModelTurns, baselineAlerts });
}

const openDialogText = (page) => page.locator('[role="dialog"]:visible, mat-dialog-container:visible')
  .evaluateAll((elements) => elements.map((element) => element.innerText).join(' ').replace(/\s+/g, ' ').trim());

// Page reads (about one per second) that must show an unsent prompt before Run is clicked.
const RUN_CLICK_AFTER = 5;

// The check and the click are one page task, so a prompt cannot be sent twice.
async function clickRunIfUnsent(page, text) {
  return page.evaluate(({ promptSel, runSel, text }) => {
    const box = document.querySelector(promptSel);
    const run = document.querySelector(runSel);
    if (!box || box.value !== text || !run || run.disabled || run.getAttribute('aria-disabled') === 'true' ||
      /stop/i.test(run.innerText)) return false;
    run.click();
    return true;
  }, { promptSel: SEL.prompt, runSel: SEL.run, text });
}

function checkContextSize(state) {
  const message = [state.modelError, ...state.alerts].join(' ');
  if (!/input token count exceeds the maximum|too many input tokens\b/i.test(message)) return;
  const counts = /too many input tokens:\s*([\d,]+)\s+exceeds the limit of\s+([\d,]+)/i.exec(message);
  const detail = counts ? ' (' + counts[1] + ' токенов при пределе ' + counts[2] + ')' : '';
  throw new AiStudioError('unsupported', 'Запрос больше контекста модели' + detail + '. Уменьшите материалы или включите upload.', {
    code: 'WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW',
    ...(counts ? { tokens: Number(counts[1].replace(/,/g, '')), limit: Number(counts[2].replace(/,/g, '')) } : {}),
  });
}

async function switchState(page, label) {
  const sw = page.locator(`button[role=switch][aria-label="${label}"]`);
  if (!(await sw.count())) return null;
  return (await sw.first().getAttribute('aria-checked')) === 'true';
}

async function assertUsable(page, log) {
  const url = page.url();
  if (/\/sorry\//.test(url)) throw new AiStudioError('blocked', 'unknown dialog: captcha page on AI Studio');
  if (new URL(url).hostname === 'accounts.google.com') {
    throw new AiStudioError('login', `AI Studio session is not authenticated: redirected to ${url.slice(0, 100)}`);
  }
  try {
    await page.locator(SEL.prompt).waitFor({ timeout: 45_000 });
  } catch {
    const notices = page.locator('[role="dialog"], [role="alert"], mat-dialog-container, h1, iframe[title*="captcha" i], a[href*="accounts.google.com"]');
    const t = await notices.evaluateAll((elements) => elements
      .filter((element) => !element.closest('ms-chat-turn'))
      .map((element) => element.innerText || element.title || '').join(' ').slice(0, 400)).catch(() => '');
    if (/sign in|войти/i.test(t)) throw new AiStudioError('login', 'AI Studio session is not authenticated (sign in required)');
    if (/verify|captcha|unusual|terms|условия/i.test(t)) throw new AiStudioError('blocked', `unknown dialog on AI Studio page: ${t.replace(/\s+/g, ' ').slice(0, 160)}`);
    throw new AiStudioError('layout', `AI Studio prompt box not found; url=${page.url().slice(0, 100)}`);
  }
  const notices = page.locator('[role="dialog"]:visible, mat-dialog-container:visible, [role="alert"]:visible');
  const txt = await notices.evaluateAll((elements) => elements.filter((element) => !element.closest('ms-chat-turn'))
    .map((element) => element.innerText).join(' '));
  const consent = await page.locator('mat-dialog-container#copyright-acknowledgement-dialog').isVisible().catch(() => false);
  if (consent) {
    const e = new AiStudioError('blocked', `на аккаунте не подтверждено согласие AI Studio на загрузку медиа; владелец должен один раз нажать Acknowledge`);
    e.code = 'WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT';
    throw e;
  }
  const refusal = studioRefusal(txt);
  if (refusal) throw refusal;
  if (/unusual traffic|verify (it'?s|you'?re) (you|human)|подтвердите, что вы не робот/i.test(txt) ||
      await page.locator('[role="dialog"]:visible, mat-dialog-container:visible, iframe[title*="captcha" i]:visible').count()) {
    throw new AiStudioError('blocked', 'unknown dialog: captcha / unusual traffic page on AI Studio');
  }
  const acct = await page.locator(SEL.account).count();
  log('AI Studio prompt ready');
  return Boolean(acct);
}

async function ensureTemporary(page, want, log) {
  const isOn = () => page.evaluate(() => /won.?t be saved automatically/i.test(document.body.innerText));
  // the mode is sticky in the browser session, so read the current state before toggling
  if ((await isOn()) === want) return want;
  await page.locator(SEL.moreActions).click();
  const item = page.locator('button[role=menuitem]', { hasText: 'Temporary chat' }).first();
  await item.waitFor();
  await item.click();
  await uiSleep(1500);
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
  await uiSleep(800);
  const rows = page.locator('button[id^="model-carousel-row-models/"]:visible');
  const row = page.locator(`button[id="model-carousel-row-models/${modelId}"]:visible`).first();
  if (!(await row.count())) {
    const offered = await rows.count();
    await page.keyboard.press('Escape').catch(() => {});
    if (!offered) throw new AiStudioError('layout', 'AI Studio model list did not open or was empty');
    throw new AiStudioError('model', `${modelId} not in AI Studio model list`, { code: 'WEB_GEMINI_AISTUDIO_MODEL_MISSING' });
  }
  await row.click();
  await uiSleep(1200);
  const after = (await page.locator(SEL.modelCard).first().innerText()).replace(/\s+/g, ' ');
  if (!after.includes(modelId)) throw new AiStudioError('layout', `could not select ${modelId}; card: ${after.slice(0, 80)}`);
  return after;
}

async function ensureThinking(page, level, log) {
  if (!level) return null;
  const sel = page.locator(SEL.thinking).first();
  if (!(await sel.count())) return null;
  const want = String(level).toLowerCase();
  const selectedText = (await sel.innerText()).trim();
  const cur = selectedText.split(/\n+/)[0].trim();
  if (cur.toLowerCase() === want) return cur;
  await sel.click();
  const opt = page.locator('mat-option', { hasText: new RegExp(`^\\s*${want}\\s*$`, 'i') }).first();
  try {
    await opt.waitFor({ timeout: 30_000 });
  } catch {
    const all = await page.locator('mat-option:visible').allInnerTexts().catch(() => []);
    await page.keyboard.press('Escape').catch(() => {});
    if (!all.some((item) => item.trim())) throw new AiStudioError('layout', 'AI Studio Thinking list did not open or was empty');
    throw new AiStudioError('thinking', `${level} level not offered; options: ${all.join(', ')}`, { code: 'WEB_GEMINI_AISTUDIO_LEVEL_MISSING' });
  }
  await opt.click();
  await uiSleep(500);
  const afterText = (await sel.innerText()).trim();
  const after = afterText.split(/\n+/)[0].trim();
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
    await uiSleep(600);
  }
  const after = await switchState(page, label);
  log(`grounding: ${cur} -> ${after}`);
  if (after !== wanted) throw new AiStudioError('layout', `grounding switch stayed ${after}`);
  return after;
}

function turnById(page, id) {
  if (!id || !/^[\w-]+$/.test(id)) throw new AiStudioError('layout', 'AI Studio turn identity missing');
  return page.locator('ms-chat-turn[id="' + id + '"]');
}

async function copyLastAsMarkdown(page, id) {
  const turn = turnById(page, id);
  await turn.scrollIntoViewIfNeeded().catch(() => {});
  await turn.hover();
  await turn.locator('button[aria-label="Open options"]').click({ force: true });
  const item = page.locator('[role=menuitem]', { hasText: /Copy as markdown/i }).first();
  await item.waitFor({ timeout: 30_000 });
  await page.evaluate(() => {
    window.__aistudioCopiedText = '';
    if (window.__bbStudioCopyArmed) return;
    window.__bbStudioCopyArmed = true;
    window.addEventListener('copy', (event) => {
      event.preventDefault();
      const el = document.activeElement;
      if (el && typeof el.value === 'string') {
        const start = Number.isFinite(el.selectionStart) ? el.selectionStart : 0;
        const end = Number.isFinite(el.selectionEnd) ? el.selectionEnd : el.value.length;
        window.__aistudioCopiedText = el.value.slice(start, end);
      } else {
        window.__aistudioCopiedText = getSelection()?.toString() || '';
      }
    }, true);
  });
  await item.click();
  await uiSleep(700);
  return page.evaluate(() => window.__aistudioCopiedText || '');
}

function sameOrigin(page) {
  try { return new URL(page.url()).origin === new URL(baseUrl()).origin; } catch { return false; }
}

async function markPage(page, convId) {
  await page.evaluate((id) => {
    window.name = 'bb-aistudio:' + id;
    window.__aistudioConvId = id;
    window.__aistudioLastUsedAt = Date.now();
    sessionStorage.setItem('bb-aistudio-last-used', String(window.__aistudioLastUsedAt));
  }, convId).catch(() => {});
}

async function pageMarker(page) {
  return page.evaluate(() => ({
    name: window.name.startsWith('bb-aistudio:') ? window.name.slice('bb-aistudio:'.length) : '',
    lastUsedAt: Number(window.__aistudioLastUsedAt || sessionStorage.getItem('bb-aistudio-last-used') || 0),
  })).catch(() => ({ name: '', lastUsedAt: 0 }));
}

async function cleanupTabs(ctx, activeIds, idleMs) {
  const keep = new Set(Array.isArray(activeIds) ? activeIds.filter(Boolean) : activeIds ? [activeIds] : []);
  const now = Date.now();
  const candidates = [];
  for (const p of ctx.pages()) {
    if (!sameOrigin(p)) continue;
    const m = await pageMarker(p);
    if (m.name && !keep.has(m.name)) candidates.push({ p, ...m });
  }
  for (const x of candidates.filter((v) => v.lastUsedAt && now - v.lastUsedAt > idleMs)) {
    await x.p.close().catch(() => {});
  }
  const left = candidates.filter((v) => !v.lastUsedAt || now - v.lastUsedAt <= idleMs);
  if (left.length > 3) {
    left.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const x of left.slice(0, left.length - 3)) await x.p.close().catch(() => {});
  }
}

async function closeTabByConvId(ctx, convId, excludePage = null) {
  if (!convId) return;
  for (const p of ctx.pages()) {
    if (p === excludePage || !sameOrigin(p)) continue;
    const m = await pageMarker(p);
    if (m.name === convId) {
      await p.close().catch(() => {});
    }
  }
}

async function probeCopyChars(page, turnId, timeoutMs = 5_000) {
  if (!page || !turnId || !/^[\w-]+$/.test(turnId)) return null;
  const deadline = Date.now() + timeoutMs;
  const rem = () => Math.max(1, deadline - Date.now());
  let timer;
  try {
    const result = await Promise.race([
      (async () => {
        const turn = turnById(page, turnId);
        const btn = turn.locator('button[aria-label="Open options"]');
        if (!(await btn.count())) return null;
        await turn.scrollIntoViewIfNeeded({ timeout: Math.min(1000, rem()) }).catch(() => {});
        await turn.hover({ timeout: Math.min(1000, rem()) }).catch(() => {});
        await btn.first().click({ force: true, timeout: rem() });
        const item = page.locator('[role=menuitem]', { hasText: /Copy as markdown/i }).first();
        await item.waitFor({ timeout: rem() });
        await page.evaluate(() => {
          window.__aistudioCopiedText = '';
          if (window.__bbStudioCopyArmed) return;
          window.__bbStudioCopyArmed = true;
          window.addEventListener('copy', (event) => {
            event.preventDefault();
            const el = document.activeElement;
            if (el && typeof el.value === 'string') {
              const start = Number.isFinite(el.selectionStart) ? el.selectionStart : 0;
              const end = Number.isFinite(el.selectionEnd) ? el.selectionEnd : el.value.length;
              window.__aistudioCopiedText = el.value.slice(start, end);
            } else {
              window.__aistudioCopiedText = getSelection()?.toString() || '';
            }
          }, true);
        });
        await item.click({ timeout: rem() });
        await uiSleep(Math.min(700, rem()));
        const copied = await page.evaluate(() => window.__aistudioCopiedText || '');
        return typeof copied === 'string' ? copied.length : null;
      })(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    await Promise.race([
      page.keyboard.press('Escape').catch(() => {}),
      sleep(500),
    ]);
  }
}

async function closeAttemptPage(cdpUrl, targetId) {
  const response = await fetch(cdpUrl + '/json/close/' + encodeURIComponent(targetId), {
    signal: AbortSignal.timeout(1500),
  });
  // A concurrent driver cleanup can close the same target first.
  if (!response.ok && response.status !== 404) throw new Error('CDP could not close the AI Studio tab');
  await response.body?.cancel();
}

async function collectStallEvidence(page, screenshotDir, stateDir, error, meta, maskText, timing) {
  if (!screenshotDir || !page || (error.code === 'ARGON_CANCELLED' &&
      (error.cancelReason !== 'deadline' || !timing.submittedAt))) return null;
  const isEmptyAnswer = error.failureType === 'empty' || error.code === 'WEB_GEMINI_AISTUDIO_EMPTY_ANSWER';
  const branch = error.cancelReason === 'deadline' ? 'deadline'
    : isEmptyAnswer ? 'empty-answer'
    : ({ timeout: 'cap', blocked: 'dialog' }[error.failureType] ?? error.failureType);
  const dir = path.join(screenshotDir, 'evidence');
  const at = new Date();
  const chat = !path.basename(screenshotDir).startsWith('turn-');
  const stem = chat
    ? crypto.createHash('sha256').update(timing.sessionId || 'aistudio').digest('hex').slice(0, 16) +
      '-' + at.toISOString().replaceAll(':', '-') + '-' + branch
    : isEmptyAnswer
      ? `a${timing.attempt}-s${timing.sendNo ?? 1}-empty-${timing.emptyIndex ?? 1}`
      : `a${timing.attempt}-${branch}`;
  const relativeTo = stateDir || screenshotDir;
  const { attempt, thinking, stallLimit, submittedAt, lastProgress } = timing;
  const record = {
    schema: 'web-gemini-stall-evidence/1', site: 'aistudio', code: error.code,
    branch, at: at.toISOString(), attempt, account: meta.account, thinking,
    trigger: null,
    stallMs: stallLimit,
    firstTextMs: null,
    elapsedMs: submittedAt ? +at - submittedAt : null,
    sinceProgressMs: lastProgress ? +at - lastProgress : null,
    sinceContentProgressMs: null,
    signFlips: null,
    highWindowMs: null, lastThoughtAt: null, snapshot: null, errors: [],
    page: {
      targetFound: null, hasStopButton: null, isGenerating: null, isBusyOrThinking: null,
      hasFinishedContent: null, hasActiveThinkingOrTool: null, statusText: null, targetTextLength: null,
      targetOutline: null,
      ...(isEmptyAnswer ? { turnChars: null, copyChars: null } : {}),
      lastDomChangeAt: lastProgress ? new Date(lastProgress).toISOString() : null,
      domIdleMs: lastProgress ? +at - lastProgress : null, visibleTextTail: null, dialogs: null,
    },
  };
  const mask = (value) => (typeof maskText === 'function' ? String(maskText(value)) : String(value ?? ''));
  let timer;
  let capturedTurnId = error.emptyTurnId || null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const limit = 5 * 1024 * 1024;
    const shotTimeout = isEmptyAnswer ? 10_000 : 2_500;
    const jpegTimeout = isEmptyAnswer ? 2_000 : 500;
    try {
      let pixels = await page.screenshot({ type: 'png', fullPage: false, timeout: shotTimeout });
      let ext = 'png';
      if (pixels.length > limit) {
        ext = 'jpeg';
        pixels = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: false, timeout: jpegTimeout });
      }
      if (pixels.length > limit) throw new Error('snapshot too large');
      const shot = path.join(dir, stem + '.' + ext);
      fs.writeFileSync(shot, pixels, { mode: 0o600 });
      record.snapshot = path.relative(relativeTo, shot);
    } catch (e) {
      if (e?.message === 'snapshot too large') {
        record.errors.push('snapshot too large');
      } else {
        const raw = String(e?.message || e || 'snapshot failed').replace(/\s+/g, ' ').trim();
        let maskedErr;
        try { maskedErr = mask(raw); } catch { maskedErr = 'snapshot failed'; }
        record.errors.push((maskedErr || 'snapshot failed').slice(0, 120));
      }
    }
    try {
      const current = await Promise.race([
        page.evaluate(({ isEmptyAnswer, turnId }) => {
          const stop = /stop/i.test(document.querySelector('button.ctrl-enter-submits')?.innerText || '');
          const busy = Boolean(document.querySelector('ms-chat-loading-indicator'));
          const dialogs = Array.from(document.querySelectorAll('mat-dialog-container,[role="dialog"],[role="alertdialog"],.cdk-overlay-pane'))
            .filter((el) => el.getClientRects().length && el.innerText.trim())
            .slice(0, 5).map((el) => ({ role: el.getAttribute('role') || el.tagName.toLowerCase(), ariaLabel: el.getAttribute('aria-label'), text: el.innerText }));
          if (!isEmptyAnswer) {
            return { stop, busy, text: document.body.innerText, dialogs };
          }
          const turns = [...document.querySelectorAll('ms-chat-turn')];
          const modelTurns = turns.filter((t) => t.querySelector('.chat-turn-container.model'));
          let last = turnId ? turns.find((t) => t.id === turnId) : null;
          if (!last) last = modelTurns[modelTurns.length - 1] || null;
          if (!last) {
            return { stop, busy, text: null, dialogs, hasModelTurn: false, turnId: null, turnChars: null, targetOutline: null };
          }
          const total = (last.innerText || '').trim().length;
          const answer = [...last.querySelectorAll('ms-text-chunk')]
            .filter((x) => !x.closest('ms-thought-chunk'))
            .reduce((n, x) => n + (x.innerText || '').trim().length, 0);
          let thoughtNodes = [...last.querySelectorAll('.thought-activity-host .thought-detail-text')];
          if (!thoughtNodes.length) thoughtNodes = [...last.querySelectorAll('ms-thought-chunk')];
          const thought = thoughtNodes.map((x) => x.innerText || '').join('\n').trim().length;

          const MAX_ELEMENTS = 40;
          const MAX_CHARS = 3000;
          const lines = [];
          let count = 0;
          let truncated = false;
          const walk = (el, depth) => {
            if (!el || el.nodeType !== 1) return;
            if (count >= MAX_ELEMENTS) { truncated = true; return; }
            count += 1;
            const tag = String(el.tagName || '').toLowerCase();
            const rawCls = el.getAttribute ? (el.getAttribute('class') || '') : '';
            const classes = String(rawCls).trim().split(/\s+/).filter(Boolean);
            lines.push(`${depth}:${tag}${classes.length ? '.' + classes.join('.') : ''}`);
            const kids = el.children || [];
            for (let i = 0; i < kids.length; i++) walk(kids[i], depth + 1);
          };
          walk(last, 0);
          const kept = [];
          let totalLen = 0;
          let charTruncated = false;
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const sep = kept.length > 0 ? 1 : 0;
            const isLast = i === lines.length - 1 && !truncated;
            const reserve = isLast ? 0 : (kept.length > 0 || line.length > 0 ? 2 : 1);
            if (totalLen + sep + line.length + reserve > MAX_CHARS) {
              charTruncated = true;
              break;
            }
            kept.push(line);
            totalLen += sep + line.length;
          }
          if (truncated || charTruncated) kept.push('…');
          return {
            stop,
            busy,
            text: last.innerText || '',
            dialogs,
            hasModelTurn: true,
            turnId: last.id || null,
            turnChars: { total, answer, thought },
            targetOutline: kept.join('\n'),
          };
        }, { isEmptyAnswer, turnId: capturedTurnId }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('page read timed out')), 1500); }),
      ]);
      record.page.hasStopButton = current.stop;
      record.page.isGenerating = current.stop || current.busy;
      record.page.isBusyOrThinking = current.busy;
      if (isEmptyAnswer) {
        record.page.targetFound = Boolean(current.hasModelTurn);
        record.page.targetTextLength = current.turnChars ? current.turnChars.answer : null;
        record.page.turnChars = current.turnChars;
        record.page.targetOutline = current.targetOutline;
        if (!capturedTurnId && current.turnId) capturedTurnId = current.turnId;
      }
      try {
        record.message = mask(error.message).slice(0, 500);
        record.page.visibleTextTail = current.text != null
          ? mask(current.text.replace(/\s+/g, ' ').trim()).slice(-500)
          : null;
        record.page.dialogs = current.dialogs.map((dialog) => ({
          role: dialog.role, ariaLabel: dialog.ariaLabel === null ? null : mask(dialog.ariaLabel),
          text: mask(dialog.text).slice(0, 120),
        }));
      } catch { record.errors.push('mask unavailable'); }
    } catch { record.errors.push('page state unavailable'); }
    finally { clearTimeout(timer); }
    if (isEmptyAnswer) {
      record.page.copyChars = await probeCopyChars(page, capturedTurnId, 5_000);
    }
    const json = path.join(dir, stem + '.json');
    const temp = json + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(temp, json);
    return { path: path.relative(relativeTo, json), record };
  } catch { return null; }
}

function prepareMessage(prompt, files, mode, limit) {
  let text = String(prompt);
  const inlineFiles = [];
  if (mode === 'inline') {
    for (const raw of files) {
      const filePath = typeof raw === 'string' ? raw : raw.path;
      if (!filePath) continue;
      const name = path.basename(filePath);
      let body;
      try { body = fs.readFileSync(filePath, 'utf8'); }
      catch { throw new AiStudioError('failed', `cannot read attached text file: ${name}`); }
      if (body.includes('\u0000') || body.includes('\ufffd')) {
        throw new AiStudioError('unsupported', `AI Studio inline mode accepts UTF-8 text only: ${name}`);
      }
      const id = crypto.randomBytes(12).toString('hex');
      text += `\n\n<<<BB_FILE id=${id} name=${JSON.stringify(name)}>>>\n${body}\n<<<BB_END_FILE id=${id}>>>`;
      inlineFiles.push({ name, mode: 'inline', bytes: Buffer.byteLength(body) });
    }
  }
  // A textarea stores CRLF and CR as LF; the length check after insertion compares with this text.
  text = text.replace(/\r\n?/g, '\n');
  if (text.length > limit) {
    throw new AiStudioError('unsupported', `слишком большой текст для AI Studio (${text.length} знаков); включите upload для файлов или уменьшите материалы`, {
      code: 'WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE', chars: text.length, limit,
    });
  }
  return { text, inlineFiles };
}

function studioRefusal(text, { dialog = false } = {}) {
  const rules = [
    // "Unlock Gemini Carbon": the account's plan does not include the model. Google words the window
    // differently per account: "needs a Google AI Ultra plan", "needs a Google AI plan",
    // "is available on a paid Google AI plan". Its title is the same in all of them; the title alone
    // counts only in an open window, never in page text that may quote a conversation.
    [/(?:needs|is available on) a (?:paid )?Google AI (?:[\w ]+ )?plan/i, 'MODEL_MISSING'],
    ...(dialog ? [[/\bUnlock Gemini\b/i, 'MODEL_MISSING']] : []),
    [/unusual account activity|verify your account|suspended/i, 'ACCOUNT_BLOCKED'],
    [/permission denied/i, 'PERMISSION'],
    [/quota exceeded/i, 'SITE_LIMIT'],
    [/blocked by safety|safety block|blocked due to safety/i, 'SAFETY_BLOCKED'],
  ];
  for (const [pattern, code] of rules) {
    if (pattern.test(text)) return new AiStudioError('blocked', text, { code: 'WEB_GEMINI_AISTUDIO_' + code });
  }
  return null;
}

function wordsSimilar(a, b) {
  const wa = new Set(String(a || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  const wb = new Set(String(b || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  if (!wa.size || !wb.size) return !a && !b;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.max(wa.size, wb.size) >= 0.35;
}

async function uploadFilesViaUi(page, files, accountId, log, meta, beforeAlerts = [], check, draft) {
  const paths = files.map((raw) => typeof raw === 'string' ? raw : raw.path).filter(Boolean);
  if (!paths.length) return;
  const names = paths.map((p) => path.basename(p));
  meta.driveWarning = `AI Studio: файлы ${names.join(', ')} загружаются в Google Drive аккаунта ${accountId || 'AI Studio'}. Они могут использоваться для улучшения продуктов Google.`;
  log(meta.driveWarning);
  const consentError = () => {
    const e = new AiStudioError('blocked', `на аккаунте ${accountId || 'AI Studio'} не подтверждено согласие AI Studio на загрузку медиа; владелец должен один раз нажать Acknowledge`);
    e.code = 'WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT';
    return e;
  };
  const deliveryError = (message) => new AiStudioError('failed', message);
  const dialog = page.locator('#copyright-acknowledgement-dialog');
  const chips = page.locator('.composer-attachments-shelf ms-prompt-media');
  if (await chips.count()) throw deliveryError('AI Studio composer already contains attachments');
  check();
  if (await dialog.isVisible()) throw consentError();
  const plus = page.locator('button[data-test-id="add-media-button"]').first();
  await plus.focus();
  check();
  await page.keyboard.press('Enter');
  const item = page.locator('.upload-file-menu-item, [role="menuitem"]', { hasText: /Upload files/i }).first();
  const chooserWait = page.waitForEvent('filechooser', { timeout: 30_000 });
  const click = item.click({ timeout: 30_000 });
  let chooser;
  try {
    [chooser] = await interruptible(Promise.race([
      Promise.all([chooserWait, click]),
      dialog.waitFor({ timeout: 30_000 }).then(() => { throw consentError(); }),
    ]), check);
  } catch (error) {
    await click.catch(() => {});
    check();
    if (await dialog.isVisible()) throw consentError();
    throw error;
  }
  check();
  draft.pending = true;
  const transfer = chooser.setFiles(paths, { timeout: 60_000 });
  try { await interruptible(transfer, check); }
  finally { await transfer.catch(() => {}); } // Drain in-flight CDP work before cleaning the composer.
  check();
  const expected = [...names].sort();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    check();
    if (await dialog.isVisible()) throw consentError();
    const errors = (await page.locator('mat-snack-bar-container, .v4-toast-error').allInnerTexts())
      .map((x) => x.trim()).filter((x) => x && !beforeAlerts.includes(x));
    if (errors.length) throw deliveryError('AI Studio upload failed: ' + errors.join(' | ').slice(0, 300));
    const states = await chips.evaluateAll((elements) => elements.map((chip) => ({
      name: chip.querySelector('.name')?.textContent.trim(),
      ready: /[\d,.]+\s*tokens?/i.test(chip.querySelector('[data-test-id="token-count"]')?.textContent || ''),
      failed: /token count failed|unsupported file/i.test(chip.innerText),
    })));
    if (states.some((chip) => chip.failed)) throw deliveryError('AI Studio could not process an attachment');
    const received = states.map((chip) => chip.name).sort();
    if (expected.length === received.length && expected.every((name, i) => name === received[i]) && states.every((chip) => chip.ready)) {
      meta.uploaded = names.map((name) => ({ name, mode: 'upload' }));
      return;
    }
    await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
  }
  throw deliveryError(`AI Studio upload did not finish: ${paths.map((p) => path.basename(p)).join(', ')}`);
}

/**
 * Same call shape as gemini-driver.sendPrompt (the fields acp-server passes), AI Studio behind it.
 * Returns a String object with .text / .rawText / .convId / .meta like the Gemini driver does.
 */
async function sendAttempt({
  prompt,
  model = 'neon',
  thinking = 'high',
  convId = null,
  isNewChat = true,
  signal = null,
  onChunk = null,
  onThoughtChunk = null,
  profile = null,
  restart = false,
  files = null,
  file = null,
  fileMode = null,
  requireFullDelivery = false,
  onSubmitted = null,
  cdpPort = null,
  shouldCancel = null,
  stateDir = null,
  screenshotDir = null,
  accountId = null,
  stallMs = null,
  grounding = false,
  temporary = null,
  maxMs = null,
  pollMs = 3000,
  emptyAnswerMs = 90_000,
  onEvent = null,
  retryTurn = null,
  maskText = null,
  onAttemptPage = null,
  sessionId = null,
  allowExplicitModelId = false,
  attempt = 1,
  sendNo = null,
  emptyIndex = 1,
  emptyRecoveryDeadline = null,
  closeOldConvId = null,
} = {}) {
  const requestedFiles = [...(Array.isArray(files) ? files : []), ...(file ? [file] : [])].filter(Boolean);
  const selectedFileMode = String(fileMode || process.env.WEB_GEMINI_AISTUDIO_FILES || 'inline').toLowerCase();
  if (!['inline', 'upload'].includes(selectedFileMode)) throw new AiStudioError('unsupported', `unknown AI Studio file mode: ${selectedFileMode}`);
  const maxInlineChars = Number(process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS) > 0
    ? Number(process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS) : 1_200_000;
  const modelId = resolveModelId(model, { allowExplicitModelId });
  const { text, inlineFiles } = prepareMessage(prompt, requestedFiles, selectedFileMode, maxInlineChars);
  if (requireFullDelivery && selectedFileMode === 'upload') {
    throw new AiStudioError('unsupported', 'AI Studio task turns do not upload files');
  }
  baseUrl();
  const useTemporary = temporary == null ? envFlag('WEB_GEMINI_AISTUDIO_TEMPORARY', true) : Boolean(temporary);
  const stallLimit = Number(stallMs) > 0 ? Number(stallMs) : Number(process.env.WEB_GEMINI_AISTUDIO_STALL_MS) || 30 * 60_000;
  const maxLimit = Number(maxMs) > 0 ? Number(maxMs) : Number(process.env.WEB_GEMINI_AISTUDIO_MAX_MS) || 60 * 60_000;
  const t0 = Date.now();
  const log = (msg) => {
    try { if (typeof onEvent === 'function') onEvent({ t: Date.now() - t0, msg }); } catch {}
  };
  const port = cdpPort != null ? String(cdpPort) : undefined;

  // The shared launcher checks profile and mode under the caller’s account lease.
  let submittedAt = null;
  let submitClockAt = null;
  const check = () => {
    checkCancelled(signal, shouldCancel);
    if (emptyRecoveryDeadline && Date.now() >= emptyRecoveryDeadline) {
      throw new AiStudioError('empty', 'empty answer recovery timed out', {
        emptyRecoveryTimeout: true,
        generationMs: submittedAt ? Math.max(0, Date.now() - (submitClockAt ?? submittedAt)) : 0,
      });
    }
  };
  check();
  try { await hooks.ensureChrome({ headless: 'xvfb', port, profile, stateDir, restart }); }
  catch (error) { throw new AiStudioError('layout', 'AI Studio requires windowed Chrome (Xvfb): ' + error.message); }
  check();

  const pw = gemini.getPlaywright();
  const cdpUrl = `http://127.0.0.1:${port || process.env.GEMINI_CDP_PORT || '9222'}`;
  const browser = await pw.chromium.connectOverCDP(cdpUrl);
  const draft = { pending: false };
  let page = null;
  let preservePage = Boolean(convId && !isNewChat);
  const meta = { site: 'aistudio', model: modelId, thinking, grounding: Boolean(grounding), temporary: useTemporary, promptChars: prompt.length, account: accountId, resumed: Boolean(convId && !isNewChat), fileMode: selectedFileMode };
  if (inlineFiles.length) meta.files = inlineFiles;
  let lastProgress = null;
  try {
    check();
    const ctx = browser.contexts()[0];
    const idleMs = Number(process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS) > 0 ? Number(process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS) : 2 * 60 * 60_000;
    await cleanupTabs(ctx, [convId, closeOldConvId], idleMs);
    if (convId && !isNewChat) {
      for (const candidate of ctx.pages()) {
        if (!sameOrigin(candidate)) continue;
        const marker = await pageMarker(candidate);
        if (marker.name === convId) { page = candidate; break; }
      }
      if (!page) {
        const lost = new AiStudioError('failed', 'Разговор в AI Studio потерян (вкладка закрыта или Chrome перезапущен); следующее сообщение начнёт новый чат без прежнего контекста');
        lost.code = 'WEB_GEMINI_CONVERSATION_LOST';
        lost.convId = convId;
        throw lost;
      }
    } else {
      page = await ctx.newPage(); // own tab: other tabs of the account's Chrome are never touched
    }
    if (onAttemptPage) {
      // The HTTP CDP target endpoint can close this tab even if Playwright's attempt is stuck.
      const cdp = await ctx.newCDPSession(page);
      try {
        const { targetInfo: { targetId } } = await cdp.send('Target.getTargetInfo');
        onAttemptPage(() => closeAttemptPage(cdpUrl, targetId));
      } finally { await cdp.detach().catch(() => {}); }
    }
    check();
    await page.bringToFront().catch(() => {});
    page.setDefaultTimeout(hooks.pageActionMs);
    const activeConvId = convId || `aist-${accountId || port || 'default'}-${crypto.randomUUID()}`;
    const url = `${baseUrl()}/prompts/new_chat?model=${encodeURIComponent(modelId)}`;
    log(`goto ${url}`);
    if (!convId || isNewChat) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (!sameOrigin(page)) {
      if (/\/sorry\//.test(page.url())) throw new AiStudioError('blocked', 'unknown dialog: captcha page on AI Studio');
      if (new URL(page.url()).hostname === 'accounts.google.com') throw new AiStudioError('login', 'AI Studio requires sign in');
      throw new AiStudioError('failed', 'tab left AI Studio');
    }
    await markPage(page, activeConvId);

    // A previous attempt may have left a menu open in this tab.
    if (convId && !isNewChat) await page.keyboard.press('Escape').catch(() => {});
    meta.accountButtonPresent = await assertUsable(page, log);
    await uiSleep(2500);
    if (!convId || isNewChat) {
      meta.temporary = await ensureTemporary(page, useTemporary, log);
      if (meta.temporary !== useTemporary) throw new AiStudioError('layout', `temporary chat is ${meta.temporary}, wanted ${useTemporary}`);
    }
    meta.modelCard = (await ensureModel(page, modelId, log)).slice(0, 160);
    meta.thinkingShown = await ensureThinking(page, thinking, log);
    meta.groundingState = await ensureGrounding(page, Boolean(grounding), log);
    meta.switches = {};
    for (const l of SWITCHES) meta.switches[l] = await switchState(page, l);
    const uploadBase = await readState(page);

    if (convId && !isNewChat) {
      const current = await readState(page);
      if (current.turns < 1) {
        const lost = new AiStudioError('failed', 'Разговор в AI Studio потерян (вкладка закрыта или Chrome перезапущен); следующее сообщение начнёт новый чат без прежнего контекста');
        lost.code = 'WEB_GEMINI_CONVERSATION_LOST';
        throw lost;
      }
      meta.previousTurns = current.turns;
    }
    const tb = page.locator(SEL.prompt);
    const before = await readState(page);
    meta.beforeTurns = before.turns;
    meta.beforeModelTurns = before.modelTurns;
    const tSend = Date.now();
    submittedAt = tSend;
    submitClockAt = tSend;
    const reran = retryTurn && await rerunFailedTurn(page, retryTurn, check);
    if (reran) {
      before.modelTurns = retryTurn.baseline;
    } else {
      if (retryTurn) meta.duplicatedUserMessage = true;
      if (selectedFileMode === 'upload' && requestedFiles.length) {
        await uploadFilesViaUi(page, requestedFiles, accountId, log, meta, uploadBase.alerts, check, draft);
      }
      const insertStarted = Date.now();
      await tb.evaluate((el, value) => {
        el.focus();
        el.value = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, text);
      meta.insertMs = Date.now() - insertStarted;
      await uiSleep(250);
      const got = await tb.evaluate((el) => el.value.length);
      meta.insertedChars = got;
      log(`inserted ${got}/${text.length} chars`);
      if (got !== text.length) throw new AiStudioError('truncated', `prompt box holds ${got} of ${text.length} chars`);
      check();

      submitClockAt = Date.now();
      // A busy page may answer the key press late: the timeout does not say whether the prompt was sent.
      // The loop below reads that from the page itself.
      let pressError = null;
      try { await tb.press('Control+Enter', { timeout: hooks.pressTimeoutMs }); }
      catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        pressError = error;
        meta.pressTimedOut = true;
      }
      log(pressError ? 'run press timed out, checking the page' : 'run pressed (Ctrl+Enter)');
      for (let i = 0; ; i++) {
        check();
        const s = await readState(page, { afterModelTurns: before.modelTurns, baselineAlerts: before.alerts });
        checkContextSize(s);
        if (s.turns > before.turns) break;
        const dialog = await openDialogText(page);
        const refusal = studioRefusal(dialog, { dialog: true });
        if (refusal) throw refusal;
        if (before.turns === 0 && i >= (meta.runClicked ? 20 : 8) && s.turns === 0) throw new AiStudioError('failed', 'chat was reset: no turns on the page after submit');
        // By now a late key press has been handled. The whole prompt still in the box means it was lost.
        if (i >= RUN_CLICK_AFTER && !meta.runClicked && !dialog && !s.stopVisible && !s.busy && await clickRunIfUnsent(page, text)) {
          meta.runClicked = true;
          log('prompt was still in the box, Run clicked');
        }
        if (i > 40) throw new AiStudioError('failed', `prompt was not submitted; run=${s.runTxt} alerts=${s.alerts.join(' | ')}`);
        await sleep(hooks.submitPollMs);
      }
    }
    draft.pending = false;
    log('submitted');
    if (closeOldConvId) await closeTabByConvId(ctx, closeOldConvId, page);
    if (typeof onSubmitted === 'function') { try { onSubmitted(); } catch {} }

    let stableSignature = null;
    lastProgress = Date.now();
    let lastSig = '', lastLog = 0, doneStreak = 0, errStreak = 0, resetStreak = 0, st = null, sentThought = '';
    for (;;) {
      const waitStep = emptyRecoveryDeadline ? Math.min(pollMs, Math.max(1, emptyRecoveryDeadline - Date.now())) : pollMs;
      await sleep(waitStep);
      check();
      try { st = await readState(page, { afterModelTurns: before.modelTurns, baselineAlerts: before.alerts }); errStreak = 0; } catch (e) {
        if (++errStreak >= 8) throw new AiStudioError('failed', `AI Studio page unreadable: ${String(e.message).slice(0, 160)}`);
        continue;
      }
      checkContextSize(st);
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
      if (!sameOrigin(page)) {
        throw new AiStudioError('failed', `tab left AI Studio: ${st.url.slice(0, 100)}`);
      }
      if (st.alerts.length) meta.alerts = st.alerts;
      if (!working) {
        const siteError = st.modelError || st.alerts.join(' | ');
        if (st.modelError) meta.modelError = st.modelError;
        const refusal = studioRefusal(siteError);
        if (refusal) throw refusal;
        if (TRANSIENT_STUDIO_ERROR.test(siteError)) throw capacityError(siteError, st.turnId, before.modelTurns);
        if (st.modelError && /safety|blocked/i.test(siteError)) {
          throw new AiStudioError('blocked', siteError, { code: 'WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED' });
        }
        if (st.modelError || (st.answerLen === 0 && /fail|error|exceed|try again|unable|limit/i.test(siteError))) {
          throw new AiStudioError('failed', 'AI Studio page error: ' + siteError.slice(0, 300));
        }
      }
      if (st.turns === 0) { if (++resetStreak >= 3) throw new AiStudioError('failed', 'chat was reset: no turns on the page after submit'); } else resetStreak = 0;
      if (!working && st.modelTurns > before.modelTurns && st.answerLen > 0) {
        const signature = st.turnId + '/' + st.answerLen;
        doneStreak = stableSignature === signature ? doneStreak + 1 : 1;
        stableSignature = signature;
        if (doneStreak >= 3) break;
      } else doneStreak = 0;
      if (!working && st.modelTurns <= before.modelTurns && Date.now() - tSend > 60_000) throw new AiStudioError('failed', `no model turn 60s after submit; run="${st.runTxt}"`);
      if (!working && st.modelTurns > before.modelTurns && st.answerLen === 0 && Date.now() - lastProgress > emptyAnswerMs) {
        // The conversation is intact: keep the tab, sendPrompt asks for the text there.
        preservePage = true;
        throw new AiStudioError('empty', 'model turn finished with an empty answer', {
          emptyAnswerConvId: activeConvId,
          emptyTurnId: st.turnId,
        });
      }
      // while the Run button shows Stop the model is working: wait, do not cut on short silence
      if (working && Date.now() - lastProgress > stallLimit) throw new AiStudioError('stalled', `generation stalled: still working but nothing changed for ${Math.round((Date.now() - lastProgress) / 1000)}s`);
      if (Date.now() - tSend > maxLimit) throw new AiStudioError('timeout', `stream_timeout: exceeded ${Math.round(maxLimit / 1000)}s`);
    }
    const elapsedGenerationMs = Math.max(0, Date.now() - submitClockAt);
    meta.generationSeconds = Math.round((Date.now() - tSend) / 1000);
    meta.tokensShown = st.tokens;
    meta.temporaryAfter = st.temporary;
    let returnedConvId = activeConvId;
    if (!useTemporary) {
      const m = page.url().match(/\/prompts\/([^/?#]+)/);
      if (m?.[1] && m[1] !== 'new_chat') returnedConvId = m[1];
      await markPage(page, returnedConvId);
    }
    log(`generation finished after ${meta.generationSeconds}s, answer=${st.answerLen} chars`);

    let markdown = '';
    for (let n = 0; n < 3 && !markdown.trim(); n++) {
      check();
      try { markdown = await copyLastAsMarkdown(page, st.turnId); }
      catch (e) {
        log(`copy-as-markdown failed: ${String(e.message).slice(0, 120)}`);
        await page.keyboard.press('Escape').catch(() => {});
        if (n < 2) await uiSleep(700);
      }
    }
    const domText = st.answerText;
    meta.markdownFromClipboard = Boolean(markdown.trim());
    if (!meta.markdownFromClipboard && requireFullDelivery) {
      throw new AiStudioError('capture', 'AI Studio did not capture Markdown', { code: 'WEB_GEMINI_AISTUDIO_CAPTURE_FAILED' });
    }
    const finalAnswer = meta.markdownFromClipboard ? markdown : domText;
    meta.copyMismatch = Boolean(meta.markdownFromClipboard && domText && !wordsSimilar(markdown, domText));
    meta.markdownChars = markdown.length;
    meta.domTextChars = domText.length;
    check();
    if (typeof onChunk === 'function') { try { onChunk(finalAnswer); } catch {} }
    preservePage = true;
    await markPage(page, returnedConvId);
    await cleanupTabs(ctx, null, idleMs);
    const res = new String(finalAnswer);
    res.text = finalAnswer;
    res.rawText = finalAnswer;
    res.textSource = meta.markdownFromClipboard ? 'aistudio-copy-markdown' : 'aistudio-dom';
    res.thinking = null;
    res.meta = meta;
    res.convId = returnedConvId;
    res.downloaded = null;
    res.files = [];
    res.search = { status: 'unbound', queries: [], sources: [], unknownRows: [] };
    res.responseId = null;
    res.generationMs = elapsedGenerationMs;
    res.firstTextMs = null;
    res.maxQuietMs = null;
    return res;
  } catch (error) {
    let e = error;
    if (signal?.aborted || shouldCancel?.()) {
      try { check(); } catch (cancelled) { e = cancelled; }
    }
    if ((e.code === 'ARGON_CANCELLED' || e.emptyRecoveryTimeout) && submittedAt && page) {
      await page.evaluate(() => {
        const button = document.querySelector('button.ctrl-enter-submits');
        if (button && /stop/i.test(button.innerText)) button.click();
      }).catch(() => {});
    }
    if (e.name === 'TimeoutError' && !submittedAt && page && sameOrigin(page)) {
      e = new AiStudioError('layout', e.message, { pageTimeout: true });
    }
    if (e.name === 'AiStudioError') {
      if (!Number.isFinite(e.generationMs)) {
        e.generationMs = submittedAt ? Math.max(0, Date.now() - (submitClockAt ?? submittedAt)) : 0;
      }
      if (!e.emptyRecoveryTimeout) {
        e.stallEvidence = await collectStallEvidence(page, screenshotDir, stateDir, e, meta, maskText,
          { attempt, thinking, stallLimit, submittedAt, lastProgress, sessionId, sendNo, emptyIndex });
      }
      e.aistudioMeta = meta;
    }
    if (draft.pending && page && preservePage) {
      try {
        const shelf = page.locator('.composer-attachments-shelf ms-prompt-media');
        const until = Date.now() + 5000;
        let emptySince = null;
        while (Date.now() < until) {
          const count = await shelf.evaluateAll((chips) => {
            for (const chip of chips) chip.querySelector('button[aria-label="Remove media"]')?.click();
            return chips.length;
          });
          if (count) emptySince = null;
          else if (emptySince === null) emptySince = Date.now();
          else if (Date.now() - emptySince >= 750) break;
          await sleep(100);
        }
        if (await shelf.count()) preservePage = false;
      } catch { preservePage = false; }
    }
    throw e;
  } finally {
    if (page && preservePage) {
      const marker = await pageMarker(page);
      if (marker.name) await markPage(page, marker.name);
    }
    if (page && !preservePage) await page.close().catch(() => {});
    await browser.close().catch(() => {}); // only disconnects from the shared Chrome
    onAttemptPage?.(null);
  }
}

function checkCancelled(signal, shouldCancel) {
  const reason = signal?.aborted ? signal.reason || 'cancelled' : shouldCancel?.();
  if (reason) throw new AiStudioError('cancelled', 'AI Studio request stopped: ' + reason, { cancelReason: reason });
}

async function interruptible(operation, check) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setInterval(() => { try { check(); } catch (error) { reject(error); } }, 100);
    })]);
  } finally { clearInterval(timer); }
}

// Temporary AI Studio failures worth waiting for and retrying in the same chat: capacity refusals,
// rate limits, and the generic "An internal error has occurred." / "Network error, try again." pair
// seen mid-conversation on long tool-round reviews.
const TRANSIENT_STUDIO_ERROR = /isn.t available|rate limit|overloaded|service is unavailable|internal error has occurred|network error/i;


function capacityError(message, id, baseline) {
  const rateLimited = /rate limit/i.test(message);
  const overloaded = /isn.t available|overloaded|service is unavailable/i.test(message);
  return new AiStudioError('unavailable', 'AI Studio model error: ' + message, {
    retryTurn: { id, baseline },
    kind: rateLimited ? "throttled" : overloaded ? "capacity" : "internal",
    retryLabel: rateLimited ? 'предел запросов' : overloaded ? 'модель перегружена' : 'временный сбой',
  });
}

async function rerunFailedTurn(page, turn, check) {
  if (!turn.id) return false;
  const target = turnById(page, turn.id);
  if (!(await target.locator('.model-error').count())) return false;
  check();
  const clicked = await target.evaluate((element) => {
    const button = element.querySelector('button[aria-label="Rerun this turn"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }, undefined, { timeout: 2000 }).catch(() => false);
  if (!clicked) return false;
  const until = Date.now() + 5000;
  do {
    check();
    const st = await readState(page, { afterModelTurns: turn.baseline });
    if (st.stopVisible || st.busy || st.turnId !== turn.id || !st.modelError) return true;
    await sleep(100);
  } while (Date.now() < until);
  return false;
}

const EMPTY_ANSWER_PROMPT = 'Твой предыдущий ответ пришёл пустым: в нём были только размышления. ' +
  'Напиши ответ на предыдущее сообщение текстом, соблюдая все его требования к формату.';

async function sendPrompt(options = {}) {
  const configured = Number(process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES ?? 2);
  const firstAccountRetries = Number.isSafeInteger(configured) && configured >= 0 ? configured : 2;
  const retries = options.unavailableRetries ?? firstAccountRetries;
  const configuredBudget = Number(process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_BUDGET_MS ?? 360_000);
  let remainingBudget = options.unavailableBudgetMs ??
    (Number.isFinite(configuredBudget) && configuredBudget >= 0 ? configuredBudget : 360_000);
  const delays = (process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS || '60000,120000').split(',').map(Number);
  const envRecovery = Number(process.env.WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS);
  const recoveryMs = Number(options.emptyRecoveryMs) > 0
    ? Number(options.emptyRecoveryMs)
    : (Number.isFinite(envRecovery) && envRecovery > 0 ? envRecovery : 1_200_000);
  let recoveryDeadline = Number.isFinite(options.emptyRecoveryDeadline) ? options.emptyRecoveryDeadline : null;
  const emptyIndexBase = Number.isSafeInteger(options.emptyIndexBase) && options.emptyIndexBase >= 0 ? options.emptyIndexBase : 0;
  let emptyCount = 0;
  let askEmptyN = null;
  let lastEmptyEvidence = null;
  const check = () => checkCancelled(options.signal, options.shouldCancel);
  let retryTurn = null;
  let duplicated = false;
  let slowRetried = false;
  let askedForText = null;
  let waitedMs = 0;
  const resolveAsk = (result, generationMs = 0) => {
    if (askedForText && askEmptyN !== null) {
      const n = askEmptyN;
      askEmptyN = null;
      options.onEmptyAnswer?.({ phase: 'resolved', n, action: 'ask', result, generationMs });
    }
  };
  for (let n = 0; ; n++) {
    check();
    try {
      const result = await sendAttempt({
        ...options,
        ...askedForText,
        retryTurn,
        emptyIndex: emptyIndexBase + emptyCount + 1,
        emptyRecoveryDeadline: recoveryDeadline,
      });
      resolveAsk('answered', result.generationMs ?? 0);
      if (askedForText) result.meta.askedForText = true;
      result.meta.retries = n;
      result.meta.waitedMs = waitedMs;
      if (duplicated) result.meta.duplicatedUserMessage = true;
      return result;
    } catch (error) {
      if (error.emptyAnswerConvId && !error.emptyRecoveryTimeout) {
        emptyCount += 1;
        const thisEmptyN = emptyIndexBase + emptyCount;
        lastEmptyEvidence = error.stallEvidence ?? lastEmptyEvidence;
        if (!recoveryDeadline) recoveryDeadline = Date.now() + recoveryMs;
        error.emptyIndex = thisEmptyN;
        error.emptyRecoveryDeadline = recoveryDeadline;
        error.emptyEvidence = lastEmptyEvidence;
        if (options.askForText !== false && !askedForText) {
          // The model thought and wrote nothing. Everything it has read is in this chat, so ask there once.
          askEmptyN = thisEmptyN;
          options.onEmptyAnswer?.({
            phase: 'detected',
            n: thisEmptyN,
            action: 'ask',
            generationMs: error.generationMs ?? 0,
            evidence: error.stallEvidence ?? null,
          });
          askedForText = {
            prompt: EMPTY_ANSWER_PROMPT,
            files: null,
            file: null,
            convId: error.emptyAnswerConvId,
            isNewChat: false,
            closeOldConvId: null,
          };
          retryTurn = null;
          n--;
          options.onEvent?.({ kind: 'empty-answer', msg: 'AI Studio: пришёл пустой ответ, прошу прислать текст' });
          continue;
        }
        resolveAsk('empty', error.generationMs ?? 0);
        error.askedForText = Boolean(askedForText);
        error.emptyAnswer = {
          asked: Boolean(askedForText),
          newChat: 'no',
          last: 'empty',
          generationMs: error.generationMs ?? 0,
          rounds: 0,
        };
        error.retries = n;
        error.waitedMs = waitedMs;
        throw error;
      }
      if (error.emptyRecoveryTimeout) {
        resolveAsk('timeout', error.generationMs ?? 0);
        error.askedForText = Boolean(askedForText);
        error.emptyEvidence = lastEmptyEvidence;
        error.emptyAnswer = {
          asked: Boolean(askedForText),
          newChat: 'no',
          last: 'timeout',
          generationMs: error.generationMs ?? 0,
          rounds: 0,
        };
        error.retries = n;
        error.waitedMs = waitedMs;
        throw error;
      }
      if (error.pageTimeout && !slowRetried) {
        // The page was not ready in time and nothing was sent: prepare it once more.
        slowRetried = true;
        n--;
        options.onEvent?.({ kind: 'slow-page', msg: 'page preparation timed out, trying again' });
        continue;
      }
      error.retries = n;
      error.waitedMs = waitedMs;
      if (!error.retryTurn || n >= retries) {
        if (error.code !== 'ARGON_CANCELLED') resolveAsk('error', error.generationMs ?? 0);
        throw error;
      }
      duplicated ||= Boolean(error.aistudioMeta?.duplicatedUserMessage);
      retryTurn = askedForText || (options.convId && options.isNewChat === false) ? error.retryTurn : null;
      const configuredDelay = delays[Math.min(n, delays.length - 1)];
      const delay = (Number.isFinite(configuredDelay) && configuredDelay >= 0 ? configuredDelay : 60_000) * (error.kind === 'throttled' ? 3 : 1);
      if (delay > remainingBudget) {
        if (error.code !== 'ARGON_CANCELLED') resolveAsk('error', error.generationMs ?? 0);
        throw error;
      }
      remainingBudget -= delay;
      waitedMs += delay;
      options.onRetry?.(delay);
      options.onEvent?.({ kind: 'capacity-retry', msg: 'AI Studio: ' + (error.retryLabel || 'модель перегружена') + ', повтор через ' +
        Math.ceil(delay / 1000) + ' с (попытка ' + (n + 1) + ' из ' + retries + ')' });
      const until = Date.now() + delay;
      while (Date.now() < until) {
        check();
        if (recoveryDeadline && Date.now() >= recoveryDeadline) {
          resolveAsk('timeout', 0);
          throw new AiStudioError('empty', 'empty answer recovery timed out', {
            emptyRecoveryTimeout: true,
            askedForText: Boolean(askedForText),
            emptyEvidence: lastEmptyEvidence,
            generationMs: 0,
            emptyAnswer: {
              asked: Boolean(askedForText),
              newChat: 'no',
              last: 'timeout',
              generationMs: 0,
              rounds: 0,
            },
            retries: n,
            waitedMs,
          });
        }
        await sleep(Math.min(200, until - Date.now()));
      }
    }
  }
}

module.exports = {
  ...gemini,
  sendPrompt,
  AiStudioError,
  resolveModelId,
  poolModelKey,
  MODEL_IDS,
  isAiStudio: true,
  baseUrl,
  _setHooks,
  _resetHooks,
};

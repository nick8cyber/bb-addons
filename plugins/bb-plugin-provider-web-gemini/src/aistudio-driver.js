'use strict';
// AI Studio driver for provider-web-gemini (selected by the ACP site setting or by the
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

// Модель хотела открыть ссылку встроенным URL Context (или ответила одними мыслями).
const URL_CONTEXT_CODE = 'WEB_GEMINI_AISTUDIO_URL_CONTEXT';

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
      // Подсказка «Enable URL Context» под чатом: модель хотела открыть ссылку встроенным инструментом.
      urlContext: (() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!/URL Context tool is required|Enable URL Context/i.test(node.textContent)) continue;
          const el = node.parentElement;
          if (el && !el.closest('ms-chat-turn, textarea') && el.getClientRects().length) return true;
        }
        return false;
      })(),
      url: location.href,
    };
  }, { afterModelTurns, baselineAlerts });
}

function checkContextSize(state) {
  const message = [state.modelError, ...state.alerts].join(' ');
  if (!/input token count exceeds the maximum|too many input tokens\b/i.test(message)) return;
  const counts = /too many input tokens:\s*([\d,]+)\s+exceeds the limit of\s+([\d,]+)/i.exec(message);
  const detail = counts ? ' (' + counts[1] + ' токенов при пределе ' + counts[2] + ')' : '';
  throw new AiStudioError('unsupported', 'Запрос больше контекста модели' + detail + '. Уменьшите материалы или включите upload.', {
    code: 'WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW', rotatable: false,
  });
}

async function switchState(page, label) {
  const sw = page.locator(`button[role=switch][aria-label="${label}"]`);
  if (!(await sw.count())) return null;
  return (await sw.first().getAttribute('aria-checked')) === 'true';
}

async function assertUsable(page, log) {
  const url = page.url();
  if (/\/sorry\//.test(url)) throw new AiStudioError('blocked', 'AI Studio captcha page');
  if (/accounts\.google\.com/.test(url)) {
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
    if (/verify|captcha|unusual|terms|условия/i.test(t)) throw new AiStudioError('blocked', 'unknown dialog on AI Studio page', { dialogText: t });
    if (/permission denied/i.test(t)) throw new AiStudioError('blocked', 'AI Studio Permission denied', { code: 'WEB_GEMINI_AISTUDIO_PERMISSION' });
    throw new AiStudioError('layout', `AI Studio prompt box not found; url=${page.url().slice(0, 100)}`);
  }
  const notices = page.locator('[role="dialog"], mat-dialog-container, [role="alert"]');
  const txt = await notices.evaluateAll((elements) => elements.filter((element) => !element.closest('ms-chat-turn'))
    .map((element) => element.innerText).join(' '));
  const consent = await page.locator('mat-dialog-container#copyright-acknowledgement-dialog').isVisible().catch(() => false);
  if (consent) {
    const e = new AiStudioError('blocked', `на аккаунте не подтверждено согласие AI Studio на загрузку медиа; владелец должен один раз нажать Acknowledge`);
    e.code = 'WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT';
    e.rotatable = false;
    throw e;
  }
  if (/unusual traffic|verify (it'?s|you'?re) (you|human)|подтвердите, что вы не робот/i.test(txt)) {
    throw new AiStudioError('blocked', 'unknown dialog: captcha / unusual traffic page on AI Studio', {
      code: 'WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED', dialogText: txt,
    });
  }
  if (/terms of service|accept the terms|условия использования/i.test(txt)) {
    throw new AiStudioError('blocked', 'unknown dialog: AI Studio terms of service', { dialogText: txt });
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
  const exact = page.locator(`button[id="model-carousel-row-models/${modelId}"]`).first();
  const row = (await exact.count()) ? exact : page.locator('.cdk-overlay-pane button', { hasText: modelId }).first();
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
  const selectedText = (await sel.innerText()).trim();
  const cur = selectedText.split(/\n+/)[0].trim();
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
    await sleep(600);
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
  await item.waitFor({ timeout: 8000 });
  await page.evaluate(() => { window.__aistudioCopiedText = ''; });
  await item.click();
  await sleep(700);
  return page.evaluate(() => window.__aistudioCopiedText || '');
}

function sameOrigin(page) {
  try { return new URL(page.url()).origin === new URL(baseUrl()).origin; } catch { return false; }
}

// page.evaluate без тайм-аута висит на вкладке с зависшим рендерером или открытым alert.
function evaluateWithin(page, fn, arg, ms, fallback) {
  let timer;
  return Promise.race([
    page.evaluate(fn, arg).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Сколько драйвер ждёт остановки генерации после Stop. Сервер ждёт выхода драйвера дольше
// (WEB_GEMINI_AISTUDIO_STOP_WAIT_MS, 120 с), поэтому ожидание драйвера не превышает половины серверного.
const stopWaitMs = () => {
  const num = (name, fallback) => Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback;
  return Math.min(num('WEB_GEMINI_AISTUDIO_STOP_SETTLE_MS', 20_000), num('WEB_GEMINI_AISTUDIO_STOP_WAIT_MS', 120_000) / 2);
};

// Останавливает генерацию так же, как человек: кнопкой Stop. Затем ждёт, пока кнопка снова станет Run
// и индикатор загрузки исчезнет. true — генерация остановлена, false — остановить не удалось.
async function stopAndSettle(page, ms = stopWaitMs()) {
  const until = Date.now() + ms;
  let lastPress = 0;
  while (Date.now() < until) {
    const state = await evaluateWithin(page, () => {
      const button = document.querySelector('button.ctrl-enter-submits');
      return { stop: /stop/i.test(button?.innerText || ''), busy: Boolean(document.querySelector('ms-chat-loading-indicator')) };
    }, undefined, 2000, null);
    if (state && !state.stop && !state.busy) return true;
    if (state?.stop && Date.now() - lastPress >= 2000) {
      lastPress = Date.now();
      const clicked = await evaluateWithin(page, () => {
        const button = document.querySelector('button.ctrl-enter-submits');
        if (!button || !/stop/i.test(button.innerText)) return false;
        button.focus();
        button.click();
        return true;
      }, undefined, 2000, false);
      if (!clicked) {
        // cookie-плашка может перекрывать кнопку: резерв через фокус и Enter
        await page.locator(SEL.run).focus({ timeout: 1000 }).catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
      }
    }
    await sleep(Math.min(250, Math.max(0, until - Date.now())));
  }
  return false;
}

async function markPage(page, convId) {
  await page.evaluate((id) => {
    window.name = 'bb-aistudio:' + id;
    window.__aistudioConvId = id;
    window.__aistudioLastUsedAt = Date.now();
  }, convId).catch(() => {});
}

async function pageMarker(page) {
  return evaluateWithin(page, () => ({
    name: window.name.startsWith('bb-aistudio:') ? window.name.slice('bb-aistudio:'.length) : '',
    lastUsedAt: Number(window.__aistudioLastUsedAt || 0),
  }), undefined, 2000, { name: '', lastUsedAt: 0 });
}

async function cleanupTabs(ctx, activeId, idleMs) {
  const now = Date.now();
  const candidates = [];
  for (const p of ctx.pages()) {
    if (!sameOrigin(p)) continue;
    const m = await pageMarker(p);
    if (m.name && m.name !== activeId) candidates.push({ p, ...m });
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

// Счётчик токенов в шапке AI Studio («72,500 tokens»). На длинной переписке он упирается в
// 150,000 (RECON §8): значение пишется как есть, с признаком насыщения.
const TOKEN_COUNTER_SATURATION = 150_000;
function parseTokenCount(raw) {
  const value = Number(String(raw ?? '').replace(/[,.\s]/g, ''));
  return raw != null && Number.isSafeInteger(value) ? value : null;
}
function tokenMeta(meta) {
  const values = [meta.tokensBefore, meta.tokensAfter].filter((value) => value != null);
  return { before: meta.tokensBefore ?? null, after: meta.tokensAfter ?? null,
    saturated: values.some((value) => value >= TOKEN_COUNTER_SATURATION) };
}

async function collectStallEvidence(page, screenshotDir, stateDir, branch, meta, maskText) {
  if (!screenshotDir || !page) return null;
  const dir = path.join(screenshotDir, 'evidence');
  const stem = `aistudio-${Date.now()}-${crypto.randomUUID()}`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const relativeTo = stateDir || screenshotDir;
    const record = { site: 'aistudio', branch, at: Date.now(), generationSeconds: meta.generationSeconds, tokens: tokenMeta(meta) };
    if (typeof maskText === 'function' && meta.modelError) record.message = String(maskText(meta.modelError)).slice(0, 200);
    const shot = path.join(dir, stem + '.png');
    const pixels = await page.screenshot({ timeout: 3000 }).catch(() => null);
    if (pixels) {
      fs.writeFileSync(shot, pixels, { mode: 0o600 });
      record.snapshot = path.relative(relativeTo, shot);
    }
    const json = path.join(dir, stem + '.json');
    fs.writeFileSync(json, JSON.stringify(record), { mode: 0o600 });
    return { path: path.relative(relativeTo, json), record };
  } catch { return null; }
}

function wordsSimilar(a, b) {
  const wa = new Set(String(a || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  const wb = new Set(String(b || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  if (!wa.size || !wb.size) return !a && !b;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.max(wa.size, wb.size) >= 0.35;
}

async function uploadFilesViaUi(page, files, accountId, log, meta, required = false, beforeAlerts = [], check, draft) {
  const paths = files.map((raw) => typeof raw === 'string' ? raw : raw.path).filter(Boolean);
  if (!paths.length) return;
  const names = paths.map((p) => path.basename(p));
  meta.driveWarning = `AI Studio: файлы ${names.join(', ')} загружаются в Google Drive аккаунта ${accountId || 'AI Studio'}. Они могут использоваться для улучшения продуктов Google.`;
  log(meta.driveWarning);
  const consentError = () => {
    const e = new AiStudioError('blocked', `на аккаунте ${accountId || 'AI Studio'} не подтверждено согласие AI Studio на загрузку медиа; владелец должен один раз нажать Acknowledge`);
    e.code = 'WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT';
    e.rotatable = false;
    return e;
  };
  const deliveryError = (message) => {
    const e = new AiStudioError('failed', message);
    if (required) e.code = 'WEB_GEMINI_DELIVERY_FAILED';
    return e;
  };
  const dialog = page.locator('#copyright-acknowledgement-dialog');
  const chips = page.locator('.composer-attachments-shelf ms-prompt-media');
  if (await chips.count()) throw deliveryError('AI Studio composer already contains attachments');
  check();
  if (await dialog.isVisible()) throw consentError();
  const plus = page.locator('button[data-test-id="add-media-button"]').first();
  await plus.focus({ timeout: 3000 });
  check();
  await page.keyboard.press('Enter');
  const item = page.locator('.upload-file-menu-item, [role="menuitem"]', { hasText: /Upload files/i }).first();
  const chooserWait = page.waitForEvent('filechooser', { timeout: 10_000 });
  const click = item.click({ timeout: 3000 });
  let chooser;
  try {
    [chooser] = await interruptible(Promise.all([chooserWait, click]), check);
  } catch (error) {
    await click.catch(() => {});
    check();
    if (await dialog.isVisible()) throw consentError();
    throw error;
  }
  check();
  draft.pending = true;
  const transfer = chooser.setFiles(paths, { timeout: 10_000 });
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
  onEvent = null,
  retryTurn = null,
  maskText = null,
} = {}) {
  const requestedFiles = [...(Array.isArray(files) ? files : []), ...(file ? [file] : [])].filter(Boolean);
  const selectedFileMode = String(fileMode || process.env.WEB_GEMINI_AISTUDIO_FILES || 'inline').toLowerCase();
  if (!['inline', 'upload'].includes(selectedFileMode)) throw new AiStudioError('unsupported', `unknown AI Studio file mode: ${selectedFileMode}`);
  const maxInlineChars = Number(process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS) > 0
    ? Number(process.env.WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS) : 1_200_000;
  const modelId = resolveModelId(model);
  const useTemporary = temporary == null ? envFlag('WEB_GEMINI_AISTUDIO_TEMPORARY', true) : Boolean(temporary);
  const stallLimit = Number(stallMs) > 0 ? Number(stallMs) : Number(process.env.WEB_GEMINI_AISTUDIO_STALL_MS) || 30 * 60_000;
  const maxLimit = Number(maxMs) > 0 ? Number(maxMs) : Number(process.env.WEB_GEMINI_AISTUDIO_MAX_MS) || 60 * 60_000;
  const t0 = Date.now();
  const log = (msg) => {
    try { if (typeof onEvent === 'function') onEvent({ t: Date.now() - t0, msg }); } catch {}
  };
  const port = cdpPort != null ? String(cdpPort) : undefined;

  // The shared launcher checks profile and mode under the caller’s account lease.
  const check = () => checkCancelled(signal, shouldCancel);
  check();
  try { await hooks.ensureChrome({ headless: 'xvfb', port, profile, stateDir, restart }); }
  catch (error) { throw new AiStudioError('layout', 'AI Studio requires windowed Chrome (Xvfb): ' + error.message); }
  check();

  const pw = gemini.getPlaywright();
  const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${port || process.env.GEMINI_CDP_PORT || '9222'}`);
  const draft = { pending: false };
  let page = null;
  let submitAttempted = false; // Run/Rerun мог запустить генерацию в этой вкладке
  let activeConvIdFor = () => convId;
  let preservePage = Boolean(convId && !isNewChat);
  const meta = { site: 'aistudio', model: modelId, thinking, grounding: Boolean(grounding), temporary: useTemporary, promptChars: prompt.length, account: accountId, resumed: Boolean(convId && !isNewChat), fileMode: selectedFileMode };
  const cancelReason = () => {
    try {
      if (signal && signal.aborted) return 'cancelled';
      return shouldCancel ? shouldCancel() : false;
    } catch { return false; }
  };
  try {
    const ctx = browser.contexts()[0];
    const idleMs = Number(process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS) > 0 ? Number(process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS) : 2 * 60 * 60_000;
    await cleanupTabs(ctx, convId, idleMs);
    check();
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
      await page.bringToFront().catch(() => {});
    } else {
      page = await ctx.newPage(); // own tab: other tabs of the account's Chrome are never touched
      await page.addInitScript(() => {
        window.__aistudioCopiedText = '';
        window.addEventListener('copy', (event) => {
          try {
            event.preventDefault();
            const el = document.activeElement;
            if (el && typeof el.value === 'string') {
              const start = Number.isFinite(el.selectionStart) ? el.selectionStart : 0;
              const end = Number.isFinite(el.selectionEnd) ? el.selectionEnd : el.value.length;
              window.__aistudioCopiedText = el.value.slice(start, end);
            } else {
              window.__aistudioCopiedText = getSelection()?.toString() || window.__aistudioCopiedText;
            }
          } catch {}
        }, true);
      });
      await page.bringToFront().catch(() => {});
    }
    page.setDefaultTimeout(10_000);
    check();
    const activeConvId = convId || `aist-${accountId || port || 'default'}-${crypto.randomUUID()}`;
    // Временный чат опознаётся меткой вкладки, сохранённый — id из адреса /prompts/<id>.
    activeConvIdFor = (current) => {
      if (useTemporary) return activeConvId;
      const m = current.url().match(/\/prompts\/([^/?#]+)/);
      return m?.[1] && m[1] !== 'new_chat' ? m[1] : activeConvId;
    };
    const url = `${baseUrl()}/prompts/new_chat?model=${encodeURIComponent(modelId)}`;
    log(`goto ${url}`);
    if (!convId || isNewChat) await interruptible(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }), check);
    check();
    if (!sameOrigin(page)) {
      if (/\/sorry\//.test(page.url())) throw new AiStudioError('blocked', 'AI Studio captcha page');
      throw new AiStudioError('login', 'AI Studio session is not authenticated: unexpected navigation');
    }
    await markPage(page, activeConvId);

    meta.accountButtonPresent = await interruptible(assertUsable(page, log), check);
    await interruptible(sleep(2500), check);
    // Настройки меняются кликами: их не обрываем на середине, а проверяем отмену между шагами.
    if (!convId || isNewChat) {
      meta.temporary = await ensureTemporary(page, useTemporary, log);
      if (meta.temporary !== useTemporary) throw new AiStudioError('layout', `temporary chat is ${meta.temporary}, wanted ${useTemporary}`);
      check();
    }
    meta.modelCard = (await ensureModel(page, modelId, log)).slice(0, 160);
    check();
    meta.thinkingShown = await ensureThinking(page, thinking, log);
    check();
    meta.groundingState = await ensureGrounding(page, Boolean(grounding), log);
    check();
    meta.switches = {};
    for (const l of SWITCHES) meta.switches[l] = await switchState(page, l);
    const uploadBase = await readState(page);

    // textarea.value сам приводит CRLF и одиночный CR к LF; нормализуем заранее, чтобы длина поля совпала.
    const normalizeNewlines = (value) => String(value).replace(/\r\n?/g, '\n');
    let text = normalizeNewlines(prompt);
    if (selectedFileMode === 'inline' && requestedFiles.length) {
      const blocks = [];
      for (const raw of requestedFiles) {
        const filePath = typeof raw === 'string' ? raw : raw.path;
        if (!filePath) continue;
        let body;
        try { body = fs.readFileSync(filePath).toString('utf8'); } catch (e) { throw new AiStudioError('failed', `cannot read attached text file: ${path.basename(filePath)} (${e.message})`, { code: e.code }); }
        if (body.includes('\u0000') || body.includes('\ufffd')) {
          const e = new AiStudioError('unsupported', `AI Studio inline mode accepts UTF-8 text only: ${path.basename(filePath)}; use upload mode`);
          e.rotatable = false;
          throw e;
        }
        body = normalizeNewlines(body);
        const name = path.basename(filePath);
        const id = crypto.randomBytes(12).toString('hex');
        blocks.push(`<<<BB_FILE id=${id} name=${JSON.stringify(name)}>>>\n${body}\n<<<BB_END_FILE id=${id}>>>`);
        (meta.files ||= []).push({ name, mode: 'inline', bytes: Buffer.byteLength(body) });
      }
      if (blocks.length) text += `\n\n${blocks.join('\n\n')}`;
    }
    if (selectedFileMode === 'inline' && text.length > maxInlineChars) {
      const e = new AiStudioError('unsupported', `слишком большой текст для AI Studio (${text.length} знаков); включите upload или уменьшите материалы`);
      e.code = 'WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE';
      e.rotatable = false;
      throw e;
    }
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
    meta.tokensBefore = parseTokenCount(before.tokens);
    meta.beforeTurns = before.turns;
    meta.beforeModelTurns = before.modelTurns;
    if (retryTurn) submitAttempted = true;
    let reran = Boolean(retryTurn) && await rerunFailedTurn(page, retryTurn, check);
    // Rerun мог запуститься после окна подтверждения. Перед вставкой, после неё и перед Ctrl+Enter
    // драйвер проверяет это снова: запоздалый Rerun считается выполненным, сообщение второй раз не уходит.
    const lateRerun = async () => {
      if (!retryTurn || reran) return reran;
      if (!rerunStarted(await readState(page, { afterModelTurns: retryTurn.baseline }), retryTurn)) return false;
      log('late Rerun detected; the message is not sent again');
      await tb.evaluate((el) => {
        for (const button of document.querySelectorAll('.composer-attachments-shelf button[aria-label="Remove media"]')) button.click();
        if (el.value) {
          el.value = '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
        }
      }).catch(() => {});
      reran = true;
      return true;
    };
    if (!reran) await (async () => {
      if (selectedFileMode === 'upload' && requestedFiles.length) {
        await uploadFilesViaUi(page, requestedFiles, accountId, log, meta, Boolean(requireFullDelivery), uploadBase.alerts, check, draft);
      }
      if (await lateRerun()) return;
      const insertStarted = Date.now();
      await tb.evaluate((el, value) => {
        el.focus();
        el.value = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, text);
      meta.insertMs = Date.now() - insertStarted;
      await sleep(250);
      const got = await tb.evaluate((el) => el.value.length);
      meta.insertedChars = got;
      log(`inserted ${got}/${text.length} chars`);
      if (await lateRerun()) return;
      if (got !== text.length) throw new AiStudioError('truncated', `prompt box holds ${got} of ${text.length} chars`);
      if (cancelReason()) throw new AiStudioError('cancelled', 'prompt cancelled before submit');
      if (await lateRerun()) return;

      if (retryTurn) meta.duplicatedUserMessage = true;
      submitAttempted = true;
      await tb.press('Control+Enter');
      log('run pressed (Ctrl+Enter)');
      for (let i = 0; ; i++) {
        check();
        const s = await readState(page, { afterModelTurns: before.modelTurns, baselineAlerts: before.alerts });
        checkContextSize(s);
        if (s.turns > before.turns) break;
        if (before.turns === 0 && i >= 8 && s.turns === 0) throw new AiStudioError('failed', 'chat was reset: no turns on the page after submit');
        if (i > 40) throw new AiStudioError('failed', `prompt was not submitted; run=${s.runTxt} alerts=${s.alerts.join(' | ')}`);
        await sleep(1000);
      }
    })();
    if (reran) before.modelTurns = retryTurn.baseline;
    draft.pending = false;
    // Часы ответа идут от подтверждённой отправки: загрузка файлов и Rerun их не съедают.
    const tSend = Date.now();
    log('submitted');
    if (typeof onSubmitted === 'function') { try { onSubmitted(); } catch {} }

    let stableSignature = null;
    let lastProgress = Date.now(), lastSig = '', lastLog = 0, doneStreak = 0, errStreak = 0, resetStreak = 0, st = null, sentThought = '';
    let urlContextStreak = 0;
    const urlContextError = (message, state) => new AiStudioError('failed', message, {
      code: URL_CONTEXT_CODE, urlContext: Boolean(state.urlContext), emptyAfterThought: !state.urlContext,
    });
    for (;;) {
      await sleep(pollMs);
      const why = cancelReason();
      if (why) {
        // Stop с ожиданием остановки выполняется в catch, как и для зависания и таймаута.
        const reason = signal?.aborted ? signal.reason || why : why;
        throw new AiStudioError('cancelled', `prompt cancelled (${reason})`, { cancelReason: reason });
      }
      try { st = await readState(page, { afterModelTurns: before.modelTurns, baselineAlerts: before.alerts }); errStreak = 0; } catch (e) {
        if (++errStreak >= 8) throw new AiStudioError('failed', `AI Studio page unreadable: ${String(e.message).slice(0, 160)}`);
        continue;
      }
      checkContextSize(st);
      // Тот же опрос страницы: последнее показанное значение счётчика остаётся и при сбое.
      meta.tokensAfter = parseTokenCount(st.tokens) ?? meta.tokensAfter ?? null;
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
      if (!st.stopVisible) {
        const alertText = st.alerts.join(' | ');
        const errorText = [st.modelError, alertText].filter(Boolean).join(' | ');
        if (/unusual account activity|verify your account|suspended|captcha/i.test(errorText)) {
          throw new AiStudioError('blocked', 'AI Studio остановил аккаунт', {
            code: 'WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED', dialogText: errorText,
          });
        }
        if (/safety|content blocked/i.test(errorText) || /blocked/i.test(st.modelError)) {
          throw new AiStudioError('blocked', 'AI Studio заблокировал ответ по безопасности: ' + errorText, { code: 'WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED' });
        }
        if (/permission denied/i.test(errorText)) {
          throw new AiStudioError('blocked', 'AI Studio Permission denied: нужен оконный Chrome и доступ аккаунта', { code: 'WEB_GEMINI_AISTUDIO_PERMISSION' });
        }
        if (st.modelError) meta.modelError = st.modelError;
        if (st.modelError || (st.answerLen === 0 && /fail|error|quota|exceed|try again|unable|limit|overloaded|isn.t available/i.test(alertText))) {
          const message = st.modelError || alertText;
          if (/quota exceeded/i.test(message)) {
            throw new AiStudioError('unavailable', 'AI Studio quota exceeded: ' + message, { code: 'WEB_GEMINI_AISTUDIO_QUOTA' });
          }
          if (/rate limit/i.test(message)) {
            // Повторяется только в продолжении разговора: новый чат сразу уходит на следующий аккаунт.
            throw new AiStudioError('unavailable', 'AI Studio rate limit: ' + message, {
              code: 'WEB_GEMINI_AISTUDIO_RATE_LIMIT', rateLimit: true,
              retryTurn: { id: st.turnId, baseline: before.modelTurns }, retryLabel: 'лимит запросов',
            });
          }
          if (TRANSIENT_STUDIO_ERROR.test(message)) throw capacityError(message, st.turnId, before.modelTurns);
          throw new AiStudioError('failed', 'AI Studio model error: ' + message);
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
      // Ход без текста и подсказка URL Context: URL Context сам не включается, решение — за сервером.
      if (!working && st.modelTurns > before.modelTurns && st.answerLen === 0 && st.urlContext) {
        if (++urlContextStreak >= 3) throw urlContextError('AI Studio: модель запросила URL Context, ответа нет', st);
      } else urlContextStreak = 0;
      if (!working && st.modelTurns > before.modelTurns && st.answerLen === 0 && Date.now() - lastProgress > 90_000) {
        if (st.thought) throw urlContextError('AI Studio: после хода мыслей ответа нет', st);
        throw new AiStudioError('failed', 'model turn finished with an empty answer');
      }
      // while the Run button shows Stop the model is working: wait, do not cut on short silence
      if (working && Date.now() - lastProgress > stallLimit) throw new AiStudioError('stalled', `generation stalled: still working but nothing changed for ${Math.round((Date.now() - lastProgress) / 1000)}s`);
      if (Date.now() - tSend > maxLimit) throw new AiStudioError('timeout', `stream_timeout: exceeded ${Math.round(maxLimit / 1000)}s`);
    }
    meta.generationSeconds = Math.round((Date.now() - tSend) / 1000);
    meta.tokensShown = st.tokens;
    meta.tokensAfter = parseTokenCount(st.tokens) ?? meta.tokensAfter ?? null;
    meta.tokens = tokenMeta(meta);
    meta.temporaryAfter = st.temporary;
    const returnedConvId = activeConvIdFor(page);
    if (!useTemporary) await markPage(page, returnedConvId);
    log(`generation finished after ${meta.generationSeconds}s, answer=${st.answerLen} chars`);

    let markdown = null;
    try { markdown = await copyLastAsMarkdown(page, st.turnId); } catch (e) { log(`copy-as-markdown failed: ${String(e.message).slice(0, 120)}`); }
    const domText = st.answerText;
    const answer = markdown && markdown.trim() ? markdown : domText;
    meta.markdownFromClipboard = Boolean(markdown && markdown.trim());
    if (markdown && markdown.trim() && domText && !wordsSimilar(markdown, domText)) {
      meta.copyMismatch = true;
      log('copy-as-markdown differs from DOM; using DOM answer');
    }
    meta.markdownChars = markdown ? markdown.length : 0;
    meta.domTextChars = domText.length;
    const finalAnswer = meta.copyMismatch ? domText : answer;
    check();
    if (typeof onChunk === 'function') { try { onChunk(finalAnswer); } catch {} }
    preservePage = true;
    const res = new String(finalAnswer);
    res.text = finalAnswer;
    res.rawText = finalAnswer;
    res.textSource = markdown?.trim() && !meta.copyMismatch ? 'aistudio-copy-markdown' : 'aistudio-dom';
    res.thinking = null;
    res.meta = meta;
    res.convId = returnedConvId;
    res.downloaded = null;
    res.files = [];
    res.search = { status: 'unbound', queries: [], sources: [], unknownRows: [] };
    res.responseId = null;
    return res;
  } catch (e) {
    // Отмена пользователем снимок не оставляет: сервер его не читает. Дедлайн хода — читает.
    meta.tokens = tokenMeta(meta);
    const userCancel = e?.kind === 'cancelled' && e.cancelReason !== 'deadline';
    if (e && !userCancel && ['stalled', 'timeout', 'cancelled', 'failed', 'unavailable', 'blocked', 'layout'].includes(e.kind)) {
      e.stallEvidence = await collectStallEvidence(page, screenshotDir, stateDir, e.kind, meta, maskText);
    }
    if (e && typeof e === 'object') e.aistudioMeta = meta;
    if (e?.code === URL_CONTEXT_CODE && page && !page.isClosed()) {
      // Разговор цел: сервер продолжит его коротким поручением в этой же вкладке.
      preservePage = true;
      e.convId = activeConvIdFor(page);
      if (e.convId !== convId) await markPage(page, e.convId);
    }
    if (submitAttempted && page && !page.isClosed()) {
      // Генерация могла продолжиться после зависания, таймаута, ошибки или отмены. Вкладка разговора
      // остаётся для следующего хода только когда генерация действительно остановлена.
      const stopped = await stopAndSettle(page, preservePage ? stopWaitMs() : 1000);
      meta.stoppedAfterFailure = stopped;
      if (!stopped && preservePage) {
        preservePage = false;
        if (e?.kind === 'cancelled') {
          // Отмена остаётся отменой; по метке сервер сразу забывает разговор.
          e.conversationClosed = true;
          e.convId = convId;
        } else {
          // Разговор потерян уже сейчас: сервер получает это в том же ходе, а не следующим сообщением.
          e = new AiStudioError('failed', `Генерацию в AI Studio не удалось остановить после сбоя (${e?.kind || 'error'}), вкладка разговора закрыта и её контекст потерян. Следующее сообщение начнёт новый чат`, {
            code: 'WEB_GEMINI_CONVERSATION_LOST', conversationClosed: true, convId, cause: e,
            stallEvidence: e?.stallEvidence, aistudioMeta: meta,
          });
        }
      }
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
    if (page && preservePage) await page.evaluate(() => { window.__aistudioLastUsedAt = Date.now(); }).catch(() => {});
    if (page && !preservePage) await page.close().catch(() => {});
    await browser.close().catch(() => {}); // only disconnects from the shared Chrome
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

// Capacity and server errors can clear between retries on the same site.
const TRANSIENT_STUDIO_ERROR = /isn.t available|overloaded|service is unavailable|internal error has occurred|network error/i;

function capacityError(message, id, baseline) {
  const overloaded = /isn.t available|overloaded|service is unavailable/i.test(message);
  return new AiStudioError('unavailable', 'AI Studio model error: ' + message, {
    retryTurn: { id, baseline },
    retryLabel: overloaded ? 'модель перегружена' : 'временный сбой',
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
  const started = (st) => rerunStarted(st, turn);
  const confirmMs = Number(process.env.WEB_GEMINI_AISTUDIO_RERUN_CONFIRM_MS) > 0 ? Number(process.env.WEB_GEMINI_AISTUDIO_RERUN_CONFIRM_MS) : 15_000;
  const until = Date.now() + confirmMs;
  do {
    check();
    if (started(await readState(page, { afterModelTurns: turn.baseline }))) return true;
    await sleep(100);
  } while (Date.now() < until);
  // Клик дошёл, но запуск не подтвердился. Отправка этого повтора уже учтена в бюджете (sendPrompt),
  // второй раз её не резервируем. Запоздалый запуск ловит lateRerun в sendAttempt.
  return false;
}

// Rerun идёт или уже заменил ошибочный ход.
function rerunStarted(st, turn) {
  return st.stopVisible || st.busy || st.turnId !== turn.id || !st.modelError;
}

// Повторы при «Model isn't available» и внутренних сбоях. Новый чат повторяет только на первом
// аккаунте хода (дальше — переход), продолжение разговора — всегда: перейти ему некуда.
function retryPolicy(options = {}) {
  const configured = Number(process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES ?? 3);
  const allowed = Number.isSafeInteger(configured) && configured >= 0 ? configured : 3;
  const continuation = Boolean(options.convId && options.isNewChat === false);
  const delays = (process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS || '60000,120000,240000').split(',').map(Number);
  return { retries: continuation || (options.attempt ?? 1) === 1 ? allowed : 0, delays, continuation };
}

async function sendPrompt(options = {}) {
  const { retries, delays, continuation } = retryPolicy(options);
  const check = () => checkCancelled(options.signal, options.shouldCancel);
  let retryTurn = null;
  let duplicated = false;
  let lastError = null;
  for (let n = 0; ; n++) {
    check();
    // Сервер списывает повтор в бюджет и пишет строку о неудачной попытке.
    if (n > 0) options.beforeRetry?.(lastError);
    try {
      const result = await sendAttempt({ ...options, retryTurn });
      result.meta.retries = n;
      if (duplicated) result.meta.duplicatedUserMessage = true;
      return result;
    } catch (error) {
      if (!error.retryTurn || n >= retries || (error.rateLimit && !continuation)) throw error;
      lastError = error;
      duplicated ||= Boolean(error.aistudioMeta?.duplicatedUserMessage);
      retryTurn = continuation ? error.retryTurn : null;
      const configuredDelay = delays[Math.min(n, delays.length - 1)];
      const delay = Number.isFinite(configuredDelay) && configuredDelay >= 0 ? configuredDelay : 60_000;
      options.onEvent?.({ kind: 'capacity-retry', msg: 'AI Studio: ' + (error.retryLabel || 'модель перегружена') + ', повтор через ' +
        Math.ceil(delay / 1000) + ' с (попытка ' + (n + 1) + ' из ' + retries + ')' });
      const until = Date.now() + delay;
      while (Date.now() < until) {
        check();
        await sleep(Math.min(200, until - Date.now()));
      }
    }
  }
}

module.exports = {
  ...gemini,
  sendPrompt,
  AiStudioError,
  URL_CONTEXT_CODE,
  retryPolicy,
  resolveModelId,
  MODEL_IDS,
  isAiStudio: true,
  _setHooks,
};

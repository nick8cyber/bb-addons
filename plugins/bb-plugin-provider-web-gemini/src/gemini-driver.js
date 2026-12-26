const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const profileManager = require('./profile-manager');
const usageLimits = require('./usage-limits');
const browserGroups = require('./browser-groups.cjs');
const { isFileToolReply, verifyFileResponse } = require('./file-envelope.cjs');

let driverHooks = null;
function _setDriverHooks(hooks) {
  driverHooks = hooks;
}

function driverLog(stage, extra) {
  try {
    const dir = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || path.join(os.homedir(), '.bb', 'plugins', 'provider-web-gemini');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'acp-server.log'),
      `${new Date().toISOString()} pid=${process.pid} ${stage}${extra ? ' ' + JSON.stringify(extra) : ''}\n`
    );
  } catch {}
}

function unwrapUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if ((u.hostname === 'google.com' || u.hostname.endsWith('.google.com')) && u.pathname === '/url') {
      const q = u.searchParams.get('q');
      if (q) {
        try {
          const target = new URL(q);
          if ((target.protocol === 'http:' || target.protocol === 'https:') && !target.hostname.endsWith('gstatic.com')) {
            return target.toString();
          }
        } catch {}
      }
      return null;
    }
    if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.hostname.endsWith('gstatic.com')) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function isGoogleSearchUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.hostname === 'google.com' || u.hostname.endsWith('.google.com')) && u.pathname === '/search';
  } catch {
    return false;
  }
}

function parseHNvQHb(raw, targetResponseId) {
  let data = raw;
  if (typeof raw === 'string') {
    const frames = usageLimits.extractWrbFrames(raw).filter((f) => f[1] === 'hNvQHb');
    if (frames.length > 0 && typeof frames[0][2] === 'string') {
      try {
        data = JSON.parse(frames[0][2]);
      } catch {
        return { status: 'unbound', queries: [], sources: [], unknownRows: [] };
      }
    } else {
      try {
        data = JSON.parse(raw);
      } catch {
        return { status: 'unbound', queries: [], sources: [], unknownRows: [] };
      }
    }
  }

  const turns = data?.[0];
  if (!Array.isArray(turns)) {
    return { status: 'unbound', queries: [], sources: [], unknownRows: [] };
  }

  let targetTurn = null;
  if (targetResponseId) {
    const norm = targetResponseId.startsWith('r_') ? targetResponseId : 'r_' + targetResponseId;
    targetTurn = turns.find((t) => t?.[0]?.[1] === norm);
  }

  if (!targetTurn) {
    return { status: 'unbound', queries: [], sources: [], unknownRows: [] };
  }

  const convId = String(targetTurn[0]?.[0] || '').replace(/^c_/, '') || null;
  const responseId = String(targetTurn[0]?.[1] || '').replace(/^r_/, '') || null;
  const T3 = targetTurn[3];
  if (!Array.isArray(T3)) {
    return { status: null, convId, responseId, queries: [], sources: [], unknownRows: [] };
  }

  let thoughtText = null;
  const t00 = T3[0]?.[0];
  if (Array.isArray(t00) && Array.isArray(t00[37]) && Array.isArray(t00[37][0]) && typeof t00[37][0][0] === 'string') {
    thoughtText = t00[37][0][0];
  }

  let queries = [];
  let maxStatusCode = null;
  const rawSig1 = [];
  const rawSig2 = [];
  const unknownRows = [];

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      if (node.length > 0 && node.every((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && x[1] === 1)) {
        if (queries.length === 0) {
          queries = node.map((x) => x[0]);
        }
      }
      if (
        node.length === 2 &&
        node[0] === null &&
        Array.isArray(node[1]) &&
        node[1][0] === 'google' &&
        Array.isArray(node[1][1]) &&
        typeof node[1][1][2] === 'string' &&
        /google search/i.test(node[1][1][2]) &&
        typeof node[1][2] === 'number'
      ) {
        const code = node[1][2];
        if (maxStatusCode === null || code > maxStatusCode) {
          maxStatusCode = code;
        }
      }
      if (
        typeof node[0] === 'string' && /^https:\/\/t\d*\.gstatic\.com\/faviconV2/i.test(node[0]) &&
        typeof node[1] === 'string' && /^https?:\/\//i.test(node[1]) &&
        typeof node[2] === 'string' && !/^https?:\/\//i.test(node[2])
      ) {
        const unwrapped = unwrapUrl(node[1]);
        if (unwrapped && !isGoogleSearchUrl(unwrapped)) {
          rawSig1.push({ url: unwrapped, title: node[2] });
        }
        return;
      }
      if (
        typeof node[0] === 'string' && /^https?:\/\//i.test(node[0]) && !/gstatic\.com/i.test(node[0]) &&
        typeof node[1] === 'string' && !/^https?:\/\//i.test(node[1]) &&
        typeof node[2] === 'string' && /favicon-tbn/i.test(node[2]) &&
        typeof node[3] === 'string' && node[3].trim().length > 0
      ) {
        const unwrapped = unwrapUrl(node[0]);
        if (unwrapped && !isGoogleSearchUrl(unwrapped)) {
          rawSig2.push({ url: unwrapped, title: node[1], snippet: node[3] });
        }
        return;
      }

      const hasNonGstaticHttp = node.some((x) => typeof x === 'string' && /^https?:\/\//i.test(x) && !/gstatic\.com/i.test(x));
      const hasTitle = node.some((x) => typeof x === 'string' && x.trim() && !/^https?:\/\//i.test(x));
      if (hasNonGstaticHttp && hasTitle) {
        unknownRows.push(node);
        return;
      }

      for (let i = 0; i < node.length; i++) {
        walk(node[i]);
      }
    } else {
      for (const k of Object.keys(node)) {
        walk(node[k]);
      }
    }
  }

  walk(T3);

  const allSources = [];
  const seenUrls = new Set();
  for (const s of [...rawSig1, ...rawSig2]) {
    if (!s.url || isGoogleSearchUrl(s.url) || /gstatic\.com/i.test(s.url)) continue;
    if (!seenUrls.has(s.url)) {
      seenUrls.add(s.url);
      allSources.push({ url: s.url, title: s.title, ...(s.snippet ? { snippet: s.snippet } : {}) });
    }
  }

  return {
    status: maxStatusCode ?? (queries.length ? 1 : null),
    convId,
    responseId,
    queries,
    sources: allSources,
    unknownRows,
    thoughtText,
  };
}

let CDP_PORT = process.env.GEMINI_CDP_PORT || '9222';
const cdpUrl = (port) => `http://localhost:${port ?? CDP_PORT}`;
function setCdpPort(port) { CDP_PORT = String(port); }

// Extended reset time regexp supporting date, tomorrow, English and Russian
const RESET_REGEX_EXTENDED = /(?:Limit resets (?:on\s+)?(?:[A-Za-z]+\s+\d{1,2},?\s+|tomorrow\s+)?(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:AM|PM)?|(?:Лимит\s+)?(?:обновится|сбросится)[^0-9]*\d{1,2}:\d{2})/i;

// \b only sees ASCII word chars — Cyrillic needs letter-aware boundaries.
function wordMatch(text, w) {
  const esc = String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}([^\\p{L}\\p{N}]|$)`, 'iu').test(text);
}
const GEMINI_APP_URL = 'https://gemini.google.com/app';

function getPlaywright() {
  try {
    return require('playwright');
  } catch (e) {}
  try {
    return require('playwright-core');
  } catch (e) {}

  try {
    const localWebGemini = path.join(os.homedir(), '.local/share/web-gemini/node_modules/playwright-core');
    if (fs.existsSync(localWebGemini)) return require(localWebGemini);
    const localShared = path.join(os.homedir(), '.local/share/argon-gemini/node_modules/playwright-core');
    if (fs.existsSync(localShared)) return require(localShared);
  } catch (e) {}

  const { execSync } = require('child_process');
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
    if (globalRoot) {
      const p = path.join(globalRoot, 'playwright');
      if (fs.existsSync(p)) return require(p);
      const pc = path.join(globalRoot, 'playwright-core');
      if (fs.existsSync(pc)) return require(pc);
    }
  } catch (e) {}

  try {
    const nvmDir = path.join(process.env.HOME || os.homedir(), '.nvm/versions/node');
    if (fs.existsSync(nvmDir)) {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        const candidate = path.join(nvmDir, v, 'lib/node_modules/playwright');
        if (fs.existsSync(candidate)) {
          return require(candidate);
        }
        const candidateCore = path.join(nvmDir, v, 'lib/node_modules/playwright-core');
        if (fs.existsSync(candidateCore)) {
          return require(candidateCore);
        }
      }
    }
  } catch (e) {}

  throw new Error('Playwright could not be resolved in local or global modules');
}

async function isCdpReady(port) {
  try {
    const res = await fetch(`${cdpUrl(port)}/json/version`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

function getRunningChromeMode(port) {
  try {
    const { execSync } = require('child_process');
    const ps = execSync('ps aux', { encoding: 'utf8' });
    const p = port ?? CDP_PORT;
    const lines = ps.split('\n').filter((l) => new RegExp(`--remote-debugging-port=${p}(\\s|$)`).test(l) && (l.includes('/chrome') || l.includes('xvfb-run')));
    if (lines.length === 0) return null;
    const fullCmd = lines.join(' ');
    if (fullCmd.includes('--headless=new') || fullCmd.includes('--ozone-platform=headless')) {
      return 'native';
    }
    if (fullCmd.includes('--ozone-platform=x11') || fullCmd.includes('xvfb-run') || fullCmd.includes('Xvfb')) {
      return 'xvfb';
    }
    return 'visible';
  } catch {
    return null;
  }
}

function getRunningChromeProfile(port) {
  try {
    const { execSync } = require('child_process');
    const ps = execSync('ps aux', { encoding: 'utf8' });
    const p = port ?? CDP_PORT;
    const lines = ps.split('\n').filter((l) => new RegExp(`--remote-debugging-port=${p}(\\s|$)`).test(l) && (l.includes('/chrome') || l.includes('xvfb-run')));
    if (lines.length === 0) return null;
    const fullCmd = lines.join(' ');
    const userDirMatch = fullCmd.match(/--user-data-dir=([^\s]+)/);
    const profDirMatch = fullCmd.match(/--profile-directory=([^\s]+)/);
    return {
      userDataDir: userDirMatch ? userDirMatch[1] : null,
      profileDir: profDirMatch ? profDirMatch[1] : 'Default'
    };
  } catch {
    return null;
  }
}

// Unified safe teardown (PLUG-374 заход 6): the same pipeline the reaper
// uses — marker-locked identify → lease/CDP gates → SIGTERM → re-verify →
// SIGKILL. A port gated by a live foreign lease, live CDP clients, or an
// in-flight teardown reports busy and is retried — never signaled. Groups
// with no marker (externally launched chrome) are never touched either:
// the old global pkill-by-port-flag is gone from the automatic path
// (contract §4).
async function stopChrome(port, stateDir = null, { busyWaitMs = 30_000, pollMs = 300 } = {}) {
  const p = String(port ?? CDP_PORT);
  const dir = browserGroups.resolveStateDir(stateDir);
  // Our own CDP/playwright sockets must not count as "live clients" — a
  // lingering connection would veto our own restart forever.
  const ownInodes = browserGroups.socketInodesOf(process.pid);
  const deadline = Date.now() + busyWaitMs;
  let res = { status: 'absent' };
  for (;;) {
    try {
      res = await browserGroups.teardownGroup({
        stateDir: dir,
        port: p,
        // Same ledger lock lease writers hold: a lease cannot slip between
        // the check and the SIGTERM, exactly like the reaper (§3).
        withOuterLock: (fn) => browserGroups.withLedgerLock(dir, fn),
        // A live lease from ANOTHER process keeps the port busy; our own
        // lease (ensureChrome under bindBackend) must not veto the restart.
        busy: (cur, now) =>
          browserGroups.leaseBusyOnPort(browserGroups.readLedger(dir), cur.port, now, {
            excludePid: process.pid,
          })
            ? 'lease'
            : null,
        ignoreInodes: ownInodes,
        ownerGraceMs: browserGroups.DEFAULT_OWNER_GRACE_MS,
      });
    } catch (e) {
      res = { status: 'skipped', reason: `error:${String(e && e.message ? e.message : e).slice(0, 120)}` };
    }
    if (res.status !== 'busy' || Date.now() >= deadline) return res;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function ensureChrome(opts = {}) {
  let headlessMode = null;
  let forceRestart = false;
  let requestedProfile = null;

  if (typeof opts === 'string') {
    headlessMode = opts;
  } else if (opts && typeof opts === 'object') {
    headlessMode = opts.headless;
    forceRestart = Boolean(opts.restart);
    requestedProfile = opts.profile;
  }

  if (!headlessMode && process.env.GEMINI_HEADLESS) {
    headlessMode = process.env.GEMINI_HEADLESS.toLowerCase().trim();
  }

  let targetMode = null;
  if (headlessMode === true || headlessMode === 'xvfb' || headlessMode === 'xvfb-run') {
    targetMode = 'xvfb';
  } else if (headlessMode === 'native' || headlessMode === 'new' || headlessMode === 'builtin') {
    targetMode = 'native';
  } else if (
    headlessMode === 'visible' ||
    headlessMode === 'headful' ||
    headlessMode === false ||
    headlessMode === 'false'
  ) {
    targetMode = 'visible';
  }

  const port = opts && typeof opts === 'object' && opts.port ? String(opts.port) : CDP_PORT;
  const stateDir = opts && typeof opts === 'object' ? opts.stateDir : null;
  const targetProfile = profileManager.resolveProfile(requestedProfile);
  const currentProfile = getRunningChromeProfile(port);
  const currentMode = getRunningChromeMode(port);
  const cdpUp = await isCdpReady(port);

  const profileMatches =
    currentProfile &&
    currentProfile.userDataDir === targetProfile.userDataDir &&
    currentProfile.profileDir === targetProfile.profileDir;

  const modeMatches = !targetMode || currentMode === targetMode;

  // A group mid-teardown (fresh `reaping` mark) is already doomed — never
  // reuse it; fall through to stopChrome + respawn instead (PLUG-374).
  const runningMeta = browserGroups.readMarker(stateDir, port);
  if (cdpUp && !forceRestart && profileMatches && modeMatches && !browserGroups.isReaping(runningMeta)) {
    // Reusing a group an earlier owner launched: point the marker at the
    // current owner so reapers see a live verifiable identity (PLUG-374).
    browserGroups.adoptGroup(stateDir, port);
    return targetProfile;
  }

  if (process.env.GEMINI_NO_AUTOSPAWN) {
    throw new Error(
      `GEMINI_NO_AUTOSPAWN: refusing to ${cdpUp ? 'restart' : 'spawn'} chrome on :${port} ` +
        `(cdpUp=${cdpUp}, profileMatches=${Boolean(profileMatches)}, modeMatches=${modeMatches})`
    );
  }

  const stopped = await stopChrome(port, stateDir);
  if (stopped.status !== 'torn-down' && stopped.status !== 'absent') {
    // Busy or unverifiable: respawning would either race an in-flight
    // teardown / a live session or collide with a group we must not kill.
    throw new Error(
      `chrome on :${port} cannot be restarted: ${stopped.status}` +
        (stopped.reason ? ` (${stopped.reason})` : '')
    );
  }

  const { spawn } = require('child_process');
  const chromeBin = process.env.GEMINI_CHROME_BIN || process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';

  const baseArgs = [
    '--no-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1920,1080',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${targetProfile.userDataDir}`,
    `--profile-directory=${targetProfile.profileDir}`,
    GEMINI_APP_URL
  ];

  let proc;
  const launchMode = targetMode || 'native';
  if (launchMode === 'native') {
    const nativeEnv = { ...process.env };
    delete nativeEnv.WAYLAND_DISPLAY;
    delete nativeEnv.X_PRIVILEGED_WAYLAND_SOCKET;
    proc = spawn(
      chromeBin,
      ['--headless=new', '--ozone-platform=headless', ...baseArgs],
      { detached: true, stdio: 'ignore', env: nativeEnv }
    );
  } else if (launchMode === 'xvfb') {
    const xvfbEnv = { ...process.env };
    delete xvfbEnv.WAYLAND_DISPLAY;
    delete xvfbEnv.X_PRIVILEGED_WAYLAND_SOCKET;
    proc = spawn(
      'xvfb-run',
      ['-a', chromeBin, '--ozone-platform=x11', ...baseArgs],
      { detached: true, stdio: 'ignore', env: xvfbEnv }
    );
  } else {
    proc = spawn(
      chromeBin,
      baseArgs,
      { detached: true, stdio: 'ignore' }
    );
  }
  // Missing binary or spawn failure must not crash the host process — the
  // 'error' event is fatal when unhandled. Surface it as a normal failure.
  let spawnErr = null;
  proc.on('error', (e) => { spawnErr = e; });
  proc.unref();
  // Mark the group before the readiness wait: a chrome that never opens CDP
  // but stays alive (with its Xvfb) is exactly the orphan this tracks. If
  // the marker cannot be written (marker lock unavailable, заход 7) the
  // group is invisible to every reaper forever — kill the newborn rather
  // than leak an unmanaged browser, and let the launch fail loudly.
  try {
    browserGroups.recordGroup({
      stateDir,
      port,
      pgid: proc.pid,
      mode: launchMode,
      userDataDir: targetProfile.userDataDir,
      profileDir: targetProfile.profileDir,
    });
  } catch (e) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {}
    throw e;
  }

  const start = Date.now();
  while (Date.now() - start < 15000) {
    if (spawnErr) throw new Error(`failed to launch chrome (${chromeBin}): ${spawnErr.message}`);
    await new Promise((r) => setTimeout(r, 500));
    if (await isCdpReady(port)) return;
  }
  throw new Error(`Chrome CDP failed to become ready on port ${port} within 15s (mode: ${targetMode || 'visible'})`);
}

async function checkRobotVerification(page, options = {}) {
  const url = page.url();
  const isSorryUrl = url.includes('google.com/sorry');

  let hasCaptchaText = false;
  try {
    hasCaptchaText = await safeEval(page, () => {
      const text = document.body ? document.body.innerText.toLowerCase() : '';
      return (
        text.includes('unusual traffic from your computer network') ||
        text.includes('systems have detected unusual traffic') ||
        text.includes('our systems have detected unusual traffic') ||
        text.includes('verify you\'re human') ||
        text.includes('verify that you are not a robot') ||
        document.querySelector('#captcha-form, iframe[src*="recaptcha"], iframe[src*="challenge"]') !== null
      );
    });
  } catch {}

  if (!isSorryUrl && !hasCaptchaText) {
    return { verified: true };
  }

  console.warn('[gemini] Google Robot Verification (CAPTCHA) detected on:', url);

  // 1. Attempt automatic click on standard checkbox if present
  try {
    for (const frame of page.frames()) {
      if (frame.url().includes('recaptcha') || frame.url().includes('challenge')) {
        const checkbox = await frame.$('.recaptcha-checkbox-border, #recaptcha-anchor, [role="checkbox"]');
        if (checkbox) {
          console.warn('[gemini] Attempting to click verification checkbox...');
          await checkbox.click({ timeout: 5000 });
          await page.waitForTimeout(2000);
          if (!page.url().includes('google.com/sorry')) {
            console.warn('[gemini] Verification checkbox succeeded.');
            return { verified: true };
          }
        }
      }
    }
  } catch {}

  // 2. If running in visible mode or user opted into waiting
  const runningMode = getRunningChromeMode(options.port);
  if (runningMode === 'visible' || options.waitForVerification) {
    console.warn('\n===============================================================');
    console.warn('[!] ACTION REQUIRED: Please solve the Google verification in the browser.');
    console.warn('Waiting up to 120 seconds for verification to complete...');
    console.warn('===============================================================\n');
    const startWait = Date.now();
    while (Date.now() - startWait < 120000) {
      await page.waitForTimeout(2000);
      const curUrl = page.url();
      if (curUrl.startsWith('https://gemini.google.com') && !curUrl.includes('google.com/sorry')) {
        console.warn('[gemini] Verification resolved by user! Continuing execution.');
        return { verified: true };
      }
    }
  }

  // 3. Headless or timeout: stop work cleanly and alert user
  const runningProfile = getRunningChromeProfile(options.port);
  const profileHint = runningProfile ? `gemini --login ${runningProfile.profileDir}` : 'gemini --login';
  throw new Error(
    `Google Robot Verification (CAPTCHA) Required.\n` +
    `Google flagged the connection with an anti-bot challenge on: ${url}\n\n` +
    `Resolution Steps:\n` +
    `1. Launch visible browser to complete the verification:\n` +
    `   ${profileHint}   OR   gemini --visible "retry prompt"\n` +
    `2. Or switch to an alternate Google profile:\n` +
    `   gemini -p <other-profile> "your prompt"\n`
  );
}

async function getGeminiPage(browser, options = {}) {
  let geminiPage = null;
  let blankPage = null;
  const pagesToClose = [];

  for (const ctx of browser.contexts()) {
    const pages = ctx.pages();
    for (const page of pages) {
      const url = page.url();
      if (url.startsWith('https://gemini.google.com')) {
        if (!geminiPage) {
          geminiPage = page;
        } else {
          // Close duplicate Gemini tabs to prevent process and tab bloat
          pagesToClose.push(page);
        }
      } else if (url === 'about:blank') {
        if (!blankPage && !geminiPage) {
          blankPage = page;
        } else {
          pagesToClose.push(page);
        }
      }
    }
  }

  for (const p of pagesToClose) {
    await p.close().catch(() => {});
  }

  const targetPage = geminiPage || blankPage;
  if (targetPage) {
    await checkRobotVerification(targetPage, options);
    await dismissOverlays(targetPage);
    return targetPage;
  }

  let ctx = browser.contexts()[0];
  if (!ctx) ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(GEMINI_APP_URL, { waitUntil: 'domcontentloaded' });
  await checkRobotVerification(page, options);
  await dismissOverlays(page);
  return page;
}

// The composer toolbar is drawn after the text box: on a loaded server later than 8 s.
async function getPickerButton(page, timeoutMs = 45_000) {
  const selector =
    'button[aria-label*="mode picker" i]:not(bard-sidenav *):visible, button.input-area-switch:visible, button[aria-label*="currently" i]:not(bard-sidenav *):visible, ' +
    'button[aria-label*="режим" i]:not(bard-sidenav *):visible, button[aria-label*="используется" i]:not(bard-sidenav *):visible';
  const btn = await page.waitForSelector(selector, { timeout: timeoutMs }).catch(() => null);
  if (btn) return btn;
  // Fallback: a visible button whose text/aria-label names a known model.
  const handle = await page.evaluateHandle(() => {
    const vis = (el) => !!(el && el.offsetParent !== null && !el.closest?.('bard-sidenav'));
    const re = /argon|neon|deeper analysis|hydrogen|flash|flash-lite|\bpro\b|lite|carbon/i;
    return [...document.querySelectorAll('button,[role="button"]')]
      .filter(vis)
      .find((e) => re.test(e.innerText + ' ' + (e.getAttribute('aria-label') || '')));
  });
  const el = handle.asElement ? handle.asElement() : null;
  if (!el) throw new Error('Model picker button not found');
  return el;
}

class ModelUnavailable extends Error {
  constructor(kind, detail) {
    super(`${kind}-unavailable: ${detail}`);
    this.code = 'ARGON_MODEL_UNAVAILABLE';
    this.kind = kind;
  }
}

// Gemini SPA navigation destroys the JS execution context mid-poll — retry a
// few times instead of killing an already-sent turn.
function isContextDestroyed(err) {
  return /Execution context (was destroyed|is not available)|Cannot find context|detached [Ff]rame|frame was detached|Cannot find object|Inspected target navigated/i.test(
    String(err && (err.message || err))
  );
}

async function safeEval(page, fn, arg, retries = 3) {
  for (let i = 0; ; i++) {
    try {
      return arg === undefined ? await page.evaluate(fn) : await page.evaluate(fn, arg);
    } catch (err) {
      if (!isContextDestroyed(err) || i >= retries) throw err;
      await page.waitForTimeout(300).catch(() => {});
    }
  }
}

async function safeQuery(page, selector, retries = 3) {
  for (let i = 0; ; i++) {
    try {
      return await page.$(selector);
    } catch (err) {
      if (!isContextDestroyed(err) || i >= retries) throw err;
      await page.waitForTimeout(300).catch(() => {});
    }
  }
}

async function safeQueryAll(page, selector, retries = 3) {
  for (let i = 0; ; i++) {
    try {
      return await page.$$(selector);
    } catch (err) {
      if (!isContextDestroyed(err) || i >= retries) throw err;
      await page.waitForTimeout(300).catch(() => {});
    }
  }
}

// PLUG-281: >~100KB prompts hang execCommand('insertText') — fail fast before
// any page work. Unset → 100000 default; non-positive env → no limit.
function webGeminiMaxPromptBytes() {
  const raw = process.env.WEB_GEMINI_MAX_PROMPT_BYTES ?? process.env.ARGON_MAX_PROMPT_BYTES;
  if (raw == null || raw === '') return 100_000;
  const v = Number(raw);
  // NaN/garbage → default; non-positive → explicit "no limit".
  return Number.isFinite(v) ? (v > 0 ? v : Number.POSITIVE_INFINITY) : 100_000;
}

function throwIfPromptTooLarge(prompt, fieldMaxBytes = null) {
  const bytes = Buffer.byteLength(prompt || '', 'utf8');
  // A real maxlength on the web input field lowers the effective limit.
  const ml = Number(fieldMaxBytes);
  const limit = Number.isFinite(ml) && ml > 0 ? Math.min(webGeminiMaxPromptBytes(), ml) : webGeminiMaxPromptBytes();
  if (bytes > limit) {
    const err = new Error(
      `prompt too large: ${bytes} bytes exceeds limit ${limit} bytes (WEB_GEMINI_MAX_PROMPT_BYTES). Shrink the request and retry.`
    );
    err.code = 'WEB_GEMINI_PROMPT_TOO_LARGE';
    err.maxPromptBytes = limit;
    throw err;
  }
}

// PLUG-282: exact lock-badge predicate. The old substring check
// `className.includes('lock')` false-positived on 'unlock', 'lock_open',
// 'mat-icon-lock-reset' etc. A real lock badge is a *visible* icon whose
// Material identity is exactly 'lock'. Self-contained so Playwright can
// serialize it into the page and unit tests can call it on a fake DOM.
// PLUG-324: check item's own data-mode-id attribute for upsell prefix (e.g. upsell_MODE_CATEGORY_ULTRA).
function menuItemHasLockIcon(el) {
  if (!el) return false;
  const rawModeId =
    (typeof el.getAttribute === 'function' ? el.getAttribute('data-mode-id') : null) ||
    (el.dataset && el.dataset.modeId) ||
    '';
  const modeId = String(rawModeId).trim().toLowerCase();
  if (modeId.startsWith('upsell_')) return true;

  const icons = typeof el.querySelectorAll === 'function'
    ? [...el.querySelectorAll('mat-icon, [class*="icon"], gem-icon')]
    : [];
  return icons.some((icon) => {
    if (icon.offsetParent === null) return false;
    const t = (icon.innerText || '').trim().toLowerCase();
    if (t === 'lock') return true;
    const attr = (
      (typeof icon.getAttribute === 'function' && (icon.getAttribute('data-mat-icon-name') || icon.getAttribute('aria-label'))) ||
      ''
    ).trim().toLowerCase();
    if (attr === 'lock' || attr === 'lock-filled') return true;
    const cls =
      typeof icon.className === 'string'
        ? icon.className
        : String((icon.className && icon.className.baseVal) || '');
    return cls.split(/\s+/).some((c) => c === 'lock' || c === 'lock-filled');
  });
}

// PLUG-282: a post-click dialog counts as lock proof only when it carries an
// explicit plan-change CTA. A generic promo popup with price text
// ("попробуйте …/мес") is not a lock. Self-contained for page.evaluate:
// Playwright invokes fn() with no args, so the document comes from the
// page's global — `globalThis.document` also resolves safely under Node
// tests where `document` is not a declared identifier.
function upsellDialogConfirmsLock(doc = globalThis.document) {
  const PLAN_CTA =
    /сменить (план|подписку)|сменить тариф|change (plan|subscription)|upgrade|перейти на (тариф|план|ultra|pro)|оформить подписку|перейти на платную/i;
  const DISMISS = /не сейчас|not now|no thanks|maybe later/i;
  if (!doc || typeof doc.querySelectorAll !== 'function') return false;
  const dlgs = [...doc.querySelectorAll('mat-dialog-container, [role="dialog"]')]
    .filter((e) => e.offsetParent !== null);
  for (const dlg of dlgs) {
    // Skip dialogs that were already open before the model-item click — a
    // pre-existing promo with a plan CTA is not a response to this click.
    if (typeof dlg.getAttribute === 'function' && dlg.getAttribute('data-web-gemini-pre-click') !== null) continue;
    const actions = [...dlg.querySelectorAll('button,[role="button"],a')];
    if (!actions.some((x) => PLAN_CTA.test((x.innerText || '').trim()))) continue;
    const dismiss = actions.find((x) => DISMISS.test((x.innerText || '').trim()));
    if (dismiss) dismiss.click();
    return true;
  }
  return false;
}

// PLUG-282: tag dialogs already on screen so the post-click upsell check only
// counts a dialog that appeared as a direct response to the click. Hidden
// dialogs are left untagged — a pre-existing hidden element shown in response
// to the click is still a click response. Self-contained for page.evaluate.
// inner-agent §7.4.6 r22 «Ход с ошибкой сайта», п. 1: уведомление сайта
// («Что-то пошло не так» в snack-bar) — не диалог. Уведомление — видимый
// .cdk-overlay-pane со snack-bar / [role=status] / [aria-live] внутри, не
// содержащий диалога и не лежащий в нём, при отсутствии видимого модального
// фона. Функция исполняется на странице (передаётся исходником).
function isSiteNotice(el, doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!el || typeof el.matches !== 'function' || !el.matches('.cdk-overlay-pane')) return false;
  const dialogSel = 'mat-dialog-container, [role="dialog"], [role="alertdialog"]';
  if (el.matches(dialogSel) || (el.closest && el.closest(dialogSel)) || (el.querySelector && el.querySelector(dialogSel))) return false;
  if (!el.querySelector || !el.querySelector('simple-snack-bar, mat-snack-bar-container, .mat-mdc-snack-bar-container, [role="status"], [aria-live]')) return false;
  const shown = (node) => {
    if (!node) return false;
    if (typeof node.getBoundingClientRect === 'function') {
      const r = node.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
    } else if (node.offsetParent === null) {
      return false;
    }
    const view = d && d.defaultView;
    const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(node) : null;
    return !style || (style.visibility !== 'hidden' && style.display !== 'none');
  };
  const backdrops = d && typeof d.querySelectorAll === 'function'
    ? Array.from(d.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing'))
    : [];
  return !backdrops.some(shown);
}

// §7.4.6 п. 3: одно нажатие кнопки повтора в элементе ответа текущего хода.
// Исполняется на странице; findTurnTarget уже внедрён пробой статуса.
function clickSiteErrorRetry({ idx, promptPrefix, fnSrc }) {
  if (fnSrc && window.__webGeminiFindTurnTargetSrc !== fnSrc) {
    // Safe driver evaluation: fnSrc is findTurnTarget.toString() from gemini-driver.js
    window.__webGeminiFindTurnTarget = (0, eval)('(' + fnSrc + ')');
    window.__webGeminiFindTurnTargetSrc = fnSrc;
  }
  const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
  const target = fn ? fn(document, idx, promptPrefix) : null;
  if (!target) return false;
  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const labels = ['повторить', 'retry', 'try again'];
  const button = Array.from(target.querySelectorAll('button, [role="button"]')).find((b) => {
    if (b.closest && b.closest('model-thoughts')) return false;
    const r = b.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    return labels.includes(norm(b.innerText || b.textContent)) || labels.includes(norm(b.getAttribute('aria-label')));
  });
  if (!button) return false;
  button.click();
  return true;
}

function markVisibleDialogs(doc = globalThis.document) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return 0;
  let n = 0;
  for (const d of doc.querySelectorAll('mat-dialog-container, [role="dialog"]')) {
    if (d.offsetParent === null || typeof d.setAttribute !== 'function') continue;
    d.setAttribute('data-web-gemini-pre-click', '1');
    n += 1;
  }
  return n;
}

function isModelShown(model, rawText, rawAria) {
  if (!model) return null;
  if (rawText == null && rawAria == null) return null;
  const btnText = String(rawText || '').trim().toLowerCase();
  const btnAria = String(rawAria || '').toLowerCase();
  if (!btnText && !btnAria) return null;
  const m = String(model).toLowerCase();
  const modelKeywords = {
    neon: ['neon', 'deeper analysis', 'глубокий анализ', 'argon', 'код и анализ'],
    argon: ['neon', 'deeper analysis', 'глубокий анализ', 'argon', 'код и анализ'],
    carbon: ['carbon', 'code & complex work', 'code and complex work', 'самые сложные задачи'],
    hydrogen: ['hydrogen', 'повседневные дела'],
    pro: ['pro', 'исследования'],
    'flash-lite': ['flash-lite', 'lite', 'быстрые ответы'],
    lite: ['flash-lite', 'lite', 'быстрые ответы'],
    flash: ['flash'],
    fast: ['flash-lite', 'lite', 'быстрые ответы', 'flash'],
  }[m] || [m];

  if (m === 'flash' || m === 'fast') {
    if (btnText.includes('lite') || btnAria.includes('lite')) return false;
    return wordMatch(btnText, 'flash') || wordMatch(btnAria, 'flash');
  }
  return modelKeywords.some(
    (kw) => wordMatch(btnText, kw) || wordMatch(btnAria, kw) || btnText.includes(kw) || btnAria.includes(kw)
  );
}

function readSelectionDom({ previewSrc = null, includePreviews = false } = {}) {
  // Pre-send DOM read (paired with editor maxLength check): requires live browser window + document.
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
  const view = document.defaultView || window;
  const getStyle = (el) => (view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : null);

  const isLayoutRendered = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = getStyle(el);
    if (cs && cs.display === 'none') return false;
    if (cs && cs.display === 'contents') {
      let p = el.parentElement;
      while (p) {
        const pcs = getStyle(p);
        if (!pcs || pcs.display !== 'contents') break;
        p = p.parentElement;
      }
      if (p && typeof p.checkVisibility === 'function' && !p.checkVisibility({ contentVisibilityAuto: true })) {
        return false;
      }
      return true;
    }
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ contentVisibilityAuto: true });
    }
    return el.offsetParent !== null;
  };

  const hasVisibleSubtree = (el) => {
    if (!isLayoutRendered(el)) return false;
    const cs = getStyle(el);
    if (!cs || cs.visibility === 'visible') return true;
    if (typeof el.querySelectorAll === 'function') {
      for (const desc of el.querySelectorAll('*')) {
        if (!isLayoutRendered(desc)) continue;
        const dcs = getStyle(desc);
        if (!dcs || dcs.visibility === 'visible') return true;
      }
    }
    return false;
  };

  const readVisibleControl = (candidates) => {
    for (const el of candidates) {
      if (!hasVisibleSubtree(el)) continue;
      const cs = getStyle(el);
      const rawText = typeof el.innerText === 'string' ? el.innerText.replace(/\s+/g, ' ').trim() : '';
      const rawAria = (!cs || cs.visibility === 'visible') && typeof el.getAttribute === 'function'
        ? String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
        : '';
      if (!rawText && !rawAria) continue;
      return {
        pickerText: rawText || null,
        pickerAria: rawAria || null,
      };
    }
    return null;
  };

  const pickerSelector =
    'button[aria-label*="mode picker" i]:not(bard-sidenav *), button.input-area-switch, button[aria-label*="currently" i]:not(bard-sidenav *), ' +
    'button[aria-label*="режим" i]:not(bard-sidenav *), button[aria-label*="используется" i]:not(bard-sidenav *)';
  let picker = readVisibleControl(Array.from(document.querySelectorAll(pickerSelector)));
  if (!picker) {
    const re = /argon|neon|deeper analysis|hydrogen|flash|flash-lite|\bpro\b|lite|carbon/i;
    const fallbackCandidates = Array.from(document.querySelectorAll('button,[role="button"]')).filter((el) => {
      if (!hasVisibleSubtree(el)) return false;
      const cs = getStyle(el);
      const t = typeof el.innerText === 'string' ? el.innerText : '';
      const a = (!cs || cs.visibility === 'visible') && typeof el.getAttribute === 'function'
        ? (el.getAttribute('aria-label') || '')
        : '';
      return re.test(t + ' ' + a);
    });
    picker = readVisibleControl(fallbackCandidates);
  }

  let tierLabel = null;
  for (const el of document.querySelectorAll('.mavatar-tier-label')) {
    if (!hasVisibleSubtree(el)) continue;
    const t = typeof el.innerText === 'string' ? el.innerText.replace(/\s+/g, ' ').trim() : '';
    if (t) {
      tierLabel = t;
      break;
    }
  }

  let previews = null;
  if (includePreviews && previewSrc) {
    try {
      const previewFn = (0, eval)('(' + previewSrc + ')');
      const count = previewFn({});
      if (typeof count === 'number') previews = count;
    } catch {}
  }

  return {
    pickerFound: Boolean(picker),
    pickerText: picker ? picker.pickerText : null,
    pickerAria: picker ? picker.pickerAria : null,
    tierLabel,
    previews,
  };
}

async function readPickerShownOnPage(page, model) {
  if (!model || !page) return null;
  try {
    if (typeof page.evaluate === 'function') {
      const domRes = await safeEval(page, readSelectionDom, { previewSrc: null, includePreviews: false });
      if (domRes && typeof domRes === 'object' && 'pickerFound' in domRes) {
        if (!domRes.pickerFound) return null;
        return isModelShown(model, domRes.pickerText, domRes.pickerAria);
      }
    }
    const btn = await getPickerButton(page, 500);
    const rawText = btn && typeof btn.innerText === 'function' ? await btn.innerText() : null;
    const rawAria = btn && typeof btn.getAttribute === 'function' ? await btn.getAttribute('aria-label') : null;
    return isModelShown(model, rawText, rawAria);
  } catch {
    return null;
  }
}

async function readSelectionState(page, {
  model = null,
  thinking = null,
  modelStep = 'skipped',
  thinkingStep = 'skipped',
  maskText = null,
  includePreviews = true,
} = {}) {
  let rawPickerText = null;
  let rawPickerAria = null;
  let rawTierLabel = null;
  let previews = null;
  let pickerFound = false;

  const probe = async () => {
    let usedDom = false;
    if (page && typeof page.evaluate === 'function') {
      try {
        const domRes = await safeEval(page, readSelectionDom, {
          previewSrc: includePreviews ? attachmentPreviewState.toString() : null,
          includePreviews: Boolean(includePreviews),
        });
        if (domRes && typeof domRes === 'object' && 'pickerFound' in domRes) {
          usedDom = true;
          pickerFound = Boolean(domRes.pickerFound);
          rawPickerText = domRes.pickerText;
          rawPickerAria = domRes.pickerAria;
          rawTierLabel = domRes.tierLabel;
          previews = includePreviews ? domRes.previews : null;
        }
      } catch {}
    }
    if (!usedDom && page) {
      try {
        const btn = await getPickerButton(page, 400);
        if (btn && typeof btn.innerText === 'function') {
          const t = String((await btn.innerText()) || '').replace(/\s+/g, ' ').trim();
          rawPickerText = t || null;
        }
        if (btn && typeof btn.getAttribute === 'function') {
          const a = await btn.getAttribute('aria-label');
          const normA = a != null ? String(a).replace(/\s+/g, ' ').trim() : '';
          rawPickerAria = normA || null;
        }
        pickerFound = rawPickerText !== null || rawPickerAria !== null;
      } catch {}
    }
  };

  let budgetTimer = null;
  try {
    await Promise.race([
      probe(),
      new Promise((resolve) => {
        budgetTimer = setTimeout(resolve, 1000);
      }),
    ]);
  } catch {} finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }

  const shown = model && pickerFound ? isModelShown(model, rawPickerText, rawPickerAria) : null;

  let pickerText = null;
  let pickerAria = null;
  let tierLabel = null;
  if (typeof maskText === 'function') {
    try {
      pickerText = rawPickerText != null ? maskText(rawPickerText).slice(0, 60) : null;
      pickerAria = rawPickerAria != null ? maskText(rawPickerAria).slice(0, 80) : null;
      tierLabel = rawTierLabel != null ? maskText(rawTierLabel).slice(0, 20) : null;
    } catch {
      pickerText = null;
      pickerAria = null;
      tierLabel = null;
    }
  }

  return {
    model: model ?? null,
    thinking: thinking ?? null,
    modelStep: modelStep ?? 'skipped',
    thinkingStep: thinkingStep ?? 'skipped',
    pickerText,
    pickerAria,
    shown,
    tierLabel,
    previews: includePreviews ? previews : null,
  };
}

async function selectModelAndThinking(page, model, thinking, strict = false, opts = {}) {
  const { requireModelShown = false, onModelNotSelected = null } = opts || {};
  let modelStep = model ? 'error' : 'skipped';
  let thinkingStep = thinking ? 'error' : 'skipped';

  const isMenuOpen = async () => {
    const menu = await safeQuery(page, 'gem-menu[role="menu"]:visible, gem-menu-item[data-mode-id]:visible, [role="menuitem"]:visible');
    return menu !== null;
  };

  const openMenu = async () => {
    if (await isMenuOpen()) return;
    const btn = await getPickerButton(page);
    await btn.click({ timeout: 30_000 });
    await page.waitForSelector('gem-menu-item[data-mode-id]:visible, gem-menu-item:visible, [role="menuitem"]:visible', { timeout: 30_000 });
    await page.waitForTimeout(300);
  };

  if (model) {
    try {
      const btn = await getPickerButton(page);
      const btnText = (await btn.innerText()).trim().toLowerCase();
      const btnAria = ((await btn.getAttribute('aria-label')) || '').toLowerCase();
      const m = model.toLowerCase();
      const modelKeywords = {
        neon: ['neon', 'deeper analysis', 'глубокий анализ', 'argon', 'код и анализ'],
        argon: ['neon', 'deeper analysis', 'глубокий анализ', 'argon', 'код и анализ'],
        carbon: ['carbon', 'code & complex work', 'code and complex work', 'самые сложные задачи'],
        hydrogen: ['hydrogen', 'повседневные дела'],
        pro: ['pro', 'исследования'],
        'flash-lite': ['flash-lite', 'lite', 'быстрые ответы'],
        lite: ['flash-lite', 'lite', 'быстрые ответы'],
        flash: ['flash'],
        fast: ['flash-lite', 'lite', 'быстрые ответы', 'flash'],
      }[m] || [m];

      const alreadySelected = (() => {
        if (m === 'flash' || m === 'fast') {
          if (btnText.includes('lite') || btnAria.includes('lite')) return false;
          return wordMatch(btnText, 'flash') || wordMatch(btnAria, 'flash');
        }
        return modelKeywords.some(
          (kw) => wordMatch(btnText, kw) || wordMatch(btnAria, kw) || btnText.includes(kw) || btnAria.includes(kw)
        );
      })();

      const selectModelFromMenu = async () => {
        await openMenu();
        const items = await safeQueryAll(page, 'gem-menu-item[data-mode-id]:visible, [role="menuitem"]:visible, .mat-mdc-menu-item:visible');
        let clicked = false;
        let blockedStep = null;
        let shownAfterClick = null;
        for (const item of items) {
          const rawText = await item.innerText();
          // Item layout varies: "ModelName" (EN) or "RU description\nVER ModelName"
          // — check every line, not just the first.
          const lines = rawText.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean);
          const hasWord = (w) => lines.some((l) => wordMatch(l, w) || l.includes(w));
          const matches =
            (m === 'lite' || m === 'flash-lite')
              ? hasWord('flash-lite') || hasWord('lite') || hasWord('быстрые ответы')
              : (m === 'flash' || m === 'fast')
                ? hasWord('flash') && !lines.some((l) => l.includes('lite'))
                : modelKeywords.some((kw) => hasWord(kw));

          if (matches) {
            // Check for lock icon before clicking
            const isLocked = await item.evaluate(menuItemHasLockIcon);
            if (isLocked) {
              modelStep = 'locked';
              blockedStep = 'locked';
              if (strict) {
                const err = new ModelUnavailable('model', `${model} locked: paid upgrade required`);
                err.isLocked = true;
                err.lockedModel = m;
                throw err;
              }
              console.warn(`[gemini-driver] Model "${model}" is locked (paid upgrade required).`);
              break;
            }

            const isDisabled = await item.evaluate(
              (el) =>
                el.hasAttribute('disabled') ||
                el.getAttribute('aria-disabled') === 'true' ||
                el.classList.contains('mat-mdc-menu-item-disabled')
            );
            if (isDisabled) {
              modelStep = 'disabled';
              blockedStep = 'disabled';
              const resetMatch = rawText.match(RESET_REGEX_EXTENDED);
              if (strict) {
                throw new ModelUnavailable('model', `${model} rate-limited (${resetMatch ? resetMatch[0] : 'limit reached'})`);
              }
              console.warn(
                `[gemini] Model "${model}" is currently rate-limited (${resetMatch ? resetMatch[0] : 'limit reached'}). Continuing with available model.`
              );
            } else {
              if (strict) await safeEval(page, markVisibleDialogs);
              await item.click({ timeout: 5000 });
              clicked = true;
              modelStep = 'clicked';
              if (strict) {
                // Locked models are clickable: the click opens a paid-upgrade
                // dialog instead of selecting. PLUG-282: a dialog is lock
                // proof only with an explicit plan-change CTA, and only when
                // the model did NOT get selected — a promo popup alongside a
                // successful selection is not a lock.
                await page.waitForTimeout(500);
                shownAfterClick = await readPickerShownOnPage(page, model);
                const selectedNow = shownAfterClick === true;
                const upsell = selectedNow ? false : await safeEval(page, upsellDialogConfirmsLock);
                if (upsell) {
                  modelStep = 'locked';
                  const err = new ModelUnavailable('model', `${model} locked: paid upgrade required`);
                  err.isLocked = true;
                  err.lockedModel = m;
                  throw err;
                }
              }
            }
            break;
          }
        }
        if (!clicked) {
          if (!blockedStep) {
            if (strict && !items.length) {
              modelStep = 'error';
              // r38: an empty or unopened list is not proof the model is missing.
              throw new Error(`model picker list is empty (${model})`);
            }
            modelStep = 'not-found';
            if (strict) {
              // provider-argon §3.4 r38: the open, non-empty picker has no item
              // for this model — the server cools the model, not the account.
              const err = new ModelUnavailable('model', `${model} not in picker`);
              err.modelMissing = true;
              err.missingModel = m;
              throw err;
            }
          }
          await page.keyboard.press('Escape').catch(() => {});
        }
        await page.waitForTimeout(400);
        return shownAfterClick;
      };

      let shownAfterFirst = null;
      if (alreadySelected) {
        modelStep = 'already';
        if (strict && requireModelShown) {
          shownAfterFirst = await readPickerShownOnPage(page, model);
          if (shownAfterFirst === false) {
            const upsell = await safeEval(page, upsellDialogConfirmsLock);
            if (upsell) {
              modelStep = 'locked';
              const err = new ModelUnavailable('model', `${model} locked: paid upgrade required`);
              err.isLocked = true;
              err.lockedModel = m;
              throw err;
            }
          }
        }
      } else {
        shownAfterFirst = await selectModelFromMenu();
      }

      if (strict && requireModelShown && shownAfterFirst === false) {
        const shownAfterRetry = await selectModelFromMenu();
        const verifiedAfterRetry = shownAfterRetry !== null
          ? shownAfterRetry
          : await readPickerShownOnPage(page, model);
        if (verifiedAfterRetry === false) {
          if (typeof onModelNotSelected === 'function') {
            await onModelNotSelected({ modelStep, thinkingStep });
          }
          const err = new Error('model not selected');
          err.code = 'WEB_GEMINI_MODEL_NOT_SELECTED';
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof ModelUnavailable || err?.code === 'WEB_GEMINI_MODEL_NOT_SELECTED') throw err;
      modelStep = 'error';
      if (strict) {
        // PLUG-286: selector/timeout/navigation failures are NOT DOM proof
        // the model is missing — rethrow as-is so the pool sees a transient
        // error instead of parking the account 6h as model-unavailable.
        throw err;
      }
      console.warn(`[gemini-driver] Failed to select model "${model}":`, err.message);
      await page.keyboard.press('Escape').catch(() => {});
    }
  }

  if (thinking) {
    try {
      const thinkingAliases = {
        low: ['low', 'низкий'],
        medium: ['medium', 'средний'],
        high: ['high', 'высокий']
      };
      const btn = await getPickerButton(page);
      const btnText = (await btn.innerText()).trim();
      const btnAria = (await btn.getAttribute('aria-label')) || '';
      const targetThinking = thinking.toLowerCase();
      const wanted = thinkingAliases[targetThinking] || [targetThinking];
      const alreadySelected = wanted.some(
        (w) => wordMatch(btnText, w) || wordMatch(btnAria, w)
      );

      if (alreadySelected) {
        thinkingStep = 'already';
      } else {
        await openMenu();

        // Expand Thinking level submenu
        const thinkingTrigger = await safeQuery(page,
          '[value="thinking_level"], [role="menuitem"]:has-text("Thinking level"), gem-menu-item:has-text("Thinking level"), gem-menu-item:has-text("Уровень рассуждений"), [role="menuitem"]:has-text("Уровень рассуждений")'
        );
        if (thinkingTrigger) {
          await thinkingTrigger.hover({ timeout: 30_000 });
          await page.waitForTimeout(300);
          const expanded = await thinkingTrigger.getAttribute('aria-expanded');
          if (expanded !== 'true') {
            // Overlay backdrop can transiently cover the trigger while the
            // menu animates — retry short clicks instead of one 30s stall.
            let trigClicked = false;
            for (let a = 0; a < 3 && !trigClicked; a++) {
              try {
                await thinkingTrigger.click({ timeout: 5000 });
                trigClicked = true;
              } catch {
                await page.waitForTimeout(700);
                try { await thinkingTrigger.click({ timeout: 2000, force: true }); trigClicked = true; } catch {}
              }
            }
            if (!trigClicked) console.warn('[gemini-driver] Thinking trigger click blocked by overlay.');
            await page.waitForTimeout(300);
          }

          const submenuId = await thinkingTrigger.getAttribute('aria-controls');
          const subSelector = submenuId
            ? `#${submenuId} gem-menu-item, #${submenuId} [role="menuitem"], .submenu-container gem-menu-item, .submenu-container [role="menuitem"]`
            : `.submenu-container gem-menu-item, [role="menuitem"]`;

          const items = await safeQueryAll(page, subSelector);
          let clicked = false;
          let disabledMatched = false;
          for (const item of items) {
            const rawText = (await item.innerText()).trim();
            const text = rawText.toLowerCase();
            const matches = wanted.some(
              (w) => wordMatch(text, w) || text.startsWith(w)
            );
            if (!/thinking level|рассужден/i.test(rawText.split('\n')[0]) && matches) {
              const isDisabled = await item.evaluate(
                (el) =>
                  el.hasAttribute('disabled') ||
                  el.getAttribute('aria-disabled') === 'true' ||
                  el.classList.contains('mat-mdc-menu-item-disabled')
              );
              if (isDisabled) {
                thinkingStep = 'disabled';
                disabledMatched = true;
                const resetMatch = rawText.match(RESET_REGEX_EXTENDED);
                if (strict) {
                  throw new ModelUnavailable(
                    'thinking',
                    `${thinking} thinking level is rate-limited (${resetMatch ? resetMatch[0] : 'temporarily unavailable'})`
                  );
                }
                console.warn(
                  `[gemini] Thinking level "${thinking}" is currently rate-limited (${resetMatch ? resetMatch[0] : 'limit reached'}). Continuing with available level.`
                );
              } else {
                await item.click({ timeout: 5000 });
                clicked = true;
                thinkingStep = 'clicked';
              }
              break;
            }
          }

          if (!clicked && !disabledMatched) {
            thinkingStep = 'not-found';
            if (strict) throw new ModelUnavailable('thinking', `${thinking} level not found`);
            console.warn(`[gemini-driver] Thinking option "${thinking}" not found in menu.`);
          }
          await page.waitForTimeout(300);
        } else {
          thinkingStep = 'not-found';
          if (strict) throw new ModelUnavailable('thinking', 'level trigger not in menu');
          console.warn('[gemini-driver] Thinking level trigger item not found in menu.');
        }

        if (await isMenuOpen()) {
          await page.keyboard.press('Escape').catch(() => {});
        }
      }
    } catch (err) {
      if (err instanceof ModelUnavailable) throw err;
      thinkingStep = 'error';
      if (strict) {
        // PLUG-286: same as model selection — timeouts/navigation stay
        // transient; ModelUnavailable is only thrown on DOM-proven absence.
        throw err;
      }
      console.warn(`[gemini-driver] Failed to select thinking level "${thinking}":`, err.message);
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  return { modelStep, thinkingStep };
}

async function isElementHandleActive(handle) {
  if (!handle) return false;
  try {
    if (typeof handle.isDisabled === 'function') {
      const disabled = await handle.isDisabled().catch(() => false);
      if (disabled) return false;
    }
    const [disabledAttr, ariaDisabled] = await Promise.all([
      typeof handle.getAttribute === 'function'
        ? Promise.resolve(handle.getAttribute('disabled')).catch(() => null)
        : Promise.resolve(null),
      typeof handle.getAttribute === 'function'
        ? Promise.resolve(handle.getAttribute('aria-disabled')).catch(() => null)
        : Promise.resolve(null),
    ]);
    const isDisabled = Boolean(handle.disabled) || disabledAttr !== null;
    const isAriaDisabled = ariaDisabled === 'true';
    return !isDisabled && !isAriaDisabled;
  } catch {
    return false;
  }
}

async function findActiveStopHandle(page, selector, retries = 3) {
  if (!page) return null;
  let handles = [];
  try {
    handles = await safeQueryAll(page, selector, retries);
  } catch (err) {
    if (!isContextDestroyed(err)) throw err;
  }
  if (Array.isArray(handles) && handles.length > 0) {
    for (const h of handles) {
      if (await isElementHandleActive(h)) return h;
    }
  }
  const single = await safeQuery(page, selector, retries);
  if (single && (await isElementHandleActive(single))) {
    return single;
  }
  return null;
}

function withTimeout(promise, ms, fallbackValue = null) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// PLUG-381 (r42): a CDP/eval call must never outlive its caller's budget —
// a hung evaluate otherwise waits past the session cap forever (audit: a
// stuck Stop query at the turn loop, a stuck scan in collectGeneratedFiles).
// `call` is a thunk: it is not invoked at all when the budget is already
// gone, so no evaluate starts after the cap. Resolves GEN_BUDGET_EXHAUSTED
// on exhaustion; callers unwind to the shared cap path
// (collectStallEvidence('cap') → WEB_GEMINI_STREAM_TIMEOUT).
const GEN_BUDGET_EXHAUSTED = Symbol('GEN_BUDGET_EXHAUSTED');

function withinBudget(call, remainingMs) {
  if (typeof call !== 'function' || !Number.isFinite(remainingMs) || remainingMs <= 0) {
    return Promise.resolve(GEN_BUDGET_EXHAUSTED);
  }
  return withTimeout(Promise.resolve().then(call), remainingMs, GEN_BUDGET_EXHAUSTED);
}

async function stopGeneration(page, timeoutMs = 2000, knownBtn = null) {
  if (!page) return;
  const deadline = Date.now() + timeoutMs;
  try {
    if (knownBtn && typeof knownBtn.click === 'function') {
      try {
        await knownBtn.click({ timeout: Math.max(200, deadline - Date.now()) });
        return;
      } catch {
        // knownBtn was detached or failed — fall through and search for fresh stop button
      }
    }

    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 50) break;
      const stopBtn = await withTimeout(
        findActiveStopHandle(page, STOP_BUTTON_SELECTOR, 0),
        Math.max(100, remaining),
        null
      ).catch(() => null);
      if (stopBtn) {
        try {
          await stopBtn.click({ timeout: Math.max(100, deadline - Date.now()) });
          return;
        } catch {
          // click failed (detached or error), retry within remaining deadline
          continue;
        }
      }
      break;
    }

    const remaining = deadline - Date.now();
    if (remaining > 100) {
      await withTimeout(
        safeEval(
          page,
          ({ stopBtnSelector }) => {
            const list = document.querySelectorAll ? document.querySelectorAll(stopBtnSelector) : (document.querySelector ? [document.querySelector(stopBtnSelector)].filter(Boolean) : []);
            for (const el of list) {
              if (!el.disabled && (!el.getAttribute || (el.getAttribute('disabled') === null && el.getAttribute('aria-disabled') !== 'true'))) {
                try {
                  if (typeof el.click === 'function') {
                    el.click();
                    return;
                  }
                } catch {}
              }
            }
          },
          { stopBtnSelector: STOP_BUTTON_SELECTOR, fnSrc: findTurnTarget.toString() }
        ),
        remaining,
        null
      ).catch(() => {});
    }
  } catch {}
}

function parentOf(el) {
  return el ? el.parentElement || el.parentNode || el.parent || null : null;
}

function findTurnTarget(doc, idx, promptPrefix) {
  const queries = doc.querySelectorAll('user-query');
  if (queries.length === 0) return null;
  const lastQuery = queries[queries.length - 1];
  if (!lastQuery) return null;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  if (promptPrefix && !norm(lastQuery.innerText).includes(norm(promptPrefix).slice(0, 40))) {
    return null;
  }
  const responses = doc.querySelectorAll('model-response');
  let target = responses[idx] || null;
  // Early thinking/search phase: <model-response> is not rendered yet — the
  // last <pending-response> after lastQuery becomes the temporary target.
  if (!target) {
    const pending = doc.querySelectorAll('pending-response');
    target = pending[pending.length - 1] || null;
  }
  if (!target) return null;
  const NodeObj = typeof Node !== 'undefined' ? Node : { DOCUMENT_POSITION_FOLLOWING: 4 };
  if (!(lastQuery.compareDocumentPosition(target) & NodeObj.DOCUMENT_POSITION_FOLLOWING)) {
    return null;
  }
  return target;
}

const STOP_BUTTON_SELECTOR = [
  'button[aria-label*="Stop" i]:not(bard-sidenav *)',
  'button[aria-label*="Остановить" i]:not(bard-sidenav *)',
  'button[aria-label*="Прекратить" i]:not(bard-sidenav *)',
  'button[data-test-id="stop-button"]',
  'button[data-test-id*="stop" i]',
  '.stop-button',
].join(', ');

const BUSY_INDICATOR_SELECTOR = [
  '[aria-busy="true"]',
  'mat-spinner',
  'mat-progress-bar',
  '[role="progressbar"]',
  '.spinner',
  '.loading-spinner',
  '.mat-mdc-progress-spinner',
  '.mat-mdc-progress-bar',
  '[data-test-id*="spinner" i]',
  '[data-test-id*="loader" i]',
  '[data-test-id*="loading" i]',
  '.shimmer',
  '[class*="shimmer" i]',
  'sparkle-animation',
  '[class*="sparkle-anim" i]',
  '.animated-sparkle',
  '.loading-dots',
  '[class*="loading-dot" i]',
  'thinking-indicator',
  '.thinking-indicator',
  '[data-test-id*="thinking-indicator" i]',
  '[class*="thinking-spinner" i]',
  '[class*="thinking-process-spinner" i]',
].join(', ');

const ACTION_BUTTONS_SELECTOR = [
  'response-feedback',
  '.response-feedback',
  '.actions-container',
  '.luminous-actions-container',
  'message-actions',
  '[data-test-id="response-actions"]',
  '[data-test-id="message-actions"]',
  'button[aria-label*="Copy" i]:not(bard-sidenav *)',
  'button[aria-label*="Копировать" i]:not(bard-sidenav *)',
  'button[data-test-id="copy-button"]',
  'button[data-test-id*="copy" i]',
  'button[aria-label*="Good response" i]:not(bard-sidenav *)',
  'button[aria-label*="Хороший ответ" i]:not(bard-sidenav *)',
  'button[aria-label*="Thumbs up" i]:not(bard-sidenav *)',
  'button[aria-label*="Нравится" i]:not(bard-sidenav *)',
  'button[data-test-id*="thumb" i]',
  'button[data-test-id*="like" i]',
  'button[aria-label*="Bad response" i]:not(bard-sidenav *)',
  'button[aria-label*="Плохой ответ" i]:not(bard-sidenav *)',
  'button[aria-label*="Share" i]:not(bard-sidenav *)',
  'button[aria-label*="Поделиться" i]:not(bard-sidenav *)',
].join(', ');

function candidateId(c) {
  if (!c) return '';
  if (c.kind === 'link' && c.href) return `link:${c.href}`;
  if (c.cardId) {
    const sub = c.nodeUid ? `:uid:${c.nodeUid}` : '';
    return `${c.kind || 'click'}:card:${c.cardId}${sub}`;
  }
  if (c.nodeUid) return `${c.kind || 'click'}:uid:${c.nodeUid}`;
  return `${c.kind || 'click'}:${(c.name || '').trim()}:${c.href || ''}:${Boolean(c.canClick)}`;
}

function candidateSignature(c) {
  if (!c) return '';
  const idPart = c.cardId
    ? `card:${c.cardId}${c.nodeUid ? `:uid:${c.nodeUid}` : ''}`
    : (c.nodeUid ? `uid:${c.nodeUid}` : '');
  return `${c.kind}:${idPart}:${c.nodeUid ? '' : (c.name || '').trim()}:${c.href || ''}:${Boolean(c.canClick)}`;
}

function candidatesSignature(cands) {
  if (!Array.isArray(cands) || !cands.length) return '';
  return cands.map(candidateSignature).sort().join('|');
}

const MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR = [
  'thinking-overlay',
  '.thinking-container',
  '.animated-thinking-content',
  '.tool-status',
  '[role="status"]',
  '.status-container',
  '.gpi-static-text-loader',
].join(', ');

function extractMessageContentAnswerText(root, statusSelector) {
  if (!root) return '';
  const selector = statusSelector ||
    (typeof MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR !== 'undefined' ? MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR : '');
  if (!selector) return '';

  const isElement = (node) => Boolean(node && (node.nodeType === 1 || (!node.nodeType && node.tagName)));
  const isText = (node) => Boolean(node && node.nodeType === 3);
  const attr = (el, name) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
  const classList = (el) => String(attr(el, 'class') || '').toLowerCase().split(/\s+/).filter(Boolean);

  const matchesSimple = (el, simple) => {
    if (!isElement(el) || !simple) return false;
    if (simple.startsWith('.')) {
      return classList(el).includes(simple.slice(1).toLowerCase());
    }
    const attrMatch = simple.match(/^([a-z0-9_-]+)?\[([^\]]+)\]$/i);
    if (attrMatch) {
      const wantTag = attrMatch[1];
      if (wantTag && String(el.tagName || '').toLowerCase() !== wantTag.toLowerCase()) return false;
      const expr = attrMatch[2].replace(/\s+i$/, '');
      const eq = expr.indexOf('=');
      if (eq < 0) return attr(el, expr.trim()) !== null;
      const name = expr.slice(0, eq).trim();
      const want = expr.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      return attr(el, name) === want;
    }
    return String(el.tagName || '').toLowerCase() === simple.toLowerCase();
  };
  const matchesService = (el) => {
    if (!isElement(el)) return false;
    if (typeof el.matches === 'function') {
      try {
        return Boolean(el.matches(selector));
      } catch {}
    }
    return selector.split(',').some((part) => matchesSimple(el, part.trim()));
  };

  const elementChildrenOf = (node) => {
    const list = node && node.children;
    if (!list) return [];
    try {
      return Array.from(list);
    } catch {
      const out = [];
      for (let i = 0; i < list.length; i++) out.push(list[i]);
      return out;
    }
  };
  const childNodesOf = (node) => {
    const list = node && node.childNodes;
    if (list && list.length) {
      try {
        return Array.from(list);
      } catch {
        const out = [];
        for (let i = 0; i < list.length; i++) out.push(list[i]);
        return out;
      }
    }
    return elementChildrenOf(node);
  };
  const serviceCache = new Map();
  const hasService = (el) => {
    if (!isElement(el)) return false;
    if (serviceCache.has(el)) return serviceCache.get(el);
    const ownServiceText = matchesService(el) && visibleText(el).trim().length > 0;
    const result = ownServiceText || elementChildrenOf(el).some((child) => hasService(child));
    serviceCache.set(el, result);
    return result;
  };
  const visibleText = (el) => {
    const inner = typeof el.innerText === 'string' ? el.innerText : '';
    if (inner || (typeof window !== 'undefined' && el.nodeType === 1)) return inner;
    return typeof el.textContent === 'string' ? el.textContent : '';
  };
  const blockLike = (el) => {
    if (!isElement(el)) return false;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'br') return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && el.nodeType === 1) {
      try {
        const display = String(window.getComputedStyle(el).display || '');
        if (/^(block|flow-root|flex|grid|list-item|table(?:-row|-cell|-header-group|-footer-group)?)/.test(display)) return true;
        if (/^inline/.test(display)) return false;
      } catch {}
    }
    return /^(address|article|aside|blockquote|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)$/.test(tag);
  };
  const finish = (text) => {
    const normalized = String(text)
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+/, '')
      .replace(/\n+$/, '');
    return normalized.trim().length ? normalized : '';
  };

  if (!hasService(root)) {
    return visibleText(root);
  }

  const blockBreaks = (el) => {
    if (!blockLike(el)) return 0;
    const tag = String(el.tagName || '').toLowerCase();
    return /^(article|aside|blockquote|details|dl|fieldset|figcaption|figure|footer|form|h[1-6]|header|main|nav|ol|p|pre|section|table|ul)$/.test(tag) ? 2 : 1;
  };
  const ensureTrailingBreaks = (out, count) => {
    let present = 0;
    for (let i = out.length - 1; i >= 0 && out[i] === '\n' && present < count; i--) present++;
    while (present < count) {
      out += '\n';
      present++;
    }
    return out;
  };
  const appendPiece = (out, piece, el) => {
    if (!piece) return out;
    const breaks = blockBreaks(el);
    if (breaks && out) out = ensureTrailingBreaks(out, breaks);
    out += piece;
    if (breaks) out = ensureTrailingBreaks(out, breaks);
    return out;
  };
  const collect = (node) => {
    if (!node) return '';
    if (isText(node)) return node.nodeValue || node.textContent || '';
    if (!isElement(node) || matchesService(node)) return '';
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'br') return '\n';
    if (!hasService(node)) return visibleText(node);
    let out = '';
    for (const child of childNodesOf(node)) {
      if (isText(child)) {
        out += child.nodeValue || child.textContent || '';
        continue;
      }
      if (!isElement(child) || matchesService(child)) continue;
      const piece = collect(child);
      out = appendPiece(out, piece, child);
    }
    return out;
  };

  let out = '';
  for (const child of childNodesOf(root)) {
    if (isText(child)) {
      out += child.nodeValue || child.textContent || '';
      continue;
    }
    if (!isElement(child) || matchesService(child)) continue;
    const piece = collect(child);
    out = appendPiece(out, piece, child);
  }
  return finish(out);
}

function parsePositiveMs(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function modelEnvSuffix(model) {
  if (!model || typeof model !== 'string') return null;
  const m = model.trim().toLowerCase();
  if (!m) return null;
  if (m === 'carbon' || m.includes('carbon')) return 'CARBON';
  if (m === 'neon' || m === 'argon' || m.includes('neon') || m.includes('argon')) return 'NEON';
  if (m === 'hydrogen' || m.includes('hydrogen')) return 'HYDROGEN';
  if (m === 'flash-lite' || m === 'fast' || m === 'flash' || m === 'lite' || m.includes('flash-lite') || m.includes('flash')) return 'FLASH_LITE';
  if (m === 'pro' || m.includes('pro')) return 'PRO';
  return m.toUpperCase().replace(/-/g, '_');
}

function resolveStallThresholds({
  stallMs = null,
  generatingStallMs = null,
  generatingFlipCapMs = null,
  model = null,
  thinking = null,
  env = process.env,
} = {}) {
  const isHighThinking = String(thinking || '').trim().toLowerCase() === 'high';
  const explicitStallMs = parsePositiveMs(stallMs);
  let STALL_MS;
  if (explicitStallMs !== null) {
    STALL_MS = explicitStallMs;
  } else {
    const envStall = parsePositiveMs(env.WEB_GEMINI_STALL_MS || env.ARGON_STALL_MS);
    const baseStall = envStall !== null ? envStall : 120_000;
    STALL_MS = isHighThinking ? Math.max(baseStall, 600_000) : baseStall;
  }

  const explicitGenStallMs = parsePositiveMs(generatingStallMs);
  let GENERATING_STALL_MS;
  if (explicitGenStallMs !== null) {
    GENERATING_STALL_MS = explicitGenStallMs;
  } else if (explicitStallMs !== null) {
    GENERATING_STALL_MS = explicitStallMs;
  } else {
    const suffix = modelEnvSuffix(model);
    const envModelGenStall = suffix ? parsePositiveMs(env[`WEB_GEMINI_GENERATING_STALL_MS_${suffix}`]) : null;
    const envGenStall = parsePositiveMs(env.WEB_GEMINI_GENERATING_STALL_MS);
    const rawGenStall = envModelGenStall ?? envGenStall ?? 300_000;
    GENERATING_STALL_MS = Math.max(rawGenStall, STALL_MS);
  }

  const explicitFlipCapMs = parsePositiveMs(generatingFlipCapMs);
  let GENERATING_FLIP_CAP_MS;
  if (explicitFlipCapMs !== null) {
    GENERATING_FLIP_CAP_MS = explicitFlipCapMs;
  } else {
    const envFlipCap = parsePositiveMs(env.WEB_GEMINI_GENERATING_FLIP_CAP_MS);
    const rawFlipCap = envFlipCap ?? (2 * GENERATING_STALL_MS);
    GENERATING_FLIP_CAP_MS = Math.max(rawFlipCap, GENERATING_STALL_MS + STALL_MS);
  }

  return { STALL_MS, GENERATING_STALL_MS, GENERATING_FLIP_CAP_MS };
}

function buildTargetOutline(doc, idx, promptPrefix) {
  if (!doc) return null;
  const findFn =
    (typeof window !== 'undefined' && (window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget)) ||
    (typeof findTurnTarget !== 'undefined' ? findTurnTarget : null);
  const target = typeof findFn === 'function' ? findFn(doc, idx, promptPrefix) : null;
  const userQueries = doc.querySelectorAll ? Array.from(doc.querySelectorAll('user-query')) : [];
  const lastQuery = userQueries.length ? userQueries[userQueries.length - 1] : null;
  if (!lastQuery && !target) return null;

  const roots = [];
  if (lastQuery) {
    if ('nextElementSibling' in lastQuery) {
      for (let sib = lastQuery.nextElementSibling; sib; sib = sib.nextElementSibling) {
        roots.push(sib);
      }
    } else {
      const parent = lastQuery.parentElement || lastQuery.parentNode || lastQuery.parent || null;
      const siblings = parent && parent.children ? Array.from(parent.children) : [];
      const qIdx = siblings.indexOf(lastQuery);
      if (qIdx !== -1) {
        for (let i = qIdx + 1; i < siblings.length; i++) {
          roots.push(siblings[i]);
        }
      }
    }
  }
  if (target) roots.push(target);

  const MAX_THOUGHTS = 20;
  const MAX_OUTSIDE = 40;
  const MAX_CHARS = 3000;
  let thoughtsCount = 0;
  let outsideCount = 0;
  let truncated = false;
  const visited = new Set();
  const lines = [];

  const formatEl = (el, depth) => {
    const tag = String(el.tagName || '').toLowerCase();
    const rawCls = el.getAttribute
      ? (el.getAttribute('class') || '')
      : (typeof el.className === 'string' ? el.className : '');
    const classes = String(rawCls).trim().split(/\s+/).filter(Boolean);
    return `${depth}:${tag}${classes.length ? '.' + classes.join('.') : ''}`;
  };

  const walk = (el, depth, inThoughts) => {
    if (!el || (el.nodeType && el.nodeType !== 1)) return;
    if (visited.has(el)) return;
    const tag = String(el.tagName || '').toLowerCase();
    if (inThoughts) {
      if (thoughtsCount >= MAX_THOUGHTS) {
        truncated = true;
        return;
      }
      thoughtsCount += 1;
    } else {
      if (outsideCount >= MAX_OUTSIDE) {
        truncated = true;
        return;
      }
      outsideCount += 1;
    }
    visited.add(el);
    lines.push(formatEl(el, depth));
    if (tag === 'message-content') return;
    const nextInThoughts = inThoughts || tag === 'model-thoughts';
    const kids = el.children || [];
    for (let i = 0; i < kids.length; i++) {
      walk(kids[i], depth + 1, nextInThoughts);
    }
  };

  for (const r of roots) {
    walk(r, 0, false);
  }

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
  if (truncated || charTruncated) {
    kept.push('…');
  }
  return kept.join('\n');
}

function checkTurnStatus(doc, idx, promptPrefix, opts) {
  const parentOf = (el) => (el ? el.parentElement || el.parentNode || el.parent || null : null);
  const isInsideThoughts = (el) => {
    if (!el) return false;
    if (el.closest) {
      try {
        if (el.closest('model-thoughts')) return true;
      } catch {}
    }
    for (let p = el; p; p = parentOf(p)) {
      if ((p.tagName || '').toLowerCase() === 'model-thoughts') return true;
    }
    return false;
  };

  if (!doc) {
    return {
      targetFound: false,
      hasStopButton: false,
      isBusyOrThinking: false,
      hasFinishedContent: false,
      hasActionButtons: false,
      hasActiveThinkingOrTool: false,
      statusText: null,
      childCount: 0,
      contentChildCount: 0,
      targetTextLength: 0,
      currentText: null,
    };
  }

  const findFn =
    (typeof window !== 'undefined' && (window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget)) ||
    (typeof findTurnTarget !== 'undefined' ? findTurnTarget : null);
  const target = typeof findFn === 'function' ? findFn(doc, idx, promptPrefix) : null;

  const stopBtnSelector = [
    'button[aria-label*="Stop" i]:not(bard-sidenav *)',
    'button[aria-label*="Остановить" i]:not(bard-sidenav *)',
    'button[aria-label*="Прекратить" i]:not(bard-sidenav *)',
    'button[data-test-id="stop-button"]',
    'button[data-test-id*="stop" i]',
    '.stop-button',
  ].join(', ');
  let stopEls = doc.querySelectorAll ? doc.querySelectorAll(stopBtnSelector) : [];
  if ((!stopEls || stopEls.length === 0) && doc.querySelector) {
    const single = doc.querySelector(stopBtnSelector);
    if (single) stopEls = [single];
  }
  let hasStopButton = false;
  for (const el of stopEls) {
    if (!el.disabled && (!el.getAttribute || (el.getAttribute('disabled') === null && el.getAttribute('aria-disabled') !== 'true'))) {
      hasStopButton = true;
      break;
    }
  }

  const busySelector = [
    '[aria-busy="true"]',
    'mat-spinner',
    'mat-progress-bar',
    '[role="progressbar"]',
    '.spinner',
    '.loading-spinner',
    '.mat-mdc-progress-spinner',
    '.mat-mdc-progress-bar',
    '[data-test-id*="spinner" i]',
    '[data-test-id*="loader" i]',
    '[data-test-id*="loading" i]',
    '.shimmer',
    '[class*="shimmer" i]',
    'sparkle-animation',
    '[class*="sparkle-anim" i]',
    '.animated-sparkle',
    '.loading-dots',
    '[class*="loading-dot" i]',
    'thinking-indicator',
    '.thinking-indicator',
    '[data-test-id*="thinking-indicator" i]',
    '[class*="thinking-spinner" i]',
    '[class*="thinking-process-spinner" i]',
  ].join(', ');

  let isBusyOrThinking = false;
  if (target) {
    if (target.getAttribute('aria-busy') === 'true') {
      isBusyOrThinking = true;
    } else if (target.querySelectorAll) {
      const busyEls = Array.from(target.querySelectorAll(busySelector));
      const nonThoughtBusy = busyEls.filter((el) => !isInsideThoughts(el));
      if (nonThoughtBusy.length > 0) isBusyOrThinking = true;
    } else if (target.querySelector && target.querySelector(busySelector) !== null) {
      const el = target.querySelector(busySelector);
      if (!isInsideThoughts(el)) isBusyOrThinking = true;
    }
  }
  if (target && !isBusyOrThinking && doc.querySelectorAll) {
    const globalBusyList = Array.from(doc.querySelectorAll(
      '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
    ));
    if (globalBusyList.some((el) => !isInsideThoughts(el))) {
      isBusyOrThinking = true;
    }
  } else if (target && !isBusyOrThinking && doc.querySelector) {
    const el = doc.querySelector(
      '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
    );
    if (el && !isInsideThoughts(el)) isBusyOrThinking = true;
  }

  let currentText = null;
  let hasFinishedContent = false;
  let hasActionButtons = false;
  const statusSelector =
    (opts && opts.statusSelector) ||
    (typeof window !== 'undefined' && window.__webGeminiMessageContentServiceStatusSelector) ||
    (typeof MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR !== 'undefined' ? MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR : '');
  const extractMcText =
    (typeof window !== 'undefined' && window.__webGeminiExtractMessageContentAnswerText) ||
    (typeof extractMessageContentAnswerText !== 'undefined' ? extractMessageContentAnswerText : null);

  const getTextExcludingThoughts = (root) => {
    if (!root) return '';
    function collect(node) {
      if (!node) return '';
      if (node.nodeType === 3) {
        return node.nodeValue || '';
      }
      if (node.nodeType === 1 || node === root || !node.nodeType) {
        const tag = (node.tagName || '').toLowerCase();
        if (tag === 'model-thoughts') return '';
        let text = '';
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i++) {
          text += collect(children[i]);
        }
        return text;
      }
      return '';
    }
    const res = collect(root);
    if (!res && (!root.childNodes || root.childNodes.length === 0) && (!root.querySelector || !root.querySelector('model-thoughts')) && root.innerText) {
      return root.innerText;
    }
    return res;
  };

  if (target) {
    const mc = target.querySelector('message-content');
    const mcText = mc
      ? (extractMcText ? extractMcText(mc, statusSelector) : '')
      : null;
    if (mc) {
      currentText = { src: 'mc', text: mcText || '' };
    } else {
      currentText = { src: 'raw', text: getTextExcludingThoughts(target) };
    }

    const hasText = mc ? (mcText || '').trim().length > 0 : false;
    const hasImg =
      target.querySelector(
        'generated-image, img.generated-image, message-content img, .image-container img[src*="googleusercontent"], .image-container img[src*="blob:"], .image-container img[src*="data:image"]'
      ) !== null;
    // PLUG-411 / PLUG-413: a generated file (file card / download button in the
    // target) is finished content as well as text or image — one hasFinishedContent
    // predicate feeds both the turn-completion check (§4.2) and the stall window
    // (§2.3): an answer that is only a generated file must not open a stall window.
    // Один фильтр кандидатов с основной и финальной пробами (§4.2 «те же
    // селекторы, что у collectGeneratedFiles», §4.5): файл засчитывается
    // готовым ответом ровно тогда, когда его взял бы сканер в текущем режиме
    // сбора — иначе основная проба закрывала окно стола по кнопке, которую
    // сканер пропускал, а postCheck гонял опрос до потолка (аудит PLUG-381).
    let hasGeneratedFile = false;
    try {
      const scanFn =
        (typeof window !== 'undefined' && (window.__webGeminiFindGeneratedFileCandidates || window.__argonFindGeneratedFileCandidates)) ||
        (typeof findGeneratedFileCandidates !== 'undefined' ? findGeneratedFileCandidates : null);
      hasGeneratedFile = Boolean(
        scanFn && scanFn(target, { detectOnly: Boolean(opts && opts.detectOnly), tagAttr: false }).length
      );
    } catch {
      hasGeneratedFile = false;
    }
    hasFinishedContent = hasText || hasImg || hasGeneratedFile;

    const actionSelector = [
      'response-feedback',
      '.response-feedback',
      '.actions-container',
      '.luminous-actions-container',
      'message-actions',
      '[data-test-id="response-actions"]',
      '[data-test-id="message-actions"]',
      'button[aria-label*="Copy" i]:not(bard-sidenav *)',
      'button[aria-label*="Копировать" i]:not(bard-sidenav *)',
      'button[data-test-id="copy-button"]',
      'button[data-test-id*="copy" i]',
      'button[aria-label*="Good response" i]:not(bard-sidenav *)',
      'button[aria-label*="Хороший ответ" i]:not(bard-sidenav *)',
      'button[aria-label*="Thumbs up" i]:not(bard-sidenav *)',
      'button[aria-label*="Нравится" i]:not(bard-sidenav *)',
      'button[data-test-id*="thumb" i]',
      'button[data-test-id*="like" i]',
      'button[aria-label*="Bad response" i]:not(bard-sidenav *)',
      'button[aria-label*="Плохой ответ" i]:not(bard-sidenav *)',
      'button[aria-label*="Share" i]:not(bard-sidenav *)',
      'button[aria-label*="Поделиться" i]:not(bard-sidenav *)',
    ].join(', ');
    hasActionButtons = target.querySelector(actionSelector) !== null;
  }

  // PLUG-407: active thinking/tool indicators inside the turn target are a
  // liveness signal while the stop button is visible. Plain busy spinners
  // (busySelector) stay out of this — they only feed isBusyOrThinking.
  // message-content and model-thoughts subtrees are strictly excluded.
  let hasActiveThinkingOrTool = false;
  let statusText = null;
  const statusPhrases = [
    'Searching the web',
    'Ищу в интернете',
    'Поиск в интернете',
    'Thinking...',
    'Думаю...',
  ];
  const normStatus = (s) => (s || '').replace(/…/g, '...').replace(/\s+/g, ' ').trim();
  const insideContentOrThoughts = (el) => {
    for (let p = el; p; p = parentOf(p)) {
      const tag = (p.tagName || '').toLowerCase();
      if (tag === 'message-content' || tag === 'model-thoughts') return true;
    }
    return false;
  };
  if (target) {
    const statusEls = Array.from(target.querySelectorAll(statusSelector)).filter(
      (el) => !insideContentOrThoughts(el)
    );
    const statusTexts = statusEls
      .map((el) => normStatus(el.innerText))
      .filter((t) => t.length > 0);
    statusText = statusTexts.length ? statusTexts.join(' ') : null;

    // Presence counts as progress only before the answer stream starts
    // (hasFinishedContent === false); afterwards progress is text growth /
    // domSig changes only.
    if (!hasFinishedContent) {
      for (const el of statusEls) {
        const cls = (el.getAttribute('class') || '').toLowerCase().split(/\s+/);
        const isAnimated = cls.includes('animated-thinking-content');
        const isToolStatus = cls.includes('tool-status');
        if (!isAnimated && !isToolStatus) continue;
        const text = normStatus(el.innerText);
        if (!text) continue;
        if (isAnimated || statusPhrases.some((p) => text.includes(normStatus(p)))) {
          hasActiveThinkingOrTool = true;
          break;
        }
      }
    }
  }

  let childCount = 0;
  let contentChildCount = 0;
  let targetTextLength = 0;
  let thoughtText = null;
  if (target) {
    const thoughts = Array.from(target.querySelectorAll ? target.querySelectorAll('model-thoughts') : []);
    if (thoughts.length > 0) {
      thoughtText = (thoughts[0].innerText || '').trim();
    }
    const allChildren = Array.from(target.querySelectorAll ? target.querySelectorAll('*') : []);
    const busyNodes = new Set(
      target.querySelectorAll ? Array.from(target.querySelectorAll(busySelector)) : []
    );
    const isInsideBusy = (el) => {
      for (let p = el; p && p !== target; p = parentOf(p)) {
        if (busyNodes.has(p)) return true;
      }
      return false;
    };
    const nonThoughtChildren = allChildren.filter((el) => !isInsideThoughts(el));
    childCount = nonThoughtChildren.length;
    contentChildCount = nonThoughtChildren.filter((el) => !isInsideBusy(el)).length;
    targetTextLength = getTextExcludingThoughts(target).length;
  }

  // inner-agent §7.4.6 r22 п. 2: блок ошибки сайта в элементе ответа — нет
  // содержимого ответа и есть видимая кнопка «Повторить» / «Retry» / «Try
  // again». Текст message-content без кнопок и иконок, целиком из фраз
  // ошибки сайта («Произошла ошибка.»), содержимым ответа не считается.
  let siteError = false;
  if (target && typeof target.querySelectorAll === 'function') {
    const normLabel = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const retryLabels = ['повторить', 'retry', 'try again'];
    const shown = (el) => {
      if (el && typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      return false;
    };
    const retryButtons = Array.from(target.querySelectorAll('button, [role="button"]')).filter((b) =>
      !isInsideThoughts(b) && shown(b) &&
      (retryLabels.includes(normLabel(b.innerText || b.textContent)) ||
        retryLabels.includes(normLabel(b.getAttribute && b.getAttribute('aria-label')))));
    if (retryButtons.length) {
      const mc = target.querySelector ? target.querySelector('message-content') : null;
      if (!mc) {
        siteError = true;
      } else {
        const skipSel = 'button, [role="button"], mat-icon, .mat-icon, .material-icons, .material-symbols-outlined, gem-icon';
        const readMcWithoutControls = (node) => {
          if (!node) return '';
          if (node.nodeType === 3) return node.nodeValue || '';
          if (node.nodeType === 1 || node === mc) {
            if (node !== mc && typeof node.matches === 'function' && node.matches(skipSel)) return '';
            let out = '';
            const kids = node.childNodes;
            if (kids && kids.length) {
              for (let i = 0; i < kids.length; i++) out += readMcWithoutControls(kids[i]);
              return out;
            }
            return node === mc ? (mc.textContent || mc.innerText || '') : '';
          }
          return '';
        };
        const text = normLabel(mc.childNodes && mc.childNodes.length ? readMcWithoutControls(mc) : (mc.textContent ?? mc.innerText));
        const parts = text.split(/[.!?\n]+/).map((part) => part.trim()).filter(Boolean);
        const siteErrorSentences = [
          /^произошла ошибка$/, /^что-то пошло не так$/, /^(sorry, )?something went wrong$/,
          /^an error occurred$/, /^please try (your request )?again$/, /^повторите (запрос|попытку)( позже)?$/,
        ];
        siteError = parts.every((part) => siteErrorSentences.some((re) => re.test(part)));
      }
    }
  }

  return {
    targetFound: target !== null,
    hasStopButton,
    isBusyOrThinking,
    hasFinishedContent: siteError ? false : hasFinishedContent,
    hasActionButtons,
    hasActiveThinkingOrTool,
    statusText,
    thoughtText,
    childCount,
    contentChildCount,
    targetTextLength,
    currentText,
    siteError,
  };
}

function isTurnComplete(status, { stableMs = 0, stableDurationMs = 500, fallbackDurationMs = 5000 } = {}) {
  if (!status || !status.targetFound) return false;
  if (status.hasStopButton) return false;
  if (status.isBusyOrThinking) return false;
  if (!status.hasFinishedContent) return false;

  if (status.hasActionButtons) {
    return stableMs >= stableDurationMs;
  }
  return stableMs >= fallbackDurationMs;
}

async function waitForHistoryStabilization(
  page,
  convId,
  { intervalMs = 350, ceilingMs = 10000, throwIfCancelled = null, requireHistory = false } = {}
) {
  if (!convId) {
    return (await safeQueryAll(page, 'model-response')).length;
  }
  const deadline = Date.now() + ceilingMs;
  let prevCount = (await safeQueryAll(page, 'model-response')).length;
  let stableMeasurements = 0;
  while (Date.now() < deadline) {
    if (page.waitForTimeout) {
      await page.waitForTimeout(intervalMs);
    } else {
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (throwIfCancelled) await throwIfCancelled();
    const current = (await safeQueryAll(page, 'model-response')).length;
    if (current === prevCount) {
      stableMeasurements++;
      if (stableMeasurements >= 2 && (!requireHistory || current > 0)) {
        return current;
      }
    } else {
      stableMeasurements = 0;
      prevCount = current;
    }
  }
  return (await safeQueryAll(page, 'model-response')).length;
}

function fileResponseDom(marker) {
  const queries = [...document.querySelectorAll('user-query')];
  const matches = queries.filter((query) => query.textContent.includes(marker));
  if (!matches.length) return null;
  if (matches.length !== 1) return { invalid: 'multiple matching user messages' };
  const query = matches[0];
  const next = queries[queries.indexOf(query) + 1];
  const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & 4);
  const responses = [...document.querySelectorAll('model-response')].filter((node) =>
    follows(query, node) && (!next || follows(node, next)));
  if (!responses.length) return null;
  const messages = responses.flatMap((node) => [...node.querySelectorAll('message-content')]);
  if (responses.length !== 1 || messages.length > 1) return { invalid: 'multiple model messages for the file response' };
  if (!messages.length) return null;
  const message = messages[0];
  const id = /^message-content-id-(r_[a-z0-9]+)$/i.exec(message.id)?.[1];
  if (!id) return null;
  const blocks = [...message.querySelectorAll('pre code, code-block code, pre')]
    .filter((node) => !node.matches('pre') || !node.querySelector('code'));
  if (blocks.length > 1) return { invalid: 'multiple code blocks in the file response' };
  if (blocks.length === 1) {
    const outside = message.cloneNode(true);
    for (const block of outside.querySelectorAll('code-block, pre')) block.remove();
    if (outside.textContent.trim()) return { invalid: 'text outside the file response code block' };
  }
  return { id, text: blocks[0]?.textContent };
}

function fileResponseHistory(body, convId, marker) {
  const frames = usageLimits.extractWrbFrames(body).filter((frame) => frame[1] === 'hNvQHb');
  if (frames.length !== 1) return null;
  const [turns] = JSON.parse(frames[0][2]);
  const matches = turns.filter(([[conversationId], , query]) =>
    conversationId === 'c_' + convId && query?.[0]?.[0]?.includes(marker));
  if (!matches.length) return null;
  if (matches.length !== 1) return { invalid: 'multiple saved messages for the file response' };
  const [[, id], , , [candidates, , , selected]] = matches[0];
  const chosen = candidates.filter(([candidateId]) => candidateId === selected);
  if (chosen.length > 1) return { invalid: 'multiple selected history answers' };
  const parts = chosen[0]?.[1];
  if (parts?.length > 1) return { invalid: 'multiple parts in the saved file response' };
  return { id, text: parts?.[0] };
}

async function captureFileChannels(page, convId, marker, throwIfCancelled) {
  const dom = await safeEval(page, fileResponseDom, marker).catch(() => null);
  if (dom?.invalid || !/^[a-f0-9]+$/i.test(convId ?? '')) return { dom };
  let rpc;
  try {
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => {
        const url = new URL(candidate.url());
        return url.origin === 'https://gemini.google.com' &&
          url.pathname === '/_/BardChatUi/data/batchexecute' && url.searchParams.get('rpcids') === 'hNvQHb';
      }, { timeout: 10_000 }),
      page.goto('https://gemini.google.com/app/' + convId, { waitUntil: 'domcontentloaded', timeout: 10_000 }),
    ]);
    if (response.ok()) rpc = fileResponseHistory(await response.text(), convId, marker);
  } catch {}
  await throwIfCancelled();
  return { rpc, dom };
}

async function captureFileResponse(page, convId, { nonce, marker }, throwIfCancelled) {
  const captured = await captureFileChannels(page, convId, marker, throwIfCancelled);
  if (!verifyFileResponse(captured, nonce).recapture) return captured;
  // The history navigation above may have just made the DOM available.
  await page.locator('model-response message-content').last().waitFor({ timeout: 5_000 }).catch(() => {});
  await throwIfCancelled();
  return captureFileChannels(page, convId, marker, throwIfCancelled);
}

async function sendPrompt({
  prompt,
  model,
  thinking,
  isNewChat = false,
  convId = null,
  signal = null,
  onChunk = null,
  onThoughtChunk = null,
  headless = null,
  profile = null,
  restart = false,
  ephemeral = false,
  file = null,
  files = null,
  requireFullDelivery = false,
  onSubmitted = null,
  waitForVerification = false,
  download = null,
  sessionId = null,
  downloadsDir = null,
  cdpPort = null,
  strictModel = false,
  strict = false,
  shouldCancel = null,
  backend = null,
  accountId = null,
  tier = null,
  stateDir = null,
  screenshotDir = null,
  verifyConversation = false,
  fileCapture = null,
  stallMs = null,
  generatingStallMs = null,
  generatingFlipCapMs = null,
  maskText = null,
  attempt = 1,
  nonAnswerProbe = null,
  sendNo = null,
  ...extraArgs
} = {}) {
  if (driverHooks?.sendPrompt) {
    return await driverHooks.sendPrompt({
      prompt,
      model,
      thinking,
      isNewChat,
      convId,
      signal,
      onChunk,
      onThoughtChunk,
      headless,
      profile,
      restart,
      ephemeral,
      file,
      files,
      requireFullDelivery,
      onSubmitted,
      waitForVerification,
      download,
      sessionId,
      downloadsDir,
      cdpPort,
      strictModel,
      strict,
      shouldCancel,
      backend,
      accountId,
      tier,
      stateDir,
      screenshotDir,
      verifyConversation,
      fileCapture,
      stallMs,
      generatingStallMs,
      generatingFlipCapMs,
      maskText,
      attempt,
      nonAnswerProbe,
      sendNo,
      ...extraArgs,
    });
  }
  const sendPromptEnteredAt = Date.now();
  const isStrict = Boolean(strict || strictModel);
  throwIfPromptTooLarge(prompt);
  const promptPrefix = prompt.replace(/\s+/g, ' ').trim().slice(0, 40);
  // Port-local: never read the module-global CDP_PORT here. A cancelled send
  // finishing after the queue moved on must still only touch its own backend.
  const port = cdpPort != null ? String(cdpPort) : CDP_PORT;
  let page = null;
  let isGenerationStage = false;
  let generationWaitStartTime = null;
  let streamStartTime = null;
  let lastProgressTime = null;
  let lastContentProgressTime = null;
  let signFlips = 0;
  let firstTextMs = null;
  let maxQuietMs = 0;
  let lastDomChangeAt = null;
  let lastThoughtTime = null;
  let highWindowStart = null;
  let maxStopGapMs = null;
  let STALL_MS_RECORD = null;
  let GENERATING_STALL_MS_RECORD = null;
  let GENERATING_FLIP_CAP_MS_RECORD = null;
  let lastKnownIsGenerating = false;
  let isHighThinkingRecord = false;
  let stallEvidenceCaptured = null;
  let selectionEvidenceCaptured = null;
  let nonAnswerEvidenceCaptured = null;
  let selectionState = null;
  let initialCount = 0;

  const collectStallEvidence = async (branch, { code = null, dialogErr = null, selection = null, nonAnswer = null, trigger = null, triggerStallMs = null } = {}) => {
    const isGenStallBranch = branch !== 'non-answer' && branch !== 'selection';
    if (isGenStallBranch && stallEvidenceCaptured) return stallEvidenceCaptured;
    if (branch === 'selection' && selectionEvidenceCaptured) return selectionEvidenceCaptured;
    if (branch === 'non-answer' && nonAnswerEvidenceCaptured) return nonAnswerEvidenceCaptured;
    const effectiveStateDir = stateDir || process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || path.join(os.homedir(), '.bb', 'plugins', 'provider-web-gemini');
    let evidenceDir;
    let baseName;
    if (screenshotDir && /(?:^|[\\/])turn-\d+(?:[\\/]|$)/.test(screenshotDir)) {
      evidenceDir = path.join(screenshotDir, 'evidence');
      if (branch === 'non-answer') {
        const effectiveSendNo = Number(sendNo) || 1;
        baseName = `a${attempt}-s${effectiveSendNo}-${branch}`;
      } else {
        baseName = `a${attempt}-${branch}`;
      }
    } else if (screenshotDir) {
      evidenceDir = path.join(screenshotDir, 'evidence');
      const sidHash = crypto.createHash('sha256').update(String(sessionId || '')).digest('hex').slice(0, 16);
      const isoClean = new Date().toISOString().replace(/[:.]/g, '');
      baseName = `${sidHash}-${isoClean}-${branch}`;
    } else {
      evidenceDir = path.join(effectiveStateDir, 'screenshots', 'evidence');
      const sidHash = crypto.createHash('sha256').update(String(sessionId || '')).digest('hex').slice(0, 16);
      const isoClean = new Date().toISOString().replace(/[:.]/g, '');
      baseName = `${sidHash}-${isoClean}-${branch}`;
    }

    try { fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 }); } catch {}
    try { fs.chmodSync(evidenceDir, 0o700); } catch {}

    const shotPath = path.join(evidenceDir, `${baseName}.png`);
    const jsonPath = path.join(evidenceDir, `${baseName}.json`);
    const tmpJsonPath = path.join(evidenceDir, `${baseName}.json.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

    const errors = [];
    let snapshotRel = null;

    // 1. Screenshot (budget: 3000ms)
    if (branch === 'dialog' && dialogErr?.screenshotPath) {
      try {
        if (fs.existsSync(dialogErr.screenshotPath)) {
          fs.copyFileSync(dialogErr.screenshotPath, shotPath);
          try { fs.chmodSync(shotPath, 0o600); } catch {}
          snapshotRel = path.relative(effectiveStateDir, shotPath);
        } else {
          snapshotRel = null;
        }
      } catch (e) {
        errors.push(e.message || String(e));
      }
    } else if (page && typeof page.screenshot === 'function') {
      try {
        const shotDeadline = Date.now() + 3000;
        const shotPromise = page.screenshot({ type: 'png', fullPage: false, caret: 'initial' });
        const shotBuf = await Promise.race([
          shotPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('screenshot timeout')), 3000)),
        ]);
        if (shotBuf && shotBuf.length > 5 * 1024 * 1024) {
          const remainingMs = Math.max(0, shotDeadline - Date.now());
          if (remainingMs <= 0) {
            errors.push('snapshot too large');
          } else {
            try {
              const jpegPromise = page.screenshot({ type: 'jpeg', quality: 70, fullPage: false, caret: 'initial' });
              const jpegBuf = await Promise.race([
                jpegPromise,
                new Promise((_, rej) => setTimeout(() => rej(new Error('jpeg screenshot timeout')), remainingMs)),
              ]);
              if (jpegBuf && jpegBuf.length <= 5 * 1024 * 1024) {
                const jpegShotPath = path.join(evidenceDir, `${baseName}.jpeg`);
                fs.writeFileSync(jpegShotPath, jpegBuf, { mode: 0o600 });
                try { fs.chmodSync(jpegShotPath, 0o600); } catch {}
                snapshotRel = path.relative(effectiveStateDir, jpegShotPath);
              } else {
                errors.push('snapshot too large');
              }
            } catch {
              errors.push('snapshot too large');
            }
          }
        } else if (shotBuf) {
          fs.writeFileSync(shotPath, shotBuf, { mode: 0o600 });
          try { fs.chmodSync(shotPath, 0o600); } catch {}
          snapshotRel = path.relative(effectiveStateDir, shotPath);
        }
      } catch (e) {
        errors.push(e.message || String(e));
      }
    } else {
      errors.push('page screenshot unavailable');
    }

    // 2. Fresh state reading (budget: 1500ms)
    const isNonStallBranchForEval = branch === 'selection' || branch === 'non-answer';
    let rawState = null;
    if (page && typeof page.evaluate === 'function') {
      try {
        const evalPromise = safeEval(page, ({ idx, promptPrefix, fnSrc, checkSrc, outlineSrc, fileScanSrc, mcTextSrc, statusSelector, detectOnly, noticeSrc, isNonAnswer, collectOutline }) => {
          let status = null;
          let targetOutline = null;
          let targetOutlineError = null;
          try {
            if (fnSrc && window.__webGeminiFindTurnTargetSrc !== fnSrc) {
              window.__webGeminiFindTurnTarget = (0, eval)('(' + fnSrc + ')');
              window.__webGeminiFindTurnTargetSrc = fnSrc;
            }
            if (checkSrc && window.__webGeminiCheckTurnStatusSrc !== checkSrc) {
              window.__webGeminiCheckTurnStatus = (0, eval)('(' + checkSrc + ')');
              window.__webGeminiCheckTurnStatusSrc = checkSrc;
            }
            if (outlineSrc && window.__webGeminiBuildTargetOutlineSrc !== outlineSrc) {
              window.__webGeminiBuildTargetOutline = (0, eval)('(' + outlineSrc + ')');
              window.__webGeminiBuildTargetOutlineSrc = outlineSrc;
            }
            if (mcTextSrc && window.__webGeminiExtractMessageContentAnswerTextSrc !== mcTextSrc) {
              window.__webGeminiExtractMessageContentAnswerText = (0, eval)('(' + mcTextSrc + ')');
              window.__webGeminiExtractMessageContentAnswerTextSrc = mcTextSrc;
            }
            window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
            if (fileScanSrc && window.__webGeminiFindGeneratedFileCandidatesSrc !== fileScanSrc) {
              window.__webGeminiFindGeneratedFileCandidates = (0, eval)('(' + fileScanSrc + ')');
              window.__webGeminiFindGeneratedFileCandidatesSrc = fileScanSrc;
            }
            const checkFn = window.__webGeminiCheckTurnStatus;
            if (checkFn) {
              status = checkFn(document, idx, promptPrefix, { detectOnly: Boolean(detectOnly), statusSelector });
            }
          } catch {}
          if (collectOutline) {
            try {
              const outlineFn = window.__webGeminiBuildTargetOutline;
              if (outlineFn) {
                targetOutline = outlineFn(document, idx, promptPrefix);
              }
            } catch (err) {
              targetOutline = null;
              targetOutlineError = err?.message || String(err);
            }
          }

          const stopBtn = typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector(
            'button[aria-label*="Stop" i]:not(bard-sidenav *), button[aria-label*="Остановить" i]:not(bard-sidenav *), button[aria-label*="Прекратить" i]:not(bard-sidenav *), button[data-test-id="stop-button"], button[data-test-id*="stop" i]'
          ) : null;
          const hasStopButton = Boolean(status?.hasStopButton || stopBtn !== null);

          const dialogEls = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
            ? Array.from(document.querySelectorAll('mat-dialog-container, [role="dialog"], [role="alertdialog"], .cdk-overlay-pane'))
            : [];
          let isNotice = () => false;
          try {
            // Safe driver evaluation: noticeSrc is isSiteNotice.toString() from gemini-driver.js
            if (noticeSrc) isNotice = (0, eval)('(' + noticeSrc + ')');
          } catch {}
          const rawDialogs = [];
          const rawNotices = [];
          for (const el of dialogEls) {
            const isVisible = el.offsetParent !== null ||
              (typeof el.getBoundingClientRect === 'function' && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
            const text = (el.innerText || '').trim();
            if (!isVisible || text.length === 0) continue;
            let notice = false;
            try { notice = Boolean(isNotice(el, document)); } catch {}
            if (notice) {
              if (rawNotices.length < 5) {
                const live = el.querySelector && el.querySelector('[role="status"], [role="alert"]');
                rawNotices.push({
                  role: (live && live.getAttribute('role')) || 'status',
                  ariaLabel: el.getAttribute('aria-label') || null,
                  text,
                });
              }
              continue;
            }
            if (rawDialogs.length < 5) {
              rawDialogs.push({
                role: el.getAttribute('role') || (el.tagName.toLowerCase().includes('dialog') ? 'dialog' : 'dialog'),
                ariaLabel: el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || null,
                text,
              });
            }
          }

          let bodyText = '';
          let nonAnswerTail = null;
          if (isNonAnswer) {
            try {
              const userQueries = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
                ? Array.from(document.querySelectorAll('user-query'))
                : [];
              if (!userQueries.length || !document.body) {
                nonAnswerTail = { ok: false, error: 'sent message not found', text: null, skipped: null };
              } else {
                const lastUserQuery = userQueries[userQueries.length - 1];
                const excluded = new Set(userQueries);
                for (const ic of document.querySelectorAll('input-container')) {
                  if (typeof ic.contains !== 'function' || !ic.contains(lastUserQuery)) excluded.add(ic);
                }
                for (const tb of document.querySelectorAll('div[contenteditable="true"][role="textbox"]')) {
                  excluded.add(tb);
                  const scope = typeof tb.closest === 'function' ? tb.closest('input-container, .input-area, form') : null;
                  if (scope && (typeof scope.contains !== 'function' || !scope.contains(lastUserQuery))) {
                    excluded.add(scope);
                  }
                }
                const excludedArr = Array.from(excluded);
                const view = document.defaultView || (typeof window !== 'undefined' ? window : null);
                const isAfter = (node) => {
                  const pos = lastUserQuery.compareDocumentPosition(node);
                  return Boolean(pos & 4) && !Boolean(pos & 16) &&
                    (typeof lastUserQuery.contains !== 'function' || !lastUserQuery.contains(node));
                };
                const parts = [];
                let skipped = 0;
                const walk = (container) => {
                  if (container.shadowRoot != null) skipped += 1;
                  const children = container.childNodes || [];
                  for (let i = 0; i < children.length; i++) {
                    const node = children[i];
                    if (!node) continue;
                    if (node.nodeType === 3) {
                      if (/\S/.test(node.nodeValue || '') && isAfter(node)) {
                        skipped += 1;
                      }
                      continue;
                    }
                    if (node.nodeType !== 1) continue;
                    const el = node;
                    if (excluded.has(el)) continue;
                    const cs = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : null;
                    const display = cs ? cs.display : '';
                    if (display === 'none') continue;
                    if (display !== 'contents' && typeof el.checkVisibility === 'function' && !el.checkVisibility()) {
                      continue;
                    }
                    const hasExcluded = excludedArr.some((ex) => ex !== el && typeof el.contains === 'function' && el.contains(ex));
                    if (hasExcluded || display === 'contents') {
                      walk(el);
                      continue;
                    }
                    if (!isAfter(el)) continue;
                    if (typeof el.innerText !== 'string') {
                      skipped += 1;
                      continue;
                    }
                    const txt = el.innerText;
                    if (txt && txt.trim().length > 0) parts.push(txt);
                    if (el.shadowRoot != null) skipped += 1;
                    if (typeof el.querySelectorAll === 'function') {
                      for (const desc of el.querySelectorAll('*')) {
                        if (desc.shadowRoot != null) skipped += 1;
                      }
                    }
                  }
                };
                walk(document.body);
                const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
                nonAnswerTail = { ok: true, error: null, text: joined, skipped };
              }
            } catch (err) {
              nonAnswerTail = { ok: false, error: err?.message || String(err), text: null, skipped: null };
            }
          } else {
            bodyText = typeof document !== 'undefined' && document.body ? (document.body.innerText || '') : '';
          }
          return {
            targetFound: Boolean(status?.targetFound),
            hasStopButton,
            isBusyOrThinking: Boolean(status?.isBusyOrThinking),
            hasFinishedContent: Boolean(status?.hasFinishedContent),
            hasActiveThinkingOrTool: Boolean(status?.hasActiveThinkingOrTool),
            statusText: status?.statusText ?? null,
            targetTextLength: status?.targetTextLength ?? 0,
            targetOutline,
            targetOutlineError,
            bodyText,
            nonAnswerTail,
            rawDialogs,
            rawNotices,
          };
        }, {
          idx: initialCount,
          promptPrefix,
          fnSrc: findTurnTarget.toString(),
          checkSrc: checkTurnStatus.toString(),
          outlineSrc: buildTargetOutline.toString(),
          fileScanSrc: findGeneratedFileCandidates.toString(),
          mcTextSrc: extractMessageContentAnswerText.toString(),
          statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
          detectOnly: Boolean(requireFullDelivery),
          noticeSrc: isSiteNotice.toString(),
          isNonAnswer: branch === 'non-answer',
          collectOutline: !isNonStallBranchForEval,
        });
        rawState = await Promise.race([
          evalPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('state eval timeout')), 1500)),
        ]);
      } catch (e) {
        errors.push(e.message || String(e));
      }
    }

    // 3. Visible text, dialogs & statusText masking
    let visibleTextTail = null;
    let visibleTextSkipped = null;
    let dialogs = null;
    let notices = null;
    let maskedStatusText = null;

    if (rawState != null) {
      if (branch === 'non-answer') {
        const tailState = rawState.nonAnswerTail || { ok: false, error: 'sent message not found', text: null, skipped: null };
        if (!tailState.ok) {
          visibleTextTail = null;
          visibleTextSkipped = null;
          if (tailState.error && !errors.includes(tailState.error)) {
            errors.push(tailState.error);
          }
        } else {
          visibleTextSkipped = typeof tailState.skipped === 'number' ? tailState.skipped : 0;
        }
      }
      dialogs = [];
      if (typeof maskText === 'function') {
        try {
          if (branch === 'non-answer') {
            if (rawState.nonAnswerTail?.ok) {
              const maskedTail = maskText(String(rawState.nonAnswerTail.text || ''));
              visibleTextTail = maskedTail.slice(-500);
            }
          } else {
            const normBody = String(rawState.bodyText || '').replace(/\s+/g, ' ').trim();
            const maskedBody = maskText(normBody);
            visibleTextTail = maskedBody.slice(-500);
          }
          for (const d of rawState.rawDialogs || []) {
            const normD = String(d.text || '').replace(/\s+/g, ' ').trim();
            const maskedD = maskText(normD).slice(0, 120);
            dialogs.push({
              role: d.role ?? 'dialog',
              ariaLabel: d.ariaLabel ?? null,
              text: maskedD,
            });
          }
          notices = (rawState.rawNotices || []).slice(0, 5).map((n) => ({
            role: n.role ?? 'status',
            ariaLabel: n.ariaLabel ?? null,
            text: maskText(String(n.text || '').replace(/\s+/g, ' ').trim()).slice(0, 120),
          }));
          if (rawState.statusText != null) {
            const normStatus = String(rawState.statusText).replace(/\s+/g, ' ').trim();
            maskedStatusText = maskText(normStatus);
          }
        } catch (e) {
          visibleTextTail = null;
          dialogs = (rawState.rawDialogs || []).slice(0, 5).map((d) => ({
            role: d.role ?? 'dialog',
            ariaLabel: d.ariaLabel ?? null,
            text: null,
          }));
          notices = (rawState.rawNotices || []).slice(0, 5).map((n) => ({
            role: n.role ?? 'status',
            ariaLabel: n.ariaLabel ?? null,
            text: null,
          }));
          maskedStatusText = null;
          errors.push('mask unavailable');
        }
      } else {
        visibleTextTail = null;
        dialogs = (rawState.rawDialogs || []).slice(0, 5).map((d) => ({
          role: d.role ?? 'dialog',
          ariaLabel: d.ariaLabel ?? null,
          text: null,
        }));
        notices = (rawState.rawNotices || []).slice(0, 5).map((n) => ({
          role: n.role ?? 'status',
          ariaLabel: n.ariaLabel ?? null,
          text: null,
        }));
        maskedStatusText = null;
        errors.push('mask unavailable');
      }
    }

    // §7.4.2 п. 5 (r21): на ветке dialog первым элементом идёт диалог, из-за
    // которого брошена ошибка, даже если он исчез к моменту сбора.
    if (branch === 'dialog' && dialogErr && typeof dialogErr.dialogText === 'string' && dialogErr.dialogText.trim()) {
      let triggerText = null;
      if (typeof maskText === 'function') {
        try {
          triggerText = maskText(dialogErr.dialogText.replace(/\s+/g, ' ').trim()).slice(0, 120);
        } catch {
          if (!errors.includes('mask unavailable')) errors.push('mask unavailable');
        }
      } else if (!errors.includes('mask unavailable')) {
        errors.push('mask unavailable');
      }
      const rest = (dialogs || []).filter((d) => triggerText === null || d.text !== triggerText);
      dialogs = [{ role: 'dialog', ariaLabel: null, text: triggerText }, ...rest].slice(0, 5);
    }

    if (rawState?.targetOutlineError && !errors.includes(rawState.targetOutlineError)) {
      errors.push(rawState.targetOutlineError);
    }

    const nowMs = Date.now();
    const isNonStallBranch = branch === 'selection' || branch === 'non-answer';
    const isStallBranch = branch === 'target-found' || branch === 'target-lost';
    const effectiveDomChangeAt = lastDomChangeAt || streamStartTime || generationWaitStartTime || nowMs;
    const effectiveTrigger = isStallBranch ? (trigger ?? null) : null;
    const effectiveFirstTextMs = (isNonStallBranch || branch === 'no-start' || streamStartTime === null)
      ? null
      : firstTextMs;
    const effectiveSignFlips = (isStallBranch && !isHighThinkingRecord) ? signFlips : null;
    const effectiveSinceContentProgressMs = (isStallBranch && !isHighThinkingRecord && lastContentProgressTime !== null)
      ? Math.max(0, nowMs - lastContentProgressTime)
      : null;
    let effectiveStallMs = null;
    if (!isNonStallBranch && branch !== 'no-start' && streamStartTime !== null) {
      if (triggerStallMs != null) {
        effectiveStallMs = triggerStallMs;
      } else if (isHighThinkingRecord) {
        effectiveStallMs = STALL_MS_RECORD;
      } else {
        const evIsGenerating = rawState != null
          ? Boolean(rawState.hasStopButton || rawState.isBusyOrThinking)
          : Boolean(lastKnownIsGenerating);
        effectiveStallMs = evIsGenerating ? GENERATING_STALL_MS_RECORD : STALL_MS_RECORD;
      }
    }
    const effectiveElapsedMs = isNonStallBranch
      ? Math.max(0, nowMs - sendPromptEnteredAt)
      : (streamStartTime ? nowMs - streamStartTime : (generationWaitStartTime ? nowMs - generationWaitStartTime : null));
    const effectiveSinceProgressMs = isNonStallBranch
      ? null
      : (lastProgressTime ? nowMs - lastProgressTime : (generationWaitStartTime ? nowMs - generationWaitStartTime : null));
    const effectiveHighWindowMs = isNonStallBranch
      ? null
      : (isHighThinkingRecord && highWindowStart !== null ? nowMs - highWindowStart : null);

    const record = {
      schema: 'web-gemini-stall-evidence/1',
      code,
      branch,
      at: new Date(nowMs).toISOString(),
      attempt: Number(attempt) || 1,
      account: accountId || (backend && backend.id) || profile || null,
      thinking: thinking || null,
      trigger: effectiveTrigger,
      stallMs: effectiveStallMs,
      firstTextMs: effectiveFirstTextMs,
      elapsedMs: effectiveElapsedMs,
      sinceProgressMs: effectiveSinceProgressMs,
      sinceContentProgressMs: effectiveSinceContentProgressMs,
      signFlips: effectiveSignFlips,
      highWindowMs: effectiveHighWindowMs,
      lastThoughtAt: isNonStallBranch ? null : (lastThoughtTime ? new Date(lastThoughtTime).toISOString() : null),
      ...(branch === 'non-answer' && nonAnswer ? { nonAnswer } : {}),
      ...((branch === 'selection' || branch === 'non-answer') ? { selection: selection ?? null } : {}),
      page: {
        targetFound: rawState == null ? null : Boolean(rawState.targetFound),
        hasStopButton: rawState == null ? null : Boolean(rawState.hasStopButton),
        isGenerating: rawState == null ? null : Boolean(rawState.hasStopButton || rawState.isBusyOrThinking),
        isBusyOrThinking: rawState == null ? null : Boolean(rawState.isBusyOrThinking),
        hasFinishedContent: rawState == null ? null : Boolean(rawState.hasFinishedContent),
        hasActiveThinkingOrTool: rawState == null ? null : Boolean(rawState.hasActiveThinkingOrTool),
        statusText: rawState == null ? null : maskedStatusText,
        targetTextLength: rawState == null ? null : (rawState.targetTextLength ?? 0),
        targetOutline: (rawState == null || isNonStallBranch) ? null : (rawState.targetOutline ?? null),
        lastDomChangeAt: isNonStallBranch ? null : new Date(effectiveDomChangeAt).toISOString(),
        domIdleMs: isNonStallBranch ? null : (nowMs - effectiveDomChangeAt),
        visibleTextTail,
        ...(branch === 'non-answer' ? { visibleTextSkipped } : {}),
        dialogs,
        notices,
      },
      snapshot: snapshotRel,
      errors,
    };

    try {
      fs.writeFileSync(tmpJsonPath, JSON.stringify(record, null, 2), { mode: 0o600 });
      try { fs.chmodSync(tmpJsonPath, 0o600); } catch {}
      fs.renameSync(tmpJsonPath, jsonPath);
      try { fs.chmodSync(jsonPath, 0o600); } catch {}
    } catch (e) {
      errors.push(e.message || String(e));
      try { if (fs.existsSync(tmpJsonPath)) fs.unlinkSync(tmpJsonPath); } catch {}
    }

    if (!fs.existsSync(jsonPath)) {
      if (isGenStallBranch) stallEvidenceCaptured = null;
      return null;
    }

    const relJsonPath = path.relative(effectiveStateDir, jsonPath);
    const captured = { path: relJsonPath, record };
    if (isGenStallBranch) stallEvidenceCaptured = captured;
    else if (branch === 'selection') selectionEvidenceCaptured = captured;
    else if (branch === 'non-answer') nonAnswerEvidenceCaptured = captured;
    return captured;
  };

  const safeDismissOverlays = async (targetPage, opts) => {
    try {
      return await dismissOverlays(targetPage, opts);
    } catch (err) {
      if (err.code === 'WEB_GEMINI_UNKNOWN_DIALOG' || err.code === 'WEB_GEMINI_DIALOG_UNCLOSED') {
        const evidence = await collectStallEvidence('dialog', { code: err.code, dialogErr: err });
        if (evidence) err.stallEvidence = evidence;
      }
      throw err;
    }
  };

  const throwIfCancelled = async () => {
    const cancelReason = (signal && signal.reason) || (shouldCancel && shouldCancel());
    if ((signal && signal.aborted) || cancelReason) {
      const effectiveReason = typeof cancelReason === 'string' ? cancelReason : 'cancelled';
      let stallEvidence = null;
      if (effectiveReason === 'deadline' && isGenerationStage) {
        stallEvidence = await collectStallEvidence('deadline', { code: 'ARGON_CANCELLED' });
      }
      if (page) await stopGeneration(page);
      const e = new Error('prompt cancelled by user');
      e.code = 'ARGON_CANCELLED';
      e.cancelReason = effectiveReason;
      if (stallEvidence) e.stallEvidence = stallEvidence;
      throw e;
    }
  };
  await throwIfCancelled();
  if (driverHooks?.ensureChrome) {
    await driverHooks.ensureChrome({ headless, profile, restart, port, stateDir });
  } else {
    await ensureChrome({ headless, profile, restart, port, stateDir });
  }
  await throwIfCancelled();

  const playwright = driverHooks?.getPlaywright ? driverHooks.getPlaywright() : getPlaywright();
  const browser = driverHooks?.connectOverCDP
    ? await driverHooks.connectOverCDP(cdpUrl(port))
    : await playwright.chromium.connectOverCDP(cdpUrl(port));

  let resObj = null;
  let returnedConvId = convId;
  let capturedResponseId = null;
  let lastHNvQHbBody = null;
  let onPageResponse = null;
  let onPageRequest = null;
  let ourStreamGenerateRequest = null;
  let submissionStartTime = 0;
  let lastThoughtText = '';
  try {
    page = driverHooks?.getGeminiPage
      ? await driverHooks.getGeminiPage(browser, { waitForVerification, port })
      : await getGeminiPage(browser, { waitForVerification, port });
    await throwIfCancelled();

    onPageRequest = (req) => {
      try {
        if (!submissionStartTime) return;
        const u = typeof req.url === 'function' ? req.url() : String(req.url || '');
        if (u.includes('StreamGenerate') && !ourStreamGenerateRequest) {
          ourStreamGenerateRequest = req;
        }
      } catch {}
    };
    if (page && typeof page.on === 'function') {
      page.on('request', onPageRequest);
    }

    onPageResponse = async (resp) => {
      try {
        if (!submissionStartTime) return;
        const u = typeof resp.url === 'function' ? resp.url() : String(resp.url || '');
        if (u.includes('StreamGenerate')) {
          const req = typeof resp.request === 'function' ? resp.request() : null;
          if (ourStreamGenerateRequest && req && req !== ourStreamGenerateRequest) {
            return;
          }
          const text = await resp.text().catch(() => '');
          const m = text.match(/\["c_([a-zA-Z0-9_-]+)","r_([a-f0-9]{16})"]/);
          if (m) {
            const respConvId = m[1];
            const respResponseId = m[2];
            if (convId && respConvId !== convId) {
              return;
            }
            if (!returnedConvId) returnedConvId = respConvId;
            capturedResponseId = respResponseId;
          } else {
            const mr = text.match(/["']r_([a-f0-9]{16})["']/);
            if (mr) capturedResponseId = mr[1];
          }
        } else if (u.includes('batchexecute') && u.includes('hNvQHb')) {
          const body = await resp.text().catch(() => '');
          if (body) lastHNvQHbBody = body;
        }
      } catch {}
    };
    if (page && typeof page.on === 'function') {
      page.on('response', onPageResponse);
    }

    let lastText = '';
    let lastSrc = null;
    let rawText = null;
    initialCount = 0;
    let fileResponse;
    let downloadedPath = null;
    let generatedFiles = [];
    let hasGeneratedFile = false;
    let skippedDownloads = [];
    const downloadedCandidateIds = new Set();

    // PLUG-291: пользовательские файлы прикладываются веб-вложениями до
    // вставки текста/хода — в т.ч. на хуковом пути runTurn (тесты).
    const uploadList = Array.isArray(files) ? files : (file ? [file] : []);
    const attachFn = driverHooks && driverHooks.attachFile ? driverHooks.attachFile : attachFile;
    const upload = async () => {
      for (const f of uploadList) {
        await throwIfCancelled();
        // Packages written by the provider (chat history, oversized materials) must arrive in chats too.
        const required = requireFullDelivery || /^pkg-.*\.md$/.test(path.basename(String(f)));
        try {
          await attachFn(page, f, { required });
        } catch (error) {
          if (!required) throw error;
          const failure = new Error('mandatory attachment upload could not be confirmed');
          failure.code = 'WEB_GEMINI_DELIVERY_FAILED';
          failure.deliveryStep = 'attachment';
          // The reason goes to the log; file names of the package do not.
          failure.deliveryError = String(error?.message ?? error).replaceAll(String(f), '<path>')
            .replaceAll(path.basename(String(f)), '<path>').slice(0, 200);
          throw failure;
        }
      }
    };

    let answerFinishedAt = 0;
    let nonAnswerEvidenceResult = null;
    let prePopulatedSearch = null;
    const buildResultAndProbeNonAnswer = async (preSearch = null, overrideGenerationMs = null, overrideTiming = null) => {
      prePopulatedSearch = preSearch || null;
      const elapsedGenerationMs =
        typeof overrideGenerationMs === 'number' && Number.isFinite(overrideGenerationMs) && overrideGenerationMs >= 0
          ? overrideGenerationMs
          : submissionStartTime
            ? Math.max(0, (answerFinishedAt || Date.now()) - submissionStartTime)
            : 0;
      resObj = new String(lastText);
      resObj.text = lastText;
      if (typeof rawText === 'string') resObj.rawText = rawText;
      resObj.textSource = lastSrc;
      resObj.thinking = null;
      resObj.meta = {};
      resObj.convId = returnedConvId;
      resObj.downloaded = downloadedPath;
      resObj.files = generatedFiles;
      if (hasGeneratedFile) resObj.hasGeneratedFile = true;
      resObj.skippedDownloads = skippedDownloads;
      if (preSearch) resObj.search = preSearch;
      if (selectionState) resObj.selection = selectionState;
      resObj.generationMs = elapsedGenerationMs;
      resObj.firstTextMs = overrideTiming ? (overrideTiming.firstTextMs ?? null) : firstTextMs;
      resObj.maxQuietMs = overrideTiming ? (overrideTiming.maxQuietMs ?? null) : maxQuietMs;
      resObj.maxStopGapMs = overrideTiming
        ? (overrideTiming.maxStopGapMs ?? null)
        : (isHighThinkingRecord ? maxStopGapMs : null);

      if (typeof nonAnswerProbe === 'function') {
        let nonAnswerKind = null;
        try {
          nonAnswerKind = await nonAnswerProbe(resObj);
        } catch {
          nonAnswerKind = null;
        }
        if (nonAnswerKind === 'refused' || nonAnswerKind === 'errored') {
          try {
            const chosenAnswer = typeof rawText === 'string' && rawText.trim() ? rawText : String(lastText || '');
            nonAnswerEvidenceResult = await collectStallEvidence('non-answer', {
              code: null,
              selection: selectionState,
              nonAnswer: {
                kind: nonAnswerKind,
                chars: chosenAnswer.trim().length,
                generationMs: elapsedGenerationMs,
              },
            });
            if (nonAnswerEvidenceResult) {
              resObj.nonAnswerEvidence = nonAnswerEvidenceResult;
            }
          } catch {}
        }
      }
    };

    if (driverHooks?.runTurn) {
      await upload();
      submissionStartTime = Date.now();
      onSubmitted?.();
      const turnRes = await driverHooks.runTurn(page);
      answerFinishedAt = Date.now();
      lastText = turnRes.text || '';
      lastSrc = turnRes.textSource ?? null;
      rawText = turnRes.rawText ?? null;
      returnedConvId = turnRes.convId || convId;
      downloadedPath = turnRes.downloaded || null;
      generatedFiles = turnRes.files || [];
      hasGeneratedFile = Boolean(turnRes.hasGeneratedFile || (!requireFullDelivery && generatedFiles.length > 0));
      skippedDownloads = turnRes.skippedDownloads || [];
      if (turnRes.selection) selectionState = turnRes.selection;
      if (turnRes.responseId) capturedResponseId = turnRes.responseId;
      await buildResultAndProbeNonAnswer(turnRes.search || null, turnRes.generationMs, {
        firstTextMs: turnRes.firstTextMs ?? null,
        maxQuietMs: turnRes.maxQuietMs ?? null,
        maxStopGapMs: turnRes.maxStopGapMs ?? null,
      });
    } else {
    const atSavedConversation = () => new URL(page.url()).pathname === '/app/' + convId;
    const lostConversation = () => {
      const error = new Error('saved web conversation is not reachable');
      error.code = 'WEB_GEMINI_CONVERSATION_LOST';
      return error;
    };
    if (page.url() === 'about:blank' || (convId && !atSavedConversation())) {
      const targetUrl = convId ? `https://gemini.google.com/app/${convId}` : GEMINI_APP_URL;
      await page.goto(targetUrl, { timeout: PAGE_READY_MS, waitUntil: 'domcontentloaded' });
    } else if (isNewChat) {
      // The side-nav "new chat" button is frequently covered by overlays and
      // stalls the click for its full timeout — a plain goto is reliable.
      await page.goto(GEMINI_APP_URL, { timeout: PAGE_READY_MS, waitUntil: 'domcontentloaded' });
    }

    const overlayOpts = {
      account: accountId || (backend && backend.id) || profile,
      isTurn: true,
      stateDir,
      screenshotDir,
      reloadedBackdrop: false,
      loggedBackdropCoversInput: false,
    };
    await safeDismissOverlays(page, overlayOpts);
    await throwIfCancelled();
    if (verifyConversation && convId && !atSavedConversation()) throw lostConversation();

    const textboxSelector = 'div[contenteditable="true"][role="textbox"]';
    try {
      await page.waitForSelector(textboxSelector, { timeout: PAGE_READY_MS });
    } catch (err) {
      await safeDismissOverlays(page, overlayOpts);
      await checkRobotVerification(page, { waitForVerification, port });
      await page.waitForSelector(textboxSelector, { timeout: 10000 });
    }

    // PLUG-281: if the web input exposes a real maxlength, it wins over env.
    const fieldMaxBytes = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel);
        const v = el && (el.maxLength ?? el.getAttribute?.('maxlength'));
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : null;
      }, textboxSelector)
      .catch(() => null);
    if (fieldMaxBytes) throwIfPromptTooLarge(prompt, fieldMaxBytes);

    const requireModelShown =
      process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN === '1' &&
      Boolean(requireFullDelivery) &&
      isStrict &&
      Boolean(model);
    let selectionSteps = {
      modelStep: model ? 'error' : 'skipped',
      thinkingStep: thinking ? 'error' : 'skipped',
    };
    if (model || thinking) {
      selectionSteps = await selectModelAndThinking(page, model, thinking, isStrict, {
        requireModelShown,
        onModelNotSelected: async ({ modelStep, thinkingStep }) => {
          selectionState = await readSelectionState(page, {
            model,
            thinking,
            modelStep,
            thinkingStep,
            maskText,
            includePreviews: false,
          });
          await collectStallEvidence('selection', {
            code: 'WEB_GEMINI_MODEL_NOT_SELECTED',
            selection: selectionState,
          });
        },
      });
    }
    await throwIfCancelled();

    await upload();

    initialCount = await waitForHistoryStabilization(page, convId, { throwIfCancelled, requireHistory: verifyConversation });

    // §7.3: проверяемое восстановление — ненулевой convId сам по себе не
    // доказывает, что разговор доступен: после навигации и стабилизации
    // истории страница обязана остаться тем же разговором. Редирект Gemini
    // на /app означает утраченный разговор — вызывающий передаёт сохранённый
    // пакет целиком в новый чат, а не продолжает в пустом.
    if (verifyConversation && convId && (!atSavedConversation() || initialCount === 0)) throw lostConversation();

    // SPA re-creates the editor node on re-renders (model menu, bootstrap) —
    // resolve it fresh each attempt and verify the text actually landed.
    let typed = false;
    let typeErr = null;
    const wantStart = prompt.replace(/\s+/g, ' ').trim().slice(0, 20);
    for (let attempt = 0; attempt < 3 && !typed; attempt++) {
      try {
        const textbox = await page.waitForSelector(textboxSelector, { timeout: 10000 });
        await textbox.click({ timeout: 5000 });
        // Wipe any leftover draft first — a retry must never append to it.
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(100);

        if (prompt.length > 500 || prompt.includes('\n')) {
          await safeEval(page, ({ sel, text }) => {
            const el = document.querySelector(sel);
            if (el) {
              el.focus();
              document.execCommand('insertText', false, text);
            }
          }, { sel: textboxSelector, text: prompt });
          await page.waitForTimeout(200);

          const gotText = await safeEval(page, (sel) => {
            return ((document.querySelector(sel) || {}).innerText || '');
          }, textboxSelector);

          if (gotText.length < Math.min(prompt.length * 0.9, prompt.length - 10)) {
            await page.keyboard.press('Control+A');
            await page.keyboard.press('Backspace');
            await page.waitForTimeout(100);
            await page.keyboard.insertText(prompt);
            await page.waitForTimeout(200);
          }
        } else {
          await page.keyboard.insertText(prompt);
          await page.waitForTimeout(200);
        }

        typed = await safeEval(page,
          ({ sel, want, full }) => {
            const editor = document.querySelector(sel);
            const rendered = editor?.innerText ?? '';
            if (full !== null) {
              // Quill renders each plain-text line as a paragraph. innerText
              // inserts visual paragraph spacing, which is not part of the input.
              const quill = editor?.__quill ?? editor?.parentElement?.__quill;
              const saved = typeof quill?.getText === 'function' ? quill.getText() : null;
              if (saved === full + '\n') return true; // Quill's document terminator.
              const paragraphs = editor?.classList?.contains('ql-editor') && [...editor.children];
              const plain = paragraphs?.length && paragraphs.length === editor.childNodes.length &&
                paragraphs.every((node) => node.tagName === 'P');
              const text = plain ? paragraphs.map((node) => node.textContent).join('\n') : rendered;
              return text.replace(/\r\n/g, '\n') === full;
            }
            const t = rendered.replace(/\s+/g, ' ').trim();
            return want === '' ? t.length > 0 : t.startsWith(want);
          },
          { sel: textboxSelector, want: wantStart, full: requireFullDelivery ? prompt.replace(/\r\n/g, '\n') : null }
        );
        if (!typed) typeErr = new Error('prompt text did not reach the editor');
      } catch (e) {
        typeErr = e;
        await page.waitForTimeout(500);
      }
    }
    if (!typed) {
      if (!requireFullDelivery) throw typeErr;
      const error = new Error('complete task text could not be confirmed in the web editor');
      error.code = 'WEB_GEMINI_DELIVERY_FAILED';
      error.deliveryStep = 'text';
      error.deliveryError = String(typeErr?.message ?? '').slice(0, 200);
      throw error;
    }
    await throwIfCancelled();

    selectionState = await readSelectionState(page, {
      model,
      thinking,
      modelStep: selectionSteps.modelStep,
      thinkingStep: selectionSteps.thinkingStep,
      maskText,
      includePreviews: true,
    });
    await throwIfCancelled();

    const sendBtnSelector =
      'button[aria-label*="Send message" i]:not(bard-sidenav *), button[aria-label*="Отправить" i]:not(bard-sidenav *), button.send-button, button[aria-label*="сообщение" i]:not(bard-sidenav *)';
    const sendBtn = await safeQuery(page, sendBtnSelector);
    let sent = false;
    if (sendBtn && !(await sendBtn.isDisabled().catch(() => true))) {
      try {
        submissionStartTime = Date.now();
        await sendBtn.click({ timeout: 8000 });
        sent = true;
      } catch {}
    }
    await throwIfCancelled();
    if (!sent) {
      submissionStartTime = Date.now();
      await page.keyboard.press('Enter').catch(() => {});
    }
    overlayOpts.allowReload = false;
    isGenerationStage = true;
    generationWaitStartTime = Date.now();

    // Poll manually (1s slices) so cancellation interrupts the 120s wait —
    // a bare waitForFunction can't be aborted.
    const genDeadline = Date.now() + 120000;
    for (;;) {
      await throwIfCancelled();
      await withinBudget(() => safeDismissOverlays(page, overlayOpts), genDeadline - Date.now()).catch((e) => {
        if (e.code === 'WEB_GEMINI_UNKNOWN_DIALOG' || e.code === 'WEB_GEMINI_DIALOG_UNCLOSED') throw e;
      });
      const startedProbe = await withinBudget(
        () => safeEval(page,
        ({ idx, promptPrefix, fnSrc }) => {
          const stopBtn = document.querySelector(
            'button[aria-label*="Stop" i]:not(bard-sidenav *), button[aria-label*="Остановить" i]:not(bard-sidenav *), button[data-test-id="stop-button"]'
          );
          if (stopBtn !== null) return true;
          if (!window.__webGeminiFindTurnTarget && !window.__argonFindTurnTarget && fnSrc) {
            // Safe driver evaluation: fnSrc is findTurnTarget.toString() from gemini-driver.js
            window.__webGeminiFindTurnTarget = (0, eval)('(' + fnSrc + ')');
          }
          const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
          return fn(document, idx, promptPrefix) !== null;
        },
        { idx: initialCount, promptPrefix, fnSrc: findTurnTarget.toString() }
        ),
        Math.max(0, genDeadline - Date.now())
      );
      const started = startedProbe === GEN_BUDGET_EXHAUSTED ? false : startedProbe;
      if (started) break;
      if (Date.now() >= genDeadline) {
        const evidence = await collectStallEvidence('no-start', { code: null });
        const e = new Error('generation did not start within 120s (no model-response, no stop button)');
        if (evidence) e.stallEvidence = evidence;
        throw e;
      }
      await page.waitForTimeout(1000);
    }
    onSubmitted?.();

    lastText = '';
    lastSrc = null;
    let probeFailedAt = null;
    let lastTargetFound = false;
    let prevTargetHadFinishedContent = false;
    let stableStartTime = null;
    const STABLE_DURATION_MS = Number(process.env.WEB_GEMINI_STABLE_DURATION_MS || process.env.ARGON_STABLE_DURATION_MS) || 500;
    const STABLE_FALLBACK_MS = Number(process.env.WEB_GEMINI_STABLE_NO_ACTIONS_MS || process.env.ARGON_STABLE_NO_ACTIONS_MS) || 5000;
    const POLL_INTERVAL_MS = 200;
    const rawSessionCap = Number(process.env.WEB_GEMINI_SESSION_CAP_MS || process.env.ARGON_SESSION_CAP_MS);
    const SESSION_CAP_MS = Number.isFinite(rawSessionCap) && rawSessionCap > 0 ? rawSessionCap : 4 * 3600_000;
    // PLUG-407 / PLUG-597: resolve STALL_MS, GENERATING_STALL_MS, and GENERATING_FLIP_CAP_MS.
    const { STALL_MS, GENERATING_STALL_MS, GENERATING_FLIP_CAP_MS } = resolveStallThresholds({
      stallMs,
      generatingStallMs,
      generatingFlipCapMs,
      model,
      thinking,
    });
    // PLUG-381: a model-response that vanished mid-turn (Gemini drops the
    // node during web-search) leaves raw status text that is NOT an
    // answer — but a missing node is not an early verdict either. While
    // the response element is gone the driver takes no early exit at
    // all: the remount is awaited inside the loop and the only refusals
    // are the stall detector (STALL_MS / GENERATING_STALL_MS → WEB_GEMINI_STALLED)
    // and the SESSION_CAP_MS ceiling (WEB_GEMINI_STREAM_TIMEOUT). Early exit on
    // page chrome proved unsafe — a stale hidden error banner anywhere
    // in the document counted as a terminal state and killed healthy
    // turns that were still thinking with the node unmounted. Mutation
    // note: even a VISIBLE terminal banner of the current turn gets no
    // early exit — document-wide chrome cannot be attributed to this
    // turn reliably, and a false kill is worse than a slow cap. If a
    // signal that is both visible and provably scoped to this turn ever
    // exists, an early exit may be re-armed here.
    const thinkingKey = String(thinking || '').trim().toLowerCase();
    const isHighThinking = thinkingKey === 'high';
    streamStartTime = Date.now();
    lastProgressTime = streamStartTime;
    lastContentProgressTime = streamStartTime;
    signFlips = 0;
    firstTextMs = null;
    maxQuietMs = 0;
    lastDomChangeAt = streamStartTime;
    STALL_MS_RECORD = STALL_MS;
    GENERATING_STALL_MS_RECORD = GENERATING_STALL_MS;
    GENERATING_FLIP_CAP_MS_RECORD = GENERATING_FLIP_CAP_MS;
    isHighThinkingRecord = isHighThinking;
    let lastDomSignature = null;
    let lastContentSignature = null;
    let prevIsGenerating = null;
    let lastStatusText = null;
    lastThoughtText = '';
    let accordionExpanded = false;
    let lastOverlayCheck = 0;
    // PLUG-411 / PLUG-413: stall window for thinking: "high" — starts at the first
    // poll without a stop button and without an answer, is not extended by progress
    // signals (spinner / isGenerating / domSig), resets when the stop button
    // reappears or finished content is captured, and is skipped while the stop
    // button is visible (the turn then waits for the stop press, the session cap or
    // a finished answer instead of declaring a stall).
    highWindowStart = null;
    maxStopGapMs = null;
    // PLUG-413: whether the last poll that found the target reported finished
    // content (text / image / generated file, §4.2). Used after the target is lost:
    // the answer counts as captured only from real content, never from raw
    // pending-response chrome ("Searching the web…", "Show thinking…").
    let lastHadFinishedContent = false;
    let completedSuccessfully = false;
    let lastSuccessfulStatus = null;
    let lastConfirmedStopButton = null;
    const maxDownloadCount = numEnv(['WEB_GEMINI_MAX_DOWNLOAD_COUNT', 'ARGON_MAX_DOWNLOAD_COUNT'], 5);
    const attemptBudget = Math.max(8, maxDownloadCount * 2);
    const attemptsState = { tries: 0 };

    // PLUG-381 (r42): one budget helper for every CDP/eval call inside the
    // generation window — each gets only the remaining session budget. On
    // exhaustion the call resolves GEN_BUDGET_EXHAUSTED and the loop unwinds
    // to the shared cap path instead of waiting on a stuck evaluate (the
    // while-condition is only re-checked between iterations, so an unbounded
    // call would otherwise wait past SESSION_CAP_MS forever).
    const genRemainingMs = () => Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
    const genCall = (fn) => withinBudget(fn, genRemainingMs());
    // inner-agent §7.4.6 r22 «Ход с ошибкой сайта»: один повтор за ход.
    let siteErrorRetries = 0;
    const SITE_ERROR_ACCEPT_MS = 10_000;
    const siteErrorFail = async (accepted) => {
      const evidence = await collectStallEvidence('site-error', { code: 'WEB_GEMINI_SITE_ERROR' });
      const e = new Error(accepted
        ? 'site error: the page showed an error block in the response again after one retry'
        : 'site error: the page showed an error block in the response and the retry was not accepted');
      e.code = 'WEB_GEMINI_SITE_ERROR';
      if (evidence) e.stallEvidence = evidence;
      return e;
    };

    while (Date.now() - streamStartTime < SESSION_CAP_MS) {
      await throwIfCancelled();
      await page.waitForTimeout(POLL_INTERVAL_MS);
      if (Date.now() - lastOverlayCheck >= 2000) {
        lastOverlayCheck = Date.now();
        const overlayRes = await genCall(() => safeDismissOverlays(page, overlayOpts));
        if (overlayRes === GEN_BUDGET_EXHAUSTED) {
          completedSuccessfully = false;
          break;
        }
      }

      const statusProbe = await genCall(() => safeEval(page,
        ({ idx, promptPrefix, fnSrc, checkSrc, fileScanSrc, mcTextSrc, statusSelector, detectOnly }) => {
          if (fnSrc && window.__webGeminiFindTurnTargetSrc !== fnSrc) {
            // Safe driver evaluation: fnSrc is findTurnTarget.toString() from gemini-driver.js
            window.__webGeminiFindTurnTarget = (0, eval)('(' + fnSrc + ')');
            window.__webGeminiFindTurnTargetSrc = fnSrc;
          }
          if (checkSrc && window.__webGeminiCheckTurnStatusSrc !== checkSrc) {
            // Safe driver evaluation: checkSrc is checkTurnStatus.toString() from gemini-driver.js
            window.__webGeminiCheckTurnStatus = (0, eval)('(' + checkSrc + ')');
            window.__webGeminiCheckTurnStatusSrc = checkSrc;
          }
          if (mcTextSrc && window.__webGeminiExtractMessageContentAnswerTextSrc !== mcTextSrc) {
            window.__webGeminiExtractMessageContentAnswerText = (0, eval)('(' + mcTextSrc + ')');
            window.__webGeminiExtractMessageContentAnswerTextSrc = mcTextSrc;
          }
          window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
          // Safe driver evaluation: fileScanSrc is
          // findGeneratedFileCandidates.toString() from gemini-driver.js —
          // checkTurnStatus считает файл готовым по тому же фильтру, что и
          // collectGeneratedFiles/postCheck (§4.2/§4.5, аудит PLUG-381).
          if (fileScanSrc && window.__webGeminiFindGeneratedFileCandidatesSrc !== fileScanSrc) {
            window.__webGeminiFindGeneratedFileCandidates = (0, eval)('(' + fileScanSrc + ')');
            window.__webGeminiFindGeneratedFileCandidatesSrc = fileScanSrc;
          }
          const checkFn = window.__webGeminiCheckTurnStatus;
          if (checkFn) {
            return checkFn(document, idx, promptPrefix, { detectOnly: Boolean(detectOnly), statusSelector });
          }
          const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
          const target = fn ? fn(document, idx, promptPrefix) : null;
          if (!target) return null;
          const mc = target.querySelector('message-content');
          const extractFn = window.__webGeminiExtractMessageContentAnswerText;
          const mcText = mc ? (extractFn ? extractFn(mc, statusSelector) : '') : null;
          const src = mc ? 'mc' : 'raw';
          const childCount = target.querySelectorAll('*').length;
          return {
            targetFound: true,
            hasStopButton: document.querySelector('button[aria-label*="Stop" i]:not(bard-sidenav *), button[aria-label*="Остановить" i]:not(bard-sidenav *)') !== null,
            isBusyOrThinking: false,
            hasFinishedContent: (mcText || '').trim().length > 0,
            hasActionButtons: false,
            hasActiveThinkingOrTool: false,
            statusText: null,
            thoughtText: null,
            childCount,
            contentChildCount: childCount,
            targetTextLength: (target.innerText || '').length,
            currentText: { src, text: mc ? (mcText || '') : ((target.innerText || '')) },
          };
        },
        {
          idx: initialCount,
          promptPrefix,
          fnSrc: findTurnTarget.toString(),
          checkSrc: checkTurnStatus.toString(),
          fileScanSrc: findGeneratedFileCandidates.toString(),
          mcTextSrc: extractMessageContentAnswerText.toString(),
          statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
          detectOnly: Boolean(requireFullDelivery),
        }
      )).catch((err) => {
        if (isContextDestroyed(err)) return null;
        throw err;
      });
      if (statusProbe === GEN_BUDGET_EXHAUSTED) {
        // Исчерпание бюджета основной DOM-пробы — тоже неудачная проба
        // статуса (§2.3): без отметки сообщение потолка теряет диагностику
        // сбоя пробы при успешном итоговом запросе Stop. lastTargetFound
        // остаётся от последней успешной пробы и здесь не затирается.
        probeFailedAt = Date.now();
        completedSuccessfully = false;
        break;
      }
      const status = statusProbe;

      if (status !== null) {
        lastSuccessfulStatus = status;
        probeFailedAt = null;
        lastTargetFound = Boolean(status.targetFound);
        if (status.targetFound && status.hasFinishedContent) {
          prevTargetHadFinishedContent = true;
        }
      } else {
        probeFailedAt = Date.now();
      }

      // §7.4.6 r22 п. 2–4: блок ошибки сайта с кнопкой повтора в элементе
      // ответа — без ожидания STALL_MS: одно нажатие, до 10 с на переход;
      // повторная ошибка после перехода или непринятый повтор — отказ.
      if (status && status.targetFound && status.siteError) {
        if (siteErrorRetries >= 1) throw await siteErrorFail(true);
        siteErrorRetries += 1;
        const clicked = await genCall(() => safeEval(page, clickSiteErrorRetry,
          { idx: initialCount, promptPrefix, fnSrc: findTurnTarget.toString() })).catch(() => false);
        driverLog('driver:site-error-retry', { account: accountId || null, clicked: clicked === true });
        // Бюджет генерации кончился во время нажатия или ожидания перехода —
        // это ветка потолка (stream timeout), а не отказ сайта.
        let budgetOut = clicked === GEN_BUDGET_EXHAUSTED;
        let accepted = false;
        const acceptDeadline = Date.now() + SITE_ERROR_ACCEPT_MS;
        while (clicked === true && !accepted && Date.now() < acceptDeadline) {
          await throwIfCancelled();
          await page.waitForTimeout(500);
          const after = await genCall(() => safeEval(page, ({ idx, promptPrefix, detectOnly, statusSelector }) => {
            const checkFn = window.__webGeminiCheckTurnStatus;
            return checkFn ? checkFn(document, idx, promptPrefix, { detectOnly: Boolean(detectOnly), statusSelector }) : null;
          }, { idx: initialCount, promptPrefix, detectOnly: Boolean(requireFullDelivery), statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR }))
            .catch(() => null);
          if (after === GEN_BUDGET_EXHAUSTED) {
            budgetOut = true;
            break;
          }
          if (after && typeof after === 'object' && 'siteError' in after &&
              (!after.siteError || after.hasStopButton || after.isBusyOrThinking)) accepted = true;
        }
        if (budgetOut) {
          completedSuccessfully = false;
          break;
        }
        if (!accepted) throw await siteErrorFail(false);
        lastProgressTime = Date.now();
        lastContentProgressTime = lastProgressTime;
        signFlips = 0;
        prevIsGenerating = null;
        lastDomChangeAt = lastProgressTime;
        highWindowStart = null;
        stableStartTime = null;
        continue;
      }

      if (status && status.statusText && status.statusText !== lastStatusText) {
        lastStatusText = status.statusText;
        lastThoughtTime = Date.now();
        if (onThoughtChunk && typeof onThoughtChunk === 'function') {
          onThoughtChunk(status.statusText + '\n');
        }
      }

      if (status && status.targetFound && !accordionExpanded) {
        const expanded = await genCall(() => safeEval(page, ({ idx, promptPrefix, fnSrc }) => {
          const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
          const target = fn ? fn(document, idx, promptPrefix) : null;
          if (!target) return false;
          const thoughts = target.querySelectorAll ? target.querySelectorAll('model-thoughts') : [];
          if (!thoughts.length) return false;
          const mt = thoughts[0];
          const btn = mt.querySelector ? (mt.querySelector('button[aria-expanded], [role="button"][aria-expanded], [aria-expanded]') || mt.querySelector('button, [role="button"]')) : null;
          if (btn) {
            if (btn.getAttribute('aria-expanded') === 'true') {
              return true;
            }
            btn.click();
            return true;
          }
          return true;
        }, { idx: initialCount, promptPrefix, fnSrc: findTurnTarget.toString() })).catch(() => false);
        if (expanded === GEN_BUDGET_EXHAUSTED) {
          completedSuccessfully = false;
          break;
        }
        if (expanded) {
          accordionExpanded = true;
        }
      }

      if (status && status.thoughtText && status.thoughtText.length > lastThoughtText.length) {
        lastThoughtTime = Date.now();
        if (status.thoughtText.startsWith(lastThoughtText)) {
          const delta = status.thoughtText.slice(lastThoughtText.length);
          if (delta && onThoughtChunk && typeof onThoughtChunk === 'function') {
            onThoughtChunk(delta);
          }
        } else {
          if (onThoughtChunk && typeof onThoughtChunk === 'function') {
            onThoughtChunk(status.thoughtText);
          }
        }
        lastThoughtText = status.thoughtText;
      }

      let stopQueryFailed = false;
      let stopButton = null;
      let stopButtonActive = false;
      try {
        stopButton = await genCall(() => findActiveStopHandle(page, STOP_BUTTON_SELECTOR));
        if (stopButton === GEN_BUDGET_EXHAUSTED) {
          completedSuccessfully = false;
          break;
        }
        if (stopButton) {
          stopButtonActive = true;
        }
      } catch (err) {
        if (isContextDestroyed(err)) {
          stopQueryFailed = true;
        } else {
          throw err;
        }
      }

      const now = Date.now();
      const stopProbeSucceeded = status !== null || !stopQueryFailed;
      if (stopProbeSucceeded) {
        lastConfirmedStopButton = Boolean(status?.hasStopButton || (stopButton && stopButtonActive));
      }
      const hasStopButton = Boolean(lastConfirmedStopButton);
      const isBusyOrThinking = status !== null
        ? Boolean(status.isBusyOrThinking)
        : Boolean(lastSuccessfulStatus?.isBusyOrThinking);
      const isGenerating = hasStopButton || isBusyOrThinking;
      lastKnownIsGenerating = isGenerating;

      const wasGenerating = prevIsGenerating;
      if (wasGenerating === true || (wasGenerating === null && isGenerating)) {
        maxQuietMs = Math.max(maxQuietMs, Math.max(0, now - lastProgressTime));
      }
      const generatingFlipped = wasGenerating !== null && isGenerating !== wasGenerating;
      prevIsGenerating = isGenerating;
      if (generatingFlipped) {
        signFlips += 1;
        lastProgressTime = now;
      }

      // PLUG-411 / PLUG-413 / PLUG-381 (r35.2): stall-window predicate for thinking: "high". While the
      // stop button is visible the turn may not be stalled (author-driven); the
      // window starts at the first poll without a stop button and without an answer
      // and is not extended by spinner / isGenerating / domSig progress signals.
      // PLUG-413 / PLUG-381 (r35.3): while the target is found, answer is hasFinishedContent (§4.2).
      // For a lost target, captured content is message-content text (lastSrc === 'mc') in the
      // driver's buffer OR files already collected by collectGeneratedFiles (generatedFiles).
      // Files are collected post-turn on a living DOM node (§4.5); the target may vanish on the
      // final probe after collection or between rescans, and a saved file is then deliverable.
      // An uncollected file card or image is NOT captured content: a lost target without
      // captured content is an uncompleted turn subject to the STALL_MS window (§2.3 п.3)
      // resulting in WEB_GEMINI_STALLED with 'response element lost'.
      const hasCapturedMcText = () =>
        Boolean(lastSrc === 'mc' && lastText && lastText.trim().length > 0);
      const hasCollectedFiles = () =>
        Boolean(generatedFiles && generatedFiles.length > 0);
      const hasCapturedContent = () =>
        Boolean(hasCapturedMcText() || hasCollectedFiles());

      const answered = () =>
        Boolean(
          status && status.targetFound
            ? status.hasFinishedContent
            : hasCapturedContent()
        );
      const closeHighWindow = (atMs) => {
        if (isHighThinking && highWindowStart !== null) {
          const gap = Math.max(0, atMs - highWindowStart);
          maxStopGapMs = maxStopGapMs === null ? gap : Math.max(maxStopGapMs, gap);
          highWindowStart = null;
        }
      };
      const highStalled = () => {
        if (hasStopButton) {
          closeHighWindow(now);
          return false;
        }
        if (!stopProbeSucceeded) {
          highWindowStart = null;
          return false;
        }
        if (answered()) {
          closeHighWindow(now);
          return false;
        }
        if (highWindowStart === null) highWindowStart = now;
        return now - highWindowStart >= STALL_MS;
      };

      const evaluateStall = (noSigns) => {
        if (isHighThinking) {
          return highStalled() ? { trigger: 'no-stop', thresholdMs: STALL_MS } : null;
        }
        if (isGenerating) {
          if (now - lastProgressTime >= GENERATING_STALL_MS) {
            return { trigger: 'silent', thresholdMs: GENERATING_STALL_MS };
          }
          if (now - lastContentProgressTime >= GENERATING_FLIP_CAP_MS) {
            return { trigger: 'flip-cap', thresholdMs: GENERATING_FLIP_CAP_MS };
          }
          return null;
        }
        if (noSigns) {
          if (now - lastProgressTime >= STALL_MS) {
            return { trigger: 'no-signs', thresholdMs: STALL_MS };
          }
          if (now - lastContentProgressTime >= GENERATING_FLIP_CAP_MS) {
            return { trigger: 'flip-cap', thresholdMs: GENERATING_FLIP_CAP_MS };
          }
        }
        return null;
      };

      if (!status || !status.targetFound) {
        stableStartTime = null;
        if (prevTargetHadFinishedContent) {
          lastProgressTime = now;
          if (highWindowStart === null) highWindowStart = now;
          prevTargetHadFinishedContent = false;
        }
        // Цель потеряна и захваченного контента нет — ждать до потолка
        // сессии бессмысленно: fail fast, как при застрявшей генерации.
        // Содержимым считается текст message-content (PLUG-381) или уже
        // успешно собранные файлы (PLUG-381 r35.3, §2.3 п.2). Несобранные
        // карточки контентом не считаются.
        const lostWithoutContent = stopProbeSucceeded && !isGenerating && !hasCapturedContent();
        // PLUG-381 / PLUG-597: порог состояния для low/medium (GENERATING_STALL_MS / STALL_MS / GENERATING_FLIP_CAP_MS);
        // thinking: "high" использует окно PLUG-411/PLUG-413.
        const stallHit = evaluateStall(lostWithoutContent);
        if (stallHit) {
          const evidence = await collectStallEvidence('target-lost', {
            code: 'WEB_GEMINI_STALLED',
            trigger: stallHit.trigger,
            triggerStallMs: stallHit.thresholdMs,
          });
          await stopGeneration(page);
          const e = new Error(`generation stalled — response element lost, no progress for ${Math.round(stallHit.thresholdMs / 1000)}s`);
          e.code = 'WEB_GEMINI_STALLED';
          if (evidence) e.stallEvidence = evidence;
          throw e;
        }
        // §2.3 п.2 (thinking: high): target lost AFTER a captured answer and with
        // no stop button — completion with the captured content, not a stall.
        // With the stop button visible the generation is still running (a brief
        // target loss during a DOM re-render) — keep polling, never truncate.
        // low/medium keep the previous behaviour (keep polling until the target
        // returns, a stall or the cap).
        // Blocker 1: require successful probe confirming absence of Stop button / busy
        if (isHighThinking && status !== null && !stopQueryFailed && !hasStopButton && !isBusyOrThinking && answered()) {
          if (Date.now() - streamStartTime < SESSION_CAP_MS) {
            completedSuccessfully = true;
            break;
          }
        }
        continue;
      }

      let hadProgress = false;
      let hadContentProgress = false;
      const currentText = status.currentText;
      if (firstTextMs === null && currentText !== null && currentText.src === 'mc' && currentText.text.trim().length > 0) {
        firstTextMs = Math.max(0, now - streamStartTime);
      }
      if (currentText !== null && currentText.text.length) {
        if (currentText.src !== lastSrc || !currentText.text.startsWith(lastText)) {
          lastText = '';
        }
        if (currentText.src !== lastSrc) {
          hadProgress = true;
          hadContentProgress = true;
        }
        lastSrc = currentText.src;
        if (currentText.text.length > lastText.length) {
          const chunk = currentText.text.slice(lastText.length);
          // 'raw' pre-mc text carries "Show thinking…" chrome — stream it as
          // the answer's tail later via the mc prefix replay instead.
          if (currentText.src === 'mc' && onChunk && typeof onChunk === 'function') {
            onChunk(chunk);
          }
          lastText = currentText.text;
          stableStartTime = null;
          hadProgress = true;
          hadContentProgress = true;
        }
      }

      const effectiveStatus = {
        ...status,
        hasStopButton,
      };

      // PLUG-407: активный индикатор мышления/инструмента продлевает дедлайн
      // стола строго пока видна stop-кнопка. Без stop-кнопки (awaitingContent)
      // или без цели индикатор стол не продлевает.
      const activeThinkingWithStop = Boolean(hasStopButton && effectiveStatus.hasActiveThinkingOrTool);
      if (activeThinkingWithStop) {
        hadProgress = true;
        hadContentProgress = true;
      }

      // targetTextLength ловит рост соседних model-thoughts на длинном
      // "Thinking": текст ответа не меняется, но прогресс в DOM идёт.
      const domSig = `${Boolean(effectiveStatus.hasStopButton)}:${Boolean(effectiveStatus.isBusyOrThinking)}:${Boolean(effectiveStatus.hasFinishedContent)}:${Boolean(effectiveStatus.hasActionButtons)}:${Boolean(effectiveStatus.hasActiveThinkingOrTool)}:${effectiveStatus.statusText ?? ''}:${status.childCount ?? 0}:${status.targetTextLength ?? 0}:${currentText?.src ?? ''}`;
      if (lastDomSignature === null) {
        lastDomSignature = domSig;
      } else if (domSig !== lastDomSignature) {
        lastDomSignature = domSig;
        lastDomChangeAt = now;
        hadProgress = true;
      }

      // PLUG-597: contentSig excludes hasStopButton, isBusyOrThinking, and busySelector subtrees
      // from childCount; hasActiveThinkingOrTool counts only together with hasStopButton.
      const contentChildCount = status.contentChildCount ?? status.childCount ?? 0;
      const contentSig = `${Boolean(effectiveStatus.hasFinishedContent)}:${Boolean(effectiveStatus.hasActionButtons)}:${activeThinkingWithStop}:${effectiveStatus.statusText ?? ''}:${contentChildCount}:${status.targetTextLength ?? 0}:${currentText?.src ?? ''}`;
      if (lastContentSignature === null) {
        lastContentSignature = contentSig;
      } else if (contentSig !== lastContentSignature) {
        lastContentSignature = contentSig;
        hadContentProgress = true;
      }

      if (hadProgress) {
        lastProgressTime = now;
      }
      if (hadContentProgress) {
        lastContentProgressTime = now;
        signFlips = 0;
      }

      // Стол — и в активной генерации, и в послегенерационном лимбе:
      // stop-кнопка ушла, но готового контента так и нет — не висеть до cap.
      const awaitingContent = !isGenerating && !effectiveStatus.hasFinishedContent;
      const stallHit = evaluateStall(awaitingContent);
      if (stallHit) {
        const evidence = await collectStallEvidence('target-found', {
          code: 'WEB_GEMINI_STALLED',
          trigger: stallHit.trigger,
          triggerStallMs: stallHit.thresholdMs,
        });
        await stopGeneration(page);
        const e = new Error(`generation stalled — no progress for ${Math.round(stallHit.thresholdMs / 1000)}s`);
        e.code = 'WEB_GEMINI_STALLED';
        if (evidence) e.stallEvidence = evidence;
        throw e;
      }

      if (!effectiveStatus.hasStopButton && !effectiveStatus.isBusyOrThinking && effectiveStatus.hasFinishedContent) {
        if (stableStartTime === null) {
          stableStartTime = Date.now();
        } else {
          const stableMs = Date.now() - stableStartTime;
          if (isTurnComplete(effectiveStatus, { stableMs, stableDurationMs: STABLE_DURATION_MS, fallbackDurationMs: STABLE_FALLBACK_MS })) {
            // 1. Probe target existence to distinguish missing target, probe failure, and live node without text.
            const preRemainingBudget1 = Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
            if (preRemainingBudget1 <= 0) {
              completedSuccessfully = false;
              break;
            }

            let targetAlive = false;
            let targetProbeErr = null;
            let probeHasStop = false;
            let probeIsBusy = false;
            try {
              const probeRes = await genCall(() =>
                safeEval(page,
                  ({ idx, promptPrefix, fnSrc, stopBtnSelector, busySelector }) => {
                    const stopEls = document.querySelectorAll ? document.querySelectorAll(stopBtnSelector) : (document.querySelector ? [document.querySelector(stopBtnSelector)].filter(Boolean) : []);
                    let hasStop = false;
                    for (const el of stopEls) {
                      if (!el.disabled && (!el.getAttribute || (el.getAttribute('disabled') === null && el.getAttribute('aria-disabled') !== 'true'))) {
                        hasStop = true;
                        break;
                      }
                    }

                    const parentOf = (el) => (el ? el.parentElement || el.parentNode || el.parent || null : null);
                    const isInsideThoughts = (el) => {
                      if (!el) return false;
                      if (el.closest) {
                        try {
                          if (el.closest('model-thoughts')) return true;
                        } catch {}
                      }
                      for (let p = el; p; p = parentOf(p)) {
                        if ((p.tagName || '').toLowerCase() === 'model-thoughts') return true;
                      }
                      return false;
                    };

                    let isBusy = false;
                    if (document.querySelectorAll) {
                      const busyEls = Array.from(document.querySelectorAll(
                        '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
                      ));
                      if (busyEls.some((el) => !isInsideThoughts(el))) isBusy = true;
                    } else if (document.querySelector) {
                      const el = document.querySelector(
                        '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
                      );
                      if (el && !isInsideThoughts(el)) isBusy = true;
                    }

                    const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
                    if (!fn) return { alive: false, hasStop, isBusy };
                    const target = fn(document, idx, promptPrefix);
                    if (target) {
                      if (target.getAttribute && target.getAttribute('aria-busy') === 'true') {
                        isBusy = true;
                      }
                      const innerBusyList = Array.from(target.querySelectorAll ? target.querySelectorAll(busySelector) : []);
                      if (innerBusyList.some((el) => !isInsideThoughts(el))) {
                        isBusy = true;
                      }
                    }
                    const alive = Boolean(target && (target.tagName || '').toLowerCase() !== 'pending-response');
                    return { alive, hasStop, isBusy };
                  },
                  { idx: initialCount, promptPrefix, fnSrc: findTurnTarget.toString(), stopBtnSelector: STOP_BUTTON_SELECTOR, busySelector: BUSY_INDICATOR_SELECTOR }
                )
              ).catch((err) => {
                if (isContextDestroyed(err)) {
                  targetProbeErr = err;
                  probeFailedAt = Date.now();
                  return null;
                }
                throw err;
              });

              if (probeRes === GEN_BUDGET_EXHAUSTED) {
                completedSuccessfully = false;
                break;
              }

              if (targetProbeErr !== null) {
                probeFailedAt = Date.now();
                stableStartTime = null;
                continue;
              }

              if (probeRes === null && Date.now() - streamStartTime >= SESSION_CAP_MS) {
                completedSuccessfully = false;
                break;
              }

              if (probeRes) {
                if (typeof probeRes === 'object' && probeRes !== null) {
                  targetAlive = Boolean(probeRes.alive);
                  probeHasStop = Boolean(probeRes.hasStop);
                  probeIsBusy = Boolean(probeRes.isBusy);
                } else {
                  targetAlive = Boolean(probeRes);
                  probeHasStop = effectiveStatus.hasStopButton;
                  probeIsBusy = effectiveStatus.isBusyOrThinking;
                }
                lastTargetFound = targetAlive;
                if (probeHasStop) {
                  lastConfirmedStopButton = true;
                }
              }
            } catch (err) {
              if (isContextDestroyed(err)) {
                targetProbeErr = err;
                probeFailedAt = Date.now();
                stableStartTime = null;
                continue;
              } else {
                throw err;
              }
            }

            if (probeHasStop || probeIsBusy) {
              stableStartTime = null;
              continue;
            }

            if (!targetAlive) {
              lastTargetFound = false;
              prevTargetHadFinishedContent = false;
              // §2.3 п. 2: Captured content before loss allows completion only if thinking: high and stop/busy absent
              if (isHighThinking && (hasCapturedMcText() || hasCollectedFiles()) && !probeHasStop && !probeIsBusy) {
                completedSuccessfully = true;
                break;
              }
              // Target lost without captured content -> resume lost-target polling within STALL_MS window (§2.3 п.3)
              stableStartTime = null;
              lastProgressTime = Date.now();
              if (highWindowStart === null) highWindowStart = Date.now();
              continue;
            }

            lastTargetFound = true;
            probeFailedAt = null;

            const applyFinalMcText = (finalText) => {
              if (finalText === null || finalText === undefined) return false;
              if (finalText.trim().length === 0) return false;
              if (firstTextMs === null && streamStartTime !== null) {
                firstTextMs = Math.max(0, Date.now() - streamStartTime);
              }
              const prevText = lastText;
              const prevSrc = lastSrc;
              if (lastSrc !== 'mc' || !finalText.startsWith(lastText)) {
                lastText = '';
              }
              lastSrc = 'mc';
              if (finalText.length > lastText.length) {
                const chunk = finalText.slice(lastText.length);
                if (onChunk && typeof onChunk === 'function') {
                  onChunk(chunk);
                }
                lastText = finalText;
              }
              const changed = lastSrc !== prevSrc || lastText !== prevText;
              if (changed) {
                lastContentProgressTime = Date.now();
                signFlips = 0;
              }
              return changed;
            };

            // 2. Target is live: capture latest message-content text
            const preRemainingBudget2 = Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
            if (preRemainingBudget2 <= 0) {
              completedSuccessfully = false;
              break;
            }
            try {
              const finalText = await genCall(() =>
                safeEval(page,
                  ({ idx, promptPrefix, fnSrc, mcTextSrc, statusSelector }) => {
                    if (mcTextSrc && window.__webGeminiExtractMessageContentAnswerTextSrc !== mcTextSrc) {
                      window.__webGeminiExtractMessageContentAnswerText = (0, eval)('(' + mcTextSrc + ')');
                      window.__webGeminiExtractMessageContentAnswerTextSrc = mcTextSrc;
                    }
                    window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
                    const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
                    if (!fn) return null;
                    const target = fn(document, idx, promptPrefix);
                    if (!target) return null;
                    const mc = target.querySelector('message-content');
                    const extractFn = window.__webGeminiExtractMessageContentAnswerText;
                    return mc ? (extractFn ? extractFn(mc, statusSelector) : '') : null;
                  },
                  {
                    idx: initialCount,
                    promptPrefix,
                    fnSrc: findTurnTarget.toString(),
                    mcTextSrc: extractMessageContentAnswerText.toString(),
                    statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
                  }
                )
              ).catch((err) => {
                if (isContextDestroyed(err)) return null;
                throw err;
              });

              if (finalText === GEN_BUDGET_EXHAUSTED) {
                completedSuccessfully = false;
                break;
              }

              if (finalText === null && Date.now() - streamStartTime >= SESSION_CAP_MS) {
                completedSuccessfully = false;
                break;
              }

              if (applyFinalMcText(finalText)) {
                hadProgress = true;
                lastProgressTime = Date.now();
                stableStartTime = null;
                continue;
              }
            } catch {}

            // Check budget before collecting files (Blocker 5)
            if (Date.now() - streamStartTime >= SESSION_CAP_MS) {
              completedSuccessfully = false;
              break;
            }

            // 3. Collect files if requested
            let collFiles = [];
            let collSkipped = [];
            let collHasFile = false;
            let scannedCandsSig = '';
            if (downloadsDir || requireFullDelivery) {
              const coll = await collectGeneratedFiles(page, {
                dir: downloadsDir,
                sessionId: sessionId || returnedConvId || 'dl',
                turnIndex: initialCount,
                promptPrefix,
                throwIfCancelled,
                detectOnly: requireFullDelivery,
                alreadyDownloadedCount: generatedFiles.length,
                downloadedCandidateIds,
                attemptBudget,
                attemptsState,
                deadline: streamStartTime + SESSION_CAP_MS,
              }).catch((err) => {
                console.warn('[gemini] collectGeneratedFiles error:', err && err.message);
                return { files: [], skipped: [], candidates: [] };
              });
              collFiles = coll.files || [];
              collSkipped = coll.skipped || [];
              collHasFile = Boolean(coll.hasGeneratedFile);
              if (Array.isArray(coll.candidates)) {
                scannedCandsSig = candidatesSignature(coll.candidates);
              } else if (collHasFile) {
                scannedCandsSig = `hasFile:${collFiles.length}`;
              }

              // Accumulate successful downloads at turn level (§4.5 & blocker 3)
              const maxDownloadCount = numEnv(['WEB_GEMINI_MAX_DOWNLOAD_COUNT', 'ARGON_MAX_DOWNLOAD_COUNT'], 5);
              for (const f of collFiles) {
                if (generatedFiles.length >= maxDownloadCount) break;
                const already = generatedFiles.some((ex) => (ex.path && f.path && ex.path === f.path) || (ex.candidateId && f.candidateId && ex.candidateId === f.candidateId));
                if (!already) {
                  generatedFiles.push(f);
                }
              }
              for (const s of collSkipped) {
                const already = skippedDownloads.some((ex) => ex.name === s.name && ex.reason === s.reason);
                if (!already) {
                  skippedDownloads.push(s);
                }
              }
            }

            // Check budget immediately after collecting files (Blocker 1)
            if (Date.now() - streamStartTime >= SESSION_CAP_MS) {
              completedSuccessfully = false;
              break;
            }

            // 4. Final check for latest message-content text before confirming completion
            try {
              const remainingBudget = Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
              if (remainingBudget <= 0) {
                completedSuccessfully = false;
                break;
              }
              const finalText = await genCall(() =>
                safeEval(page,
                  ({ idx, promptPrefix, fnSrc, mcTextSrc, statusSelector }) => {
                    if (mcTextSrc && window.__webGeminiExtractMessageContentAnswerTextSrc !== mcTextSrc) {
                      window.__webGeminiExtractMessageContentAnswerText = (0, eval)('(' + mcTextSrc + ')');
                      window.__webGeminiExtractMessageContentAnswerTextSrc = mcTextSrc;
                    }
                    window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
                    const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
                    if (!fn) return null;
                    const target = fn(document, idx, promptPrefix);
                    if (!target) return null;
                    const mc = target.querySelector('message-content');
                    const extractFn = window.__webGeminiExtractMessageContentAnswerText;
                    return mc ? (extractFn ? extractFn(mc, statusSelector) : '') : null;
                  },
                  {
                    idx: initialCount,
                    promptPrefix,
                    fnSrc: findTurnTarget.toString(),
                    mcTextSrc: extractMessageContentAnswerText.toString(),
                    statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
                  }
                )
              ).catch((err) => {
                if (isContextDestroyed(err)) return null;
                throw err;
              });
              if (finalText === GEN_BUDGET_EXHAUSTED) {
                completedSuccessfully = false;
                break;
              }
              if (applyFinalMcText(finalText)) {
                hadProgress = true;
                lastProgressTime = Date.now();
                stableStartTime = null;
                continue;
              }
            } catch {}

            // 5. Verify post-scan / final target survival inside the loop
            const runPostCheckProbe = async () => {
              return safeEval(page,
                ({ idx, promptPrefix, fnSrc, stopBtnSelector, busySelector, actionSelector, detectOnly, fileScanSrc, mcTextSrc, statusSelector }) => {
                  if (mcTextSrc && window.__webGeminiExtractMessageContentAnswerTextSrc !== mcTextSrc) {
                    window.__webGeminiExtractMessageContentAnswerText = (0, eval)('(' + mcTextSrc + ')');
                    window.__webGeminiExtractMessageContentAnswerTextSrc = mcTextSrc;
                  }
                  window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
                  const stopEls = document.querySelectorAll ? document.querySelectorAll(stopBtnSelector) : (document.querySelector ? [document.querySelector(stopBtnSelector)].filter(Boolean) : []);
                  let hasStop = false;
                  for (const el of stopEls) {
                    if (!el.disabled && (!el.getAttribute || (el.getAttribute('disabled') === null && el.getAttribute('aria-disabled') !== 'true'))) {
                      hasStop = true;
                      break;
                    }
                  }

                  const parentOf = (el) => (el ? el.parentElement || el.parentNode || el.parent || null : null);
                  const isInsideThoughts = (el) => {
                    if (!el) return false;
                    if (el.closest) {
                      try {
                        if (el.closest('model-thoughts')) return true;
                      } catch {}
                    }
                    for (let p = el; p; p = parentOf(p)) {
                      if ((p.tagName || '').toLowerCase() === 'model-thoughts') return true;
                    }
                    return false;
                  };

                  const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
                  if (!fn) {
                    return {
                      alive: false,
                      hasStop,
                      isBusy: false,
                      hasFinishedContent: false,
                      hasActionButtons: false,
                      hasFile: false,
                      fileCands: [],
                      candsSig: '',
                      mcText: null,
                    };
                  }
                  const target = fn(document, idx, promptPrefix);
                  let isBusy = false;
                  if (target) {
                    if (target.getAttribute && target.getAttribute('aria-busy') === 'true') {
                      isBusy = true;
                    }
                    const innerBusyList = Array.from(target.querySelectorAll ? target.querySelectorAll(busySelector) : []);
                    if (innerBusyList.some((el) => !isInsideThoughts(el))) {
                      isBusy = true;
                    }
                    if (!isBusy && document.querySelectorAll) {
                      const globalBusyList = Array.from(document.querySelectorAll(
                        '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
                      ));
                      if (globalBusyList.some((el) => !isInsideThoughts(el))) {
                        isBusy = true;
                      }
                    } else if (!isBusy && document.querySelector) {
                      const el = document.querySelector(
                        '.conversation-container [aria-busy="true"], main [aria-busy="true"], .input-area [aria-busy="true"]'
                      );
                      if (el && !isInsideThoughts(el)) isBusy = true;
                    }
                  }
                  if (!target || (target.tagName || '').toLowerCase() === 'pending-response') {
                    return {
                      alive: false,
                      hasStop,
                      isBusy,
                      hasFinishedContent: false,
                      hasActionButtons: false,
                      hasFile: false,
                      fileCands: [],
                      candsSig: '',
                      mcText: null,
                    };
                  }

                  const hasActionButtons = Boolean(target.querySelector && target.querySelector(actionSelector) !== null);

                  const mc = target.querySelector ? target.querySelector("message-content") : null;
                  const extractFn = window.__webGeminiExtractMessageContentAnswerText;
                  const mcText = mc ? (extractFn ? extractFn(mc, statusSelector) : '') : null;
                  const hasText = mc ? ((mcText || '').trim().length > 0) : false;
                  const hasImg = target.querySelector ? (target.querySelector(
                    'generated-image, img.generated-image, message-content img, .image-container img[src*="googleusercontent"], .image-container img[src*="blob:"], .image-container img[src*="data:image"]'
                  ) !== null) : false;

                  // Кеш живёт до перезагрузки вкладки — при продолжении чата
                  // без навигации старая версия сканера сохраняла бы старый
                  // дедуп; ключ версионируем по исходнику.
                  if (fileScanSrc && window.__webGeminiFindGeneratedFileCandidatesSrc !== fileScanSrc) {
                    window.__webGeminiFindGeneratedFileCandidates = (0, eval)('(' + fileScanSrc + ')');
                    window.__webGeminiFindGeneratedFileCandidatesSrc = fileScanSrc;
                  }
                  const scanFn = window.__webGeminiFindGeneratedFileCandidates || window.__argonFindGeneratedFileCandidates;
                  let fileCands = [];
                  if (scanFn && target) {
                    fileCands = scanFn(target, { detectOnly, tagAttr: false });
                  }
                  const hasFile = Array.isArray(fileCands) && fileCands.length > 0;
                  const candSig = (c) => {
                    if (!c) return '';
                    const idPart = c.cardId
                      ? `card:${c.cardId}${c.nodeUid ? `:uid:${c.nodeUid}` : ''}`
                      : (c.nodeUid ? `uid:${c.nodeUid}` : '');
                    return `${c.kind}:${idPart}:${c.nodeUid ? '' : (c.name || '').trim()}:${c.href || ''}:${Boolean(c.canClick)}`;
                  };
                  const candsSig = Array.isArray(fileCands) ? fileCands.map(candSig).sort().join('|') : '';

                  const hasFinishedContent = hasText || hasImg || hasFile;

                  return {
                    alive: true,
                    hasStop,
                    isBusy,
                    hasFinishedContent,
                    hasActionButtons,
                    hasFile,
                    fileCands,
                    candsSig,
                    mcText,
                  };
                },
                {
                  idx: initialCount,
                  promptPrefix,
                  fnSrc: findTurnTarget.toString(),
                  stopBtnSelector: STOP_BUTTON_SELECTOR,
                  busySelector: BUSY_INDICATOR_SELECTOR,
                  actionSelector: ACTION_BUTTONS_SELECTOR,
                  detectOnly: Boolean(requireFullDelivery),
                  fileScanSrc: findGeneratedFileCandidates.toString(),
                  mcTextSrc: extractMessageContentAnswerText.toString(),
                  statusSelector: MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
                }
              );
            };

            const postRemainingBudget = Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
            if (postRemainingBudget <= 0) {
              completedSuccessfully = false;
              break;
            }

            let postCheck = null;
            let postProbeErr = null;
            try {
              postCheck = await genCall(() => runPostCheckProbe()).catch((err) => {
                postProbeErr = err;
                return null;
              });
            } catch (err) {
              postProbeErr = err;
            }
            if (postCheck === GEN_BUDGET_EXHAUSTED) {
              completedSuccessfully = false;
              break;
            }

            if (postCheck === null && Date.now() - streamStartTime >= SESSION_CAP_MS) {
              completedSuccessfully = false;
              break;
            }

            if (postProbeErr !== null) {
              probeFailedAt = Date.now();
              stableStartTime = null;
              continue;
            }

            let isObj = typeof postCheck === 'object' && postCheck !== null;
            let postHasStop = isObj ? Boolean(postCheck.hasStop) : effectiveStatus.hasStopButton;
            let postIsBusy = isObj ? Boolean(postCheck.isBusy) : effectiveStatus.isBusyOrThinking;
            let postTargetAlive = Boolean(postCheck && (isObj ? postCheck.alive : postCheck));
            let targetHasContent = Boolean(postCheck && (isObj ? postCheck.hasFinishedContent : postCheck));
            let hasCapturedText = hasCapturedMcText();
            let hasCollectedFilesNow = hasCollectedFiles();

            if (isObj || postCheck) {
              lastTargetFound = postTargetAlive;
            }

            if (postHasStop) {
              lastConfirmedStopButton = true;
            }

            if (postHasStop || postIsBusy) {
              stableStartTime = null;
              continue;
            }

            if (!postTargetAlive) {
              lastTargetFound = false;
              hasGeneratedFile = false;
              collHasFile = false;
              prevTargetHadFinishedContent = false;

              if (isHighThinking && (hasCollectedFilesNow || hasCapturedText) && !postHasStop && !postIsBusy && postProbeErr === null) {
                if (Date.now() - streamStartTime < SESSION_CAP_MS) {
                  probeFailedAt = null;
                  completedSuccessfully = true;
                  break;
                }
              }

              stableStartTime = null;
              lastProgressTime = Date.now();
              if (highWindowStart === null) highWindowStart = Date.now();
              continue;
            }

            if (!targetHasContent) {
              hasGeneratedFile = false;
              collHasFile = false;
              prevTargetHadFinishedContent = false;
              stableStartTime = null;
              lastProgressTime = Date.now();
              if (highWindowStart === null) highWindowStart = Date.now();
              continue;
            }

            // Target is confirmed live
            if (isObj && postCheck.mcText !== null && postCheck.mcText !== undefined && postCheck.mcText.trim().length > 0) {
              if (applyFinalMcText(postCheck.mcText)) {
                hadProgress = true;
                lastProgressTime = Date.now();
                stableStartTime = null;
                continue;
              }
            }

            // Check if actual file candidates changed since previous scan (blocker 2, 3)
            let postCandsSig = isObj ? postCheck.candsSig : scannedCandsSig;
            let rescanIters = 0;
            while ((downloadsDir || requireFullDelivery) && isObj && postCheck.alive && !postHasStop && !postIsBusy && postCandsSig !== scannedCandsSig) {
              if (Date.now() - streamStartTime >= SESSION_CAP_MS) break;
              if (++rescanIters > 5) break;

              const rescan = await collectGeneratedFiles(page, {
                dir: downloadsDir,
                sessionId: sessionId || returnedConvId || 'dl',
                turnIndex: initialCount,
                promptPrefix,
                throwIfCancelled,
                detectOnly: requireFullDelivery,
                alreadyDownloadedCount: generatedFiles.length,
                downloadedCandidateIds,
                attemptBudget,
                attemptsState,
                deadline: streamStartTime + SESSION_CAP_MS,
              }).catch((err) => {
                console.warn('[gemini] collectGeneratedFiles error:', err && err.message);
                return { files: [], skipped: [], candidates: [], hasGeneratedFile: false };
              });
              collFiles = rescan.files || [];
              collSkipped = rescan.skipped || [];
              collHasFile = Boolean(rescan.hasGeneratedFile || postCheck.hasFile);
              scannedCandsSig = candidatesSignature(rescan.candidates || []);

              const maxDownloadCount = numEnv(['WEB_GEMINI_MAX_DOWNLOAD_COUNT', 'ARGON_MAX_DOWNLOAD_COUNT'], 5);
              for (const f of collFiles) {
                if (generatedFiles.length >= maxDownloadCount) break;
                const already = generatedFiles.some((ex) => (ex.path && f.path && ex.path === f.path) || (ex.candidateId && f.candidateId && ex.candidateId === f.candidateId));
                if (!already) {
                  generatedFiles.push(f);
                }
              }
              for (const s of collSkipped) {
                const already = skippedDownloads.some((ex) => ex.name === s.name && ex.reason === s.reason);
                if (!already) {
                  skippedDownloads.push(s);
                }
              }

              if (Date.now() - streamStartTime >= SESSION_CAP_MS) break;

              const rescanRemainingBudget = Math.max(0, SESSION_CAP_MS - (Date.now() - streamStartTime));
              if (rescanRemainingBudget <= 0) break;

              // Re-probe page status after rescan/downloading using the same scanner
              postCheck = await genCall(() => runPostCheckProbe()).catch((err) => {
                postProbeErr = err;
                return null;
              });
              if (postCheck === GEN_BUDGET_EXHAUSTED) {
                completedSuccessfully = false;
                break;
              }
              if (postProbeErr !== null || !postCheck) {
                probeFailedAt = Date.now();
                stableStartTime = null;
                break;
              }
              isObj = typeof postCheck === 'object' && postCheck !== null;
              if (isObj) {
                postHasStop = Boolean(postCheck.hasStop);
                postIsBusy = Boolean(postCheck.isBusy);
                postTargetAlive = Boolean(postCheck.alive);
                targetHasContent = Boolean(postCheck.hasFinishedContent);
                lastTargetFound = postTargetAlive;
                if (postHasStop) {
                  lastConfirmedStopButton = true;
                }
                postCandsSig = postCheck.candsSig;
                if (postHasStop || postIsBusy || !postTargetAlive || !targetHasContent) {
                  break;
                }
                if (postCheck.mcText !== null && postCheck.mcText !== undefined && postCheck.mcText.trim().length > 0) {
                  if (applyFinalMcText(postCheck.mcText)) {
                    hadProgress = true;
                    lastProgressTime = Date.now();
                    stableStartTime = null;
                    break;
                  }
                }
              }
            }

            if (Date.now() - streamStartTime >= SESSION_CAP_MS) {
              completedSuccessfully = false;
              break;
            }

            if (postProbeErr !== null) {
              probeFailedAt = Date.now();
              stableStartTime = null;
              continue;
            }

            if (postHasStop || postIsBusy) {
              stableStartTime = null;
              continue;
            }

            if ((downloadsDir || requireFullDelivery) && isObj && postCandsSig !== scannedCandsSig) {
              if (attemptsState.tries < attemptBudget) {
                stableStartTime = null;
                continue;
              }
              // If attempt budget is exhausted, explicitly record undelivered candidates in skippedDownloads
              if (Array.isArray(postCheck.fileCands)) {
                for (const cand of postCheck.fileCands) {
                  const cId = candidateId(cand);
                  const alreadyDl = generatedFiles.some((f) => (f.candidateId && f.candidateId === cId) || (f.path && f.name === cand.name));
                  const candName = cand.name || cand.href || 'file';
                  const alreadySkip = skippedDownloads.some((s) => s.name === candName);
                  if (!alreadyDl && !alreadySkip) {
                    skippedDownloads.push({
                      name: candName,
                      reason: `attempt budget (${attemptBudget})`,
                    });
                  }
                }
              }
            }

            postTargetAlive = Boolean(postCheck && (isObj ? postCheck.alive : postCheck));
            targetHasContent = Boolean(postCheck && (isObj ? postCheck.hasFinishedContent : postCheck));
            hasCapturedText = hasCapturedMcText();
            hasCollectedFilesNow = hasCollectedFiles();

            if (isObj || postCheck) {
              lastTargetFound = postTargetAlive;
            }

            if (!postTargetAlive) {
              lastTargetFound = false;
              hasGeneratedFile = false;
              collHasFile = false;
              prevTargetHadFinishedContent = false;

              if (isHighThinking && (hasCollectedFilesNow || hasCapturedText) && !postHasStop && !postIsBusy && postProbeErr === null) {
                if (Date.now() - streamStartTime < SESSION_CAP_MS) {
                  probeFailedAt = null;
                  completedSuccessfully = true;
                  break;
                }
              }

              stableStartTime = null;
              lastProgressTime = Date.now();
              if (highWindowStart === null) highWindowStart = Date.now();
              continue;
            }

            if (!targetHasContent) {
              hasGeneratedFile = false;
              collHasFile = false;
              prevTargetHadFinishedContent = false;
              stableStartTime = null;
              lastProgressTime = Date.now();
              if (highWindowStart === null) highWindowStart = Date.now();
              continue;
            }

            // Verify stability with actual current action buttons (§4.2 & blocker 4)
            const postHasActionButtons = isObj ? Boolean(postCheck.hasActionButtons) : effectiveStatus.hasActionButtons;
            const requiredStableMs = postHasActionButtons ? STABLE_DURATION_MS : STABLE_FALLBACK_MS;
            if (stableStartTime === null || Date.now() - stableStartTime < requiredStableMs) {
              continue;
            }

            lastTargetFound = true;
            probeFailedAt = null;
            hasGeneratedFile = requireFullDelivery
              ? Boolean((isObj && postCheck.hasFile) || collHasFile)
              : Boolean(generatedFiles.length > 0 || (isObj && postCheck.hasFile) || collHasFile);

            if (process.env.WEB_GEMINI_DEBUG || process.env.ARGON_DEBUG) {
              console.log(`[web-gemini] stream complete: length=${lastText.length}, actions=${postHasActionButtons}, stableMs=${Date.now() - stableStartTime}`);
            }
            if (Date.now() - streamStartTime >= SESSION_CAP_MS) {
              completedSuccessfully = false;
              break;
            }
            completedSuccessfully = true;
            break;
          }
        }
      } else {
        stableStartTime = null;
      }
    }

    // Hit the cap mid-generation → the answer is truncated, not complete.
    // PLUG-381: the session cap is a failure whether or not a stop button
    // survives — it only decides if the tab still needs a stop click. A
    // web-search phase with no response element must not fall through as
    // an answer.
    if (!completedSuccessfully || Date.now() - streamStartTime >= SESSION_CAP_MS) {
      const evidence = await collectStallEvidence('cap', { code: 'WEB_GEMINI_STREAM_TIMEOUT' });
      let stillRunning = false;
      let stopQueryFailed = false;
      let stopActive = false;
      let stopBtn = null;
      const STOP_QUERY_TIMEOUT = Symbol('STOP_QUERY_TIMEOUT');
      try {
        stopBtn = await withTimeout(
          findActiveStopHandle(page, STOP_BUTTON_SELECTOR, 0),
          1500,
          STOP_QUERY_TIMEOUT
        ).catch((err) => {
          stopQueryFailed = true;
          return null;
        });
        if (stopBtn === STOP_QUERY_TIMEOUT) {
          stopQueryFailed = true;
        } else if (stopBtn) {
          stopActive = true;
        }
      } catch {
        stopQueryFailed = true;
      }
      if (stopQueryFailed && probeFailedAt === null) {
        probeFailedAt = Date.now();
      }
      stillRunning = stopQueryFailed
        ? Boolean(lastConfirmedStopButton || lastSuccessfulStatus?.hasStopButton)
        : stopActive;
      if (stillRunning) {
        const knownBtn = stopActive && stopBtn !== STOP_QUERY_TIMEOUT ? stopBtn : null;
        await withTimeout(stopGeneration(page, 2000, knownBtn), 2000, null).catch(() => {});
      }
      const probeNote = probeFailedAt !== null
        ? ' (last status probe failed — page may be navigating or the context was destroyed)'
        : '';
      const reasonText = stillRunning
        ? `generation still running after ${SESSION_CAP_MS / 1000}s cap — answer truncated`
        : lastTargetFound
        ? `generation did not complete within ${SESSION_CAP_MS / 1000}s cap`
        : `generation did not complete within ${SESSION_CAP_MS / 1000}s cap — response element lost or never rendered`;
      const e = new Error(reasonText + probeNote);
      e.code = 'WEB_GEMINI_STREAM_TIMEOUT';
      if (evidence) e.stallEvidence = evidence;
      throw e;
    }

    answerFinishedAt = Date.now();
    returnedConvId = convId;
    if (isNewChat) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const u = page.url();
        const match = u.match(/\/app\/([a-f0-9]{8,})/i) || u.match(/\/app\/([a-zA-Z0-9_-]+)/);
        if (match && match[1] && match[1] !== 'new') {
          returnedConvId = match[1];
          break;
        }
        const domId = await withinBudget(() => safeEval(page, () => {
          const a = document.querySelector(
            'gem-nav-list-item[data-test-id="conversation"] a[href*="/app/"], gem-nav-list-item a[href*="/app/"], a[href*="/app/"]'
          );
          if (!a) return null;
          const href = a.getAttribute('href') || '';
          const m = href.match(/\/app\/([a-f0-9]{8,})/i) || href.match(/\/app\/([a-zA-Z0-9_-]+)/);
          return m && m[1] && m[1] !== 'new' ? m[1] : null;
        }).catch(() => null), deadline - Date.now());
        if (domId === GEN_BUDGET_EXHAUSTED) break;
        if (domId) {
          returnedConvId = domId;
          break;
        }
        await page.waitForTimeout(200);
      }
    }

    if (isHighThinkingRecord && highWindowStart !== null) {
      const gap = Math.max(0, (answerFinishedAt || Date.now()) - highWindowStart);
      maxStopGapMs = maxStopGapMs === null ? gap : Math.max(maxStopGapMs, gap);
      highWindowStart = null;
    }

    await buildResultAndProbeNonAnswer();

    if (fileCapture && !isFileToolReply(rawText || lastText)) {
      fileResponse = await captureFileResponse(page, returnedConvId, fileCapture, throwIfCancelled);
    }

    if (ephemeral) {
      try {
        const url = page.url();
        const match = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
        if (match && match[1]) {
          await deleteConversationInternal(page, match[1]).catch(() => {});
        }
      } catch {}
    }

    if (download) {
      downloadedPath = await downloadGeneratedMedia(page, download).catch((err) => {
        console.warn('[gemini] Download error:', err.message);
        return null;
      });
    }
    }

    let searchResult = prePopulatedSearch;
    try {
      if (!capturedResponseId && page) {
        const domRespId = await withTimeout(safeEval(page, ({ idx, promptPrefix, fnSrc }) => {
          const fn = window.__webGeminiFindTurnTarget || window.__argonFindTurnTarget;
          const target = fn ? fn(document, idx, promptPrefix) : null;
          if (!target) return null;
          const checkAttrs = (el) => {
            if (!el || !el.attributes) return null;
            for (let i = 0; i < el.attributes.length; i++) {
              const m = String(el.attributes[i].value || '').match(/\br_([0-9a-f]{16})\b/i);
              if (m) return m[1];
            }
            return null;
          };
          const direct = checkAttrs(target);
          if (direct) return direct;
          const els = Array.from(target.querySelectorAll ? target.querySelectorAll('*') : []);
          for (const el of els) {
            const tag = (el.tagName || '').toLowerCase();
            if (tag === 'message-content' || tag === 'model-thoughts') continue;
            const found = checkAttrs(el);
            if (found) return found;
          }
          return null;
        }, { idx: initialCount, promptPrefix, fnSrc: findTurnTarget.toString() }).catch(() => null), 8000, null);
        if (typeof domRespId === 'string' && /^(?:r_)?[0-9a-f]{16}$/i.test(domRespId)) {
          capturedResponseId = domRespId;
        }
      }

      if (!searchResult) {
        searchResult = { status: 'unbound', queries: [], sources: [], unknownRows: [] };
        if (typeof capturedResponseId === 'string' && /^(?:r_)?[0-9a-f]{16}$/i.test(capturedResponseId)) {
          for (let retry = 0; retry < 3; retry++) {
          await throwIfCancelled();
          let rawHNvQHb = null;
          if (driverHooks?.fetchHNvQHb) {
            rawHNvQHb = await driverHooks.fetchHNvQHb(page, returnedConvId, capturedResponseId);
          } else if (lastHNvQHbBody && parseHNvQHb(lastHNvQHbBody, capturedResponseId).status !== 'unbound') {
            rawHNvQHb = lastHNvQHbBody;
          } else if (page && typeof page.evaluate === 'function') {
            rawHNvQHb = await withTimeout(safeEval(page, async (cId) => {
              try {
                const wiz = window.WIZ_global_data || {};
                const at = wiz.SNlM0e;
                const bl = wiz.cfb2h || '';
                const fsid = wiz.FdrFJe || '';
                const reqid = Math.floor(100000 + Math.random() * 900000);
                const params = new URLSearchParams({
                  rpcids: 'hNvQHb',
                  'source-path': '/',
                  bl,
                  'f.sid': fsid,
                  hl: 'en',
                  _reqid: String(reqid),
                  rt: 'c',
                });
                const url = `/_/BardChatUi/data/batchexecute?${params.toString()}`;
                const args = ["c_" + cId, 10, null, 1, [1], [4, 12], null, 1];
                const reqPayload = [[["hNvQHb", JSON.stringify(args), null, "generic"]]];
                let body = 'f.req=' + encodeURIComponent(JSON.stringify(reqPayload));
                if (at) body += '&at=' + encodeURIComponent(at);
                const controller = new AbortController();
                const tid = setTimeout(() => controller.abort(), 6000);
                try {
                  const res = await window.fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
                    body,
                    signal: controller.signal,
                  });
                  if (!res.ok) return null;
                  return await res.text();
                } finally {
                  clearTimeout(tid);
                }
              } catch {
                return null;
              }
            }, returnedConvId).catch(() => null), 10000, null);
          }
          if (rawHNvQHb) {
            const parsed = parseHNvQHb(rawHNvQHb, capturedResponseId);
            if (parsed.status !== 'unbound') {
              searchResult = parsed;
              break;
            }
          }
          if (retry < 2 && page && typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(2000);
          }
        }
        }
        driverLog('driver:search', {
          account: accountId || (backend && backend.id) || profile,
          queriesCount: searchResult.queries.length,
          status: searchResult.status,
          sourcesCount: searchResult.sources.length,
        });
        if (searchResult.unknownRows && searchResult.unknownRows.length > 0) {
          for (const row of searchResult.unknownRows) {
            const shape = Array.isArray(row)
              ? `array[${row.length}](${row.map((x) => (x === null ? 'null' : typeof x)).join(',')})`
              : typeof row;
            driverLog('driver:thoughts-error', {
              kind: 'unknown-source-row',
              shape,
            });
          }
        }
        try {
          if (searchResult.thoughtText && onThoughtChunk && typeof onThoughtChunk === 'function') {
            if (searchResult.thoughtText.length > lastThoughtText.length) {
              if (searchResult.thoughtText.startsWith(lastThoughtText)) {
                const delta = searchResult.thoughtText.slice(lastThoughtText.length);
                if (delta) onThoughtChunk(delta);
              } else {
                onThoughtChunk(searchResult.thoughtText);
              }
              lastThoughtText = searchResult.thoughtText;
            }
          }
        } catch (thoughtErr) {
          driverLog('driver:thoughts-error', {
            kind: 'thought-chunk-failed',
            message: thoughtErr?.message || String(thoughtErr),
          });
        }
      }
    } catch (searchErr) {
      driverLog('driver:thoughts-error', {
        kind: 'search-extraction-failed',
        message: searchErr?.message || String(searchErr),
      });
      searchResult = { status: 'unbound', queries: [], sources: [], unknownRows: [] };
    }

    if (!resObj) {
      resObj = new String(lastText);
      resObj.text = lastText;
      if (typeof rawText === 'string') resObj.rawText = rawText;
      resObj.textSource = lastSrc;
      resObj.thinking = null;
      resObj.meta = {};
      resObj.generationMs = submissionStartTime
        ? Math.max(0, (answerFinishedAt || Date.now()) - submissionStartTime)
        : 0;
      resObj.firstTextMs = firstTextMs;
      resObj.maxQuietMs = maxQuietMs;
      resObj.maxStopGapMs = isHighThinkingRecord ? maxStopGapMs : null;
    }
    if (fileResponse) resObj.fileResponse = fileResponse;
    resObj.convId = returnedConvId;
    resObj.downloaded = downloadedPath;
    resObj.files = generatedFiles;
    if (hasGeneratedFile) resObj.hasGeneratedFile = true;
    resObj.skippedDownloads = skippedDownloads;
    resObj.search = searchResult;
    resObj.responseId = capturedResponseId;
    if (selectionState) resObj.selection = selectionState;
    if (nonAnswerEvidenceResult) resObj.nonAnswerEvidence = nonAnswerEvidenceResult;

    return resObj;
  } catch (err) {
    if (err && typeof err === 'object') {
      if (selectionState && !err.selection) {
        err.selection = selectionState;
      }
      if (err.code === 'WEB_GEMINI_MODEL_NOT_SELECTED' && selectionEvidenceCaptured && !err.stallEvidence) {
        err.stallEvidence = selectionEvidenceCaptured;
      }
    }
    throw err;
  } finally {
    if (page && typeof page.off === 'function') {
      if (onPageRequest) {
        page.off('request', onPageRequest);
      }
      if (onPageResponse) {
        page.off('response', onPageResponse);
      }
    }
    // Capture usage limits post-turn on every turn (including rate-limited / failed turns)
    // before parking tab on about:blank
    try {
      if (page && !page.isClosed?.() && typeof page.url === 'function' && page.url().includes('gemini.google.com')) {
        const timeoutMs = Number(process.env.WEB_GEMINI_USAGE_TIMEOUT_MS || process.env.ARGON_USAGE_TIMEOUT_MS || 10_000);
        await withTimeout(
          usageLimits.captureUsageLimits(page, {
            accountId: accountId || (backend && backend.id) || profile,
            backend,
            stateDir,
            tier: tier || (backend && backend.tier),
          }),
          timeoutMs,
          null
        );
      }
    } catch (err) {
      if (process.env.WEB_GEMINI_DEBUG || process.env.ARGON_DEBUG) {
        console.warn('[argon] captureUsageLimits post-turn error:', err.message);
      }
    }

    if (isNewChat && !returnedConvId && page && !page.isClosed?.() && typeof page.url === 'function') {
      try {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const u = page.url();
          const match = u.match(/\/app\/([a-f0-9]{8,})/i) || u.match(/\/app\/([a-zA-Z0-9_-]+)/);
          if (match && match[1] && match[1] !== 'new') {
            returnedConvId = match[1];
            if (resObj) resObj.convId = returnedConvId;
            break;
          }
          await page.waitForTimeout(200);
        }
      } catch {}
    }

    if (page && process.env.GEMINI_PARK_IDLE !== '0') {
      await page.goto('about:blank', { timeout: 5000 }).catch(() => {});
    }
    await browser.close().catch(() => {});
  }
}

async function dismissOverlays(page, opts = {}) {
  if (driverHooks?.dismissOverlays) {
    return await driverHooks.dismissOverlays(page, opts);
  }
  const account = opts.account || opts.accountId || null;
  const isTurn = Boolean(opts.isTurn);
  const stateDir = opts.stateDir || process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || path.join(os.homedir(), '.bb', 'plugins', 'provider-web-gemini');
  const screenshotDir = opts.screenshotDir || path.join(stateDir, 'screenshots');
  const allowReload = opts.allowReload !== false;

  for (let iter = 0; iter < 5; iter++) {
    let outcome = null;
    try {
      outcome = await safeEval(page, (noticeSrc) => {
        // 1. "Use Gemini" / "Использовать Gemini" banner anywhere on the page
        const useBtn = Array.from(document.querySelectorAll('button, [role="button"]'))
          .filter((el) => el.offsetParent !== null)
          .find((el) => {
            const text = (el.innerText || '').trim().toLowerCase();
            const aria = (typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '').trim().toLowerCase();
            return text === 'использовать gemini' || text === 'use gemini' || aria === 'использовать gemini' || aria === 'use gemini';
          });
        if (useBtn) {
          const text = (useBtn.innerText || (typeof useBtn.getAttribute === 'function' ? useBtn.getAttribute('aria-label') : '') || '').trim();
          useBtn.click();
          return { type: 'dismissed', text, button: text };
        }

        // 2. Visible dialog container: mat-dialog-container, [role="dialog"], .cdk-overlay-pane with text
        // Exclude menu and tooltip
        const isMenuOrTooltip = (el) => {
          if (!el) return false;
          const sel = '[role="menu"], mat-menu-panel, .mat-mdc-menu-panel, .mat-menu-panel, [role="tooltip"], mat-tooltip-component';
          if (el.matches && el.matches(sel)) return true;
          if (el.closest && el.closest(sel)) return true;
          const isDialogContainer = Boolean(
            el.matches && (el.matches('mat-dialog-container, [role="dialog"]') || (el.closest && el.closest('mat-dialog-container, [role="dialog"]')))
          );
          if (!isDialogContainer && el.querySelector) {
            const inner = el.querySelector(sel);
            if (inner) {
              const elText = (el.innerText || '').trim();
              const innerText = (inner.innerText || '').trim();
              if (!elText || elText === innerText) return true;
            }
          }
          return false;
        };
        // §7.4.6 r22 п. 1: уведомление сайта — не диалог, не закрывается.
        // Safe driver evaluation: noticeSrc is isSiteNotice.toString() from gemini-driver.js
        const isNotice = noticeSrc ? (0, eval)('(' + noticeSrc + ')') : () => false;
        const candidates = Array.from(
          document.querySelectorAll('mat-dialog-container, [role="dialog"], .cdk-overlay-pane')
        );
        const visibleDialogs = candidates.filter((el) => {
          if (el.offsetParent === null) return false;
          if (isMenuOrTooltip(el)) return false;
          if (isNotice(el, document)) return false;
          const text = (el.innerText || '').trim();
          return text.length > 0;
        });

        if (!visibleDialogs.length) {
          const backdrop = document.querySelector('.cdk-overlay-backdrop');
          if (backdrop && backdrop.offsetParent !== null) {
            const textbox = document.querySelector('div[contenteditable="true"][role="textbox"], textarea, input[type="text"]');
            if (textbox) {
              const r = textbox.getBoundingClientRect();
              const cx = r.x + r.width / 2;
              const cy = r.y + r.height / 2;
              const elAtPoint = document.elementFromPoint(cx, cy);
              if (elAtPoint && (elAtPoint === backdrop || backdrop.contains(elAtPoint) || elAtPoint.closest('.cdk-overlay-backdrop'))) {
                return { type: 'backdrop-covers-input' };
              }
            }
          }
          return { type: 'none' };
        }

        const dlg = visibleDialogs[0];
        const text = (dlg.innerText || '').trim();

        // 1. Google consent wall: "Before you continue" / "До того как продолжить"
        if (/before you continue|до того как продолжить/i.test(text)) {
          const btns = Array.from(dlg.querySelectorAll('button, [role="button"], a'))
            .filter((b) => b.offsetParent !== null);
          const getBtnText = (b) => (b.innerText || '').trim();
          const getAria = (b) => (b.getAttribute('aria-label') || '').trim();

          const pick = (predicate) => btns.find((b) => predicate(getBtnText(b)) || predicate(getAria(b)));

          // Order: exact Reject all -> any reject/отклонить -> exact Accept all/Принять все/всё -> any accept/принять -> I agree/Согласен
          const rejectExact = pick((t) => /^reject all$/i.test(t));
          const rejectAny = pick((t) => /reject|отклонить/i.test(t));
          const acceptExact = pick((t) => /^(accept all|принять все|принять всё)$/i.test(t));
          const acceptAny = pick((t) => /accept|принять/i.test(t));
          const agree = pick((t) => /^(i agree|согласен)$/i.test(t) || /i agree|согласен/i.test(t));

          const btn = rejectExact || rejectAny || acceptExact || acceptAny || agree;
          if (btn) {
            const btnText = (getBtnText(btn) || getAria(btn) || 'Consent button').trim();
            btn.click();
            return { type: 'dismissed', text, button: btnText };
          }
          return { type: 'unclosed', text };
        }

        // 2. Paid-tier upsell proposal
        if (/сменить план|change (?:plan|subscription)|\/\s*мес|per month|\/month/i.test(text)) {
          const btns = Array.from(dlg.querySelectorAll('button, [role="button"], a'))
            .filter((b) => b.offsetParent !== null);
          const negBtn = btns.find((b) =>
            /не сейчас|not now|no thanks|maybe later/i.test(
              ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim()
            )
          );
          if (negBtn) {
            const btnText = (negBtn.innerText || negBtn.getAttribute('aria-label') || '').trim();
            negBtn.click();
            return { type: 'dismissed', text, button: btnText };
          }
          // Promo with price without negative button
          const textbox = document.querySelector('div[contenteditable="true"][role="textbox"], textarea, input[type="text"]');
          let coversInput = false;
          if (textbox) {
            const r = textbox.getBoundingClientRect();
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            const elAtPoint = document.elementFromPoint(cx, cy);
            if (elAtPoint && (elAtPoint === dlg || dlg.contains(elAtPoint) || elAtPoint.closest('.cdk-overlay-backdrop'))) {
              coversInput = true;
            }
          }
          if (coversInput) {
            return { type: 'unclosed', text };
          }
          return { type: 'promo-kept', text };
        }

        // 3. Unknown dialog
        return { type: 'unknown', text };
      }, isSiteNotice.toString());
    } catch (e) {
      break;
    }

    if (!outcome || outcome.type === 'none' || outcome.type === 'promo-kept') {
      break;
    }

    if (outcome.type === 'dismissed') {
      driverLog('driver:dialog', {
        account,
        text: outcome.text.slice(0, 300),
        button: outcome.button,
      });
      await page.waitForTimeout(500);
      continue;
    }

    if (outcome.type === 'backdrop-covers-input') {
      if (allowReload && !opts.reloadedBackdrop) {
        opts.reloadedBackdrop = true;
        if (typeof page.reload === 'function') {
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        driverLog('driver:dialog', { account, action: 'reload' });
        await page.waitForTimeout(500);
        continue;
      }
      if (!opts.loggedBackdropCoversInput) {
        opts.loggedBackdropCoversInput = true;
        driverLog('driver:dialog', { account, action: 'backdrop-covers-input' });
      }
      break;
    }

    if (outcome.type === 'unclosed') {
      const ts = Date.now();
      try { fs.mkdirSync(screenshotDir, { recursive: true }); } catch {}
      const shotPath = path.join(screenshotDir, `dialog-unclosed-${ts}.png`);
      if (typeof page.screenshot === 'function') {
        await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
      }
      driverLog('driver:dialog-unclosed', {
        account,
        text: outcome.text.slice(0, 300),
      });
      if (!isTurn) {
        break;
      }
      const err = new Error('WEB_GEMINI_DIALOG_UNCLOSED: ' + outcome.text.slice(0, 120));
      err.code = 'WEB_GEMINI_DIALOG_UNCLOSED';
      err.dialogText = outcome.text;
      err.screenshotPath = shotPath;
      throw err;
    }

    if (outcome.type === 'unknown') {
      const ts = Date.now();
      try { fs.mkdirSync(screenshotDir, { recursive: true }); } catch {}
      const shotPath = path.join(screenshotDir, `dialog-unknown-${ts}.png`);
      if (typeof page.screenshot === 'function') {
        await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
      }
      if (!isTurn) {
        driverLog('driver:dialog', {
          account,
          action: 'unknown',
          text: outcome.text.slice(0, 300),
        });
        break;
      }
      const err = new Error('unknown dialog: ' + outcome.text.slice(0, 120));
      err.code = 'WEB_GEMINI_UNKNOWN_DIALOG';
      err.dialogText = outcome.text;
      err.screenshotPath = shotPath;
      throw err;
    }
  }
}

async function ensureSidebarOpen(page) {
  await dismissOverlays(page);
  await page.waitForSelector('side-navigation-v2, nav, [role="navigation"]', { timeout: 10000 }).catch(() => {});

  const openBtn = await safeQuery(page,
    'button[aria-label*="Open sidebar" i], button[data-test-id="side-nav-sparkle-button"][aria-label*="Open sidebar" i], button[aria-label*="Expand sidebar" i]'
  );
  if (openBtn) {
    const isVisible = await openBtn.isVisible().catch(() => false);
    if (isVisible) {
      try {
        await openBtn.click();
        await page.waitForSelector('gem-nav-list-item a[href*="/app/"]', { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(300);
      } catch {}
    }
  }

  await page.waitForSelector('gem-nav-list-item a[href*="/app/"], a[href*="/app/"]', { timeout: 10000 }).catch(() => {});
}

async function listConversationsInternal(page) {
  await ensureSidebarOpen(page);
  await page
    .waitForSelector('gem-nav-list-item a[href*="/app/"], a[href*="/app/"]', { timeout: 10000 })
    .catch(() => {});
  return await safeEval(page, () => {
    const items = Array.from(
      document.querySelectorAll(
        'gem-nav-list-item[data-test-id="conversation"], gem-nav-list-item:has(a[href*="/app/"])'
      )
    );
    const seen = new Set();
    const result = [];
    let idx = 1;

    for (const item of items) {
      const a = item.querySelector('a[href*="/app/"]');
      if (!a) continue;
      const href = a.getAttribute('href') || '';
      const match = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
      if (!match) continue;
      const id = match[1];
      if (seen.has(id)) continue;
      seen.add(id);

      const titleEl =
        item.querySelector('.conversation-title, [data-test-id="conversation-title"], .mdc-list-item__primary-text') || a;
      let title = (titleEl ? titleEl.innerText : a.innerText || '').trim();
      const ariaLabel = a.getAttribute('aria-label');
      if (ariaLabel && (!title || title.length === 0)) {
        title = ariaLabel.trim();
      }
      title = title.split('\n')[0].trim();

      result.push({
        index: idx++,
        id,
        title,
        url: `https://gemini.google.com/app/${id}`
      });
    }
    return result;
  });
}

function resolveConversation(convs, idOrIndex) {
  if (idOrIndex === undefined || idOrIndex === null || idOrIndex === '') {
    throw new Error('Conversation index or ID is required');
  }
  const str = String(idOrIndex).trim();
  if (/^\d+$/.test(str)) {
    const idx = parseInt(str, 10);
    const byIndex = convs.find((c) => c.index === idx);
    if (byIndex) return byIndex;
  }
  const cleanId = str.replace(/^.*\/app\//, '').split(/[?#]/)[0];
  const byId = convs.find((c) => c.id === cleanId || c.id === str);
  if (byId) return byId;

  if (cleanId && cleanId.length >= 8) {
    return {
      index: null,
      id: cleanId,
      title: 'Conversation',
      url: `${GEMINI_APP_URL}/${cleanId}`
    };
  }

  throw new Error(`Conversation not found: ${idOrIndex}`);
}

async function listConversations(opts = {}) {
  await ensureChrome(opts);
  const playwright = getPlaywright();
  const browser = await playwright.chromium.connectOverCDP(cdpUrl());
  try {
    const page = await getGeminiPage(browser);
    return await listConversationsInternal(page);
  } finally {
    await browser.close();
  }
}

async function getConversationTranscript(idOrIndex, opts = {}) {
  await ensureChrome(opts);
  const playwright = getPlaywright();
  const browser = await playwright.chromium.connectOverCDP(cdpUrl());
  try {
    const page = await getGeminiPage(browser);
    const convs = await listConversationsInternal(page);
    const target = resolveConversation(convs, idOrIndex);
    const targetUrl = target.url || `${GEMINI_APP_URL}/${target.id}`;

    if (!page.url().includes(target.id)) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page
        .waitForSelector('user-query, model-response, div[contenteditable="true"][role="textbox"]', { timeout: 15000 })
        .catch(() => {});
      await page.waitForTimeout(500);
    }

    const transcriptData = await safeEval(page, async () => {
      const turnEls = Array.from(document.querySelectorAll('user-query, model-response'));
      const turns = [];

      for (let i = 0; i < turnEls.length; i++) {
        const el = turnEls[i];
        el.scrollIntoView({ behavior: 'instant', block: 'center' });

        const role = el.tagName.toLowerCase() === 'user-query' ? 'user' : 'gemini';
        let content = '';

        if (role === 'user') {
          const lines = Array.from(el.querySelectorAll('.query-text-line'));
          if (lines.length > 0) {
            content = lines
              .map((l) => l.innerText.trim())
              .filter(Boolean)
              .join('\n');
          } else {
            const clone = el.cloneNode(true);
            clone
              .querySelectorAll('.cdk-visually-hidden, button, .luminous-actions-container')
              .forEach((e) => e.remove());
            content = clone.innerText.trim();
          }
        } else {
          const mc = el.querySelector('message-content');
          if (mc) {
            content = mc.innerText.trim();
          } else {
            const clone = el.cloneNode(true);
            clone
              .querySelectorAll('.cdk-visually-hidden, button, response-feedback')
              .forEach((e) => e.remove());
            content = clone.innerText.trim();
          }
        }

        turns.push({ role, content });
      }

      const docTitle = document.title.replace(/\s*-\s*Google Gemini$/i, '').trim();
      return { docTitle, turns };
    });

    const title =
      target.title && target.title !== 'Conversation'
        ? target.title
        : transcriptData.docTitle || target.title || 'Untitled';

    return {
      id: target.id,
      title,
      url: targetUrl,
      turns: transcriptData.turns
    };
  } finally {
    await browser.close();
  }
}

async function deleteConversationInternal(page, targetId) {
  await ensureSidebarOpen(page);
  const item = await safeQuery(page, `gem-nav-list-item:has(a[href*="/app/${targetId}"])`);
  if (!item) {
    throw new Error(`Conversation element not found for ID: ${targetId}`);
  }

  await item.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
  await page.waitForTimeout(100);
  await item.hover();
  await page.waitForTimeout(100);

  const moreBtn = await item.$(
    'button[aria-label*="More options" i], button:has([data-mat-icon-name="more_vert"])'
  );
  if (!moreBtn) {
    throw new Error(`More options button not found for conversation: ${targetId}`);
  }
  await moreBtn.click();

  const deleteMenuItem = await page.waitForSelector(
    '[data-test-id="delete-button"], [role="menuitem"]:has-text("Delete"), [role="menuitem"]:has-text("Удалить")',
    { timeout: 3000 }
  );
  await deleteMenuItem.click();

  const dialog = await page.waitForSelector('mat-dialog-container', { timeout: 5000 });
  const confirmBtn = await dialog.waitForSelector('button:has-text("Delete"), button:has-text("Удалить"), [data-test-id="confirm-button"]', { timeout: 3000 });
  await confirmBtn.click();

  await dialog.waitForElementState('hidden', { timeout: 5000 }).catch(() => {});
  await item.evaluate((el) => el.remove()).catch(() => {});
  await page.waitForTimeout(500);

  return { status: 'deleted', id: targetId };
}

async function deleteConversation(idOrIndex, opts = {}) {
  await ensureChrome(opts);
  const playwright = getPlaywright();
  const browser = await playwright.chromium.connectOverCDP(cdpUrl());
  try {
    const page = await getGeminiPage(browser);
    const convs = await listConversationsInternal(page);
    const target = resolveConversation(convs, idOrIndex);
    return await deleteConversationInternal(page, target.id);
  } finally {
    await browser.close();
  }
}

// Sidebar buttons carry chat titles in aria-label. A chat called "… инструменты …" or "Stop …"
// matched the page-wide selectors below, so every such selector excludes bard-sidenav (side-navigation-v2 wraps the chat as well).
async function getUploadToolsButton(page) {
  return safeQuery(page,
    'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i]:not(bard-sidenav *), button[aria-label*="tools" i]:not(bard-sidenav *), button:has([data-mat-icon-name="plus"]):not(bard-sidenav *), [data-test-id="upload-button"], button[aria-label*="Загрузка" i]:not(bard-sidenav *), button[aria-label*="инструменты" i]:not(bard-sidenav *), button:has([data-mat-icon-name="add"]):not(bard-sidenav *)'
  );
}

// On a loaded server a 500 KB package was confirmed after 10 s, so 15 s cut off working uploads.
const ATTACH_CONFIRM_MS = 60_000;
const ATTACH_BUTTON_MS = 45_000;
// The page itself needs up to 40 s there.
const PAGE_READY_MS = 60_000;

function attachmentPreviewState({ name, before }) {
  const composer = document.querySelector('div[contenteditable="true"][role="textbox"]');
  const scope = composer?.closest('input-container, .input-area, form') || document;
  const selector = 'uploader-file-preview, file-preview, mat-chip, [data-test-id*="attachment"], [class*="file-preview"]';
  const visible = [...scope.querySelectorAll(selector)].filter((preview) =>
    preview.getClientRects().length && !preview.contains(composer));
  // Count individual chips even if a container also matches the selector.
  const count = visible.filter((preview) => ![...preview.querySelectorAll(selector)]
    .some((child) => child.getClientRects().length)).length;
  if (before === undefined) return count;

  const send = document.querySelector('button[aria-label*="Send message" i]:not(bard-sidenav *), button[aria-label*="Отправить" i]:not(bard-sidenav *), button.send-button');
  if (count <= before || !send || send.disabled || send.getAttribute('aria-disabled') === 'true') return false;

  const edge = Math.floor(name.length / 4);
  const middle = name.slice(edge, name.length - edge);
  const stem = name.replace(/\.[^.]+$/, '');
  const matches = (label) => {
    const value = label?.trim();
    if (value === name) return true;
    const parts = value?.split(/…|\.{3}/);
    return parts?.length === 2 && parts[0] && parts[1] && [name, stem].some((candidate) =>
      candidate.startsWith(parts[0]) && candidate.endsWith(parts[1]) && parts[0].length + parts[1].length < candidate.length);
  };
  const named = visible.some((preview) => preview.innerText?.split('\n').some(matches) ||
    [preview, ...preview.querySelectorAll('[title], [aria-label]')].some((element) => {
      const aria = element.getAttribute('aria-label');
      return matches(element.getAttribute('title')) || matches(aria) || aria?.includes(name) ||
        (middle.length >= 8 && aria?.includes(middle));
    }));
  return { named };
}

async function attachFile(page, filePath, { required = false } = {}) {
  const fs = require('fs');
  const path = require('path');
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`File to attach not found: ${filePath}`);
  }
  const before = required ? await safeEval(page, attachmentPreviewState, {}) : null;

  // The composer toolbar is drawn after the text box, so the button may not exist yet.
  let btn = await getUploadToolsButton(page);
  for (const until = Date.now() + ATTACH_BUTTON_MS; !btn && Date.now() < until;) {
    await page.waitForTimeout(500);
    btn = await getUploadToolsButton(page);
  }
  if (!btn) {
    throw new Error('Upload & tools (+) button not found on Gemini page.');
  }

  await btn.click();
  await page.waitForTimeout(300);

  // Input-first: the "+" menu mounts a hidden DOM twin of the upload item —
  // a text-matched page.$ can pick it, the click is a no-op and no filechooser
  // ever fires. Opening the menu then driving a real (even if visually hidden)
  // input[type="file"] works regardless of menu-item duplicates.
  const fileInput = await page.waitForSelector('input[type="file"]', {
    state: 'attached',
    timeout: 20_000,
  }).catch(() => null);

  if (fileInput) {
    await fileInput.setInputFiles(resolvedPath);
  } else {
    // Fallback: a VISIBLE upload item (data-test-id first, then localized text).
    const uploadItem = await safeQuery(page,
      '[data-test-id="local-images-files-uploader-button"], [role="menuitem"]:has-text("Upload files"):visible, [role="menuitem"]:has-text("Загрузить файлы"):visible, .mat-mdc-menu-item:has-text("Upload files"):visible, .mat-mdc-menu-item:has-text("Загрузить файлы"):visible'
    );
    if (!uploadItem) {
      throw new Error('"Upload files" option not found in tools menu.');
    }
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 30_000 }),
      uploadItem.click()
    ]);
    await fileChooser.setFiles(resolvedPath);
  }
  await page.waitForTimeout(1000);

  if (required) {
    const confirmation = await page.waitForFunction(attachmentPreviewState,
      { name: path.basename(resolvedPath), before }, { timeout: ATTACH_CONFIRM_MS });
    try {
      if (!(await confirmation.jsonValue()).named) {
        console.warn('[gemini] Attachment preview appeared, but its filename could not be verified.');
      }
    } finally {
      await confirmation.dispose().catch(() => {});
    }
    return;
  }

  // Wait up to 15s for file preview chip to appear and send button to become enabled
  await page.waitForFunction(() => {
    const hasChip = document.querySelector('[aria-label*="close" i], [aria-label*="remove" i], file-preview') !== null;
    const btn = document.querySelector('button[aria-label*="Send message"]:not(bard-sidenav *), button[aria-label="Send message"], button[aria-label*="Отправить"]:not(bard-sidenav *), button.send-button');
    const btnReady = btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
    return hasChip && btnReady;
  }, { timeout: 15000 }).catch(() => {});
}

/* ---------- PLUG-291: файлы, сгенерированные Gemini в ответе ---------- */
const numEnv = (names, dflt) => {
  for (const name of [].concat(names)) {
    const v = Number(process.env[name]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return dflt;
};

function sanitizeDownloadName(name) {
  const s = String(name ?? '')
    .replace(/[\\/<>:"|?*#\x00-\x1f]/g, '_')
    .replace(/\.\./g, '_')
    .trim();
  return (s || 'file').slice(0, 120);
}

// Белый список доменов Gemini/Google — клики и выгрузки только по нему.
// googleapis.com — хостинг файлов (storage.googleapis.com и др.).
function isAllowedDownloadHost(h) {
  const x = String(h || '').toLowerCase();
  return (
    x === 'google.com' ||
    x.endsWith('.google.com') ||
    x === 'googleusercontent.com' ||
    x.endsWith('.googleusercontent.com') ||
    x === 'googleapis.com' ||
    x.endsWith('.googleapis.com')
  );
}

// Хост URL скачивания; blob:<origin>/… — хост внутри пути.
// null — хост определить не удалось (data:, нестандартная схема).
function downloadUrlHost(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'blob:') return new URL(x.pathname).hostname || null;
    return x.hostname || null;
  } catch {
    return null;
  }
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.ics': 'text/calendar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

function mimeFromName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_BY_EXT[ext] || null;
}

function fileNameFromDisposition(disposition) {
  const h = String(disposition || '');
  const star = h.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {}
  }
  const plain = h.match(/filename\s*=\s*"?([^";]+)"?/);
  return plain ? plain[1].trim() : null;
}

/**
 * Сбор файлов, которые Gemini Web сгенерировал в текущем ответе.
 * Сканируется только DOM ответа текущего хода (findTurnTarget), никогда
 * `model-response:last-of-type` — иначе файлы прошлых ходов качались бы
 * повторно. Каналы: прямые download-URL белого списка доменов через
 * context.request и клик по кнопкам Download/Export с гонкой перехватов —
 * download-событие, новая вкладка контекста, сетевой ответ с бинарным телом
 * и fetch→blob (хук URL.createObjectURL). Ссылки вне белого списка не
 * кликаются и не выгружаются.
 */
function findGeneratedFileCandidates(target, { detectOnly = false, tagAttr = 'argon-dl' } = {}) {
  if (!target) return [];
  const parentOf = (el) => (el ? el.parentElement || el.parentNode || el.parent || null : null);
  const FILE_EXT_RE =
    /\.(pdf|pptx?|xlsx?|docx?|csv|tsv|md|txt|zip|json|png|jpe?g|gif|svg|webp|mp3|wav|mp4|html?|ics|epub)(?:$|[?#])/i;
  const okHost = (u) => {
    try {
      const base = (typeof location !== 'undefined' && location.href) ? location.href : 'http://localhost';
      const h = new URL(u, base).hostname.toLowerCase();
      return (
        h === 'google.com' ||
        h.endsWith('.google.com') ||
        h === 'googleusercontent.com' ||
        h.endsWith('.googleusercontent.com') ||
        h === 'googleapis.com' ||
        h.endsWith('.googleapis.com')
      );
    } catch {
      return false;
    }
  };
  const out = [];
  const seen = new Set();
  const seenNodes = new Set();
  let seq = 0;
  for (const a of target.querySelectorAll('a[href]')) {
    if (seenNodes.has(a)) continue;
    const href = a.href || a.getAttribute('href') || '';
    if (!href || seen.has(href)) continue;
    if (!okHost(href)) continue;
    const hasDl = a.hasAttribute ? a.hasAttribute('download') : Boolean(a.getAttribute && a.getAttribute('download') !== null);
    if (detectOnly) {
      const isFileCard = Boolean(a.closest && a.closest('.file-card, .file-chip, [data-file-id], [data-mime-type], [data-attachment-id]'));
      if (!hasDl && !isFileCard) continue;
    } else {
      const label = (((a.getAttribute ? a.getAttribute('aria-label') : '') || '') + ' ' + (a.innerText || '')).trim();
      const dlText = /download|скачать|export|экспорт/i.test(label);
      if (!hasDl && !dlText && !FILE_EXT_RE.test(href)) continue;
    }
    seen.add(href);
    seenNodes.add(a);
    const tag = tagAttr ? `${tagAttr}-${seq++}` : '';
    if (tag && a.setAttribute) a.setAttribute('data-argon-dl', tag);
    const label = (((a.getAttribute ? a.getAttribute('aria-label') : '') || '') + ' ' + (a.innerText || '')).trim();
    const card = (a.closest && a.closest('.file-card, .file-chip, [data-file-id], [data-mime-type], [data-attachment-id]')) || null;
    const cardId = card
      ? (card.getAttribute ? (card.getAttribute('data-file-id') || card.getAttribute('data-attachment-id') || null) : null)
      : null;
    let nodeUid = null;
    if (a.getAttribute && typeof a.getAttribute === 'function') nodeUid = a.getAttribute('data-argon-uid');
    if (!nodeUid) {
      const g = (typeof window !== 'undefined' && window) || (typeof document !== 'undefined' && document) || (typeof globalThis !== 'undefined' && globalThis) || {};
      g.__argonNodeUidSeq = (g.__argonNodeUidSeq || 0) + 1;
      nodeUid = `n${g.__argonNodeUidSeq}`;
      if (a.setAttribute && typeof a.setAttribute === 'function') a.setAttribute('data-argon-uid', nodeUid);
    }
    const candName = (((a.getAttribute && a.getAttribute('download')) || label || '')).trim();
    out.push({
      kind: 'link',
      tag,
      href,
      name: candName.slice(0, 120),
      canClick: hasDl,
      cardId: cardId || null,
      nodeUid,
    });
  }
  for (const b of target.querySelectorAll('button, [role="button"], a:not([href])')) {
    // Дедуп по DOM-узлу: элемент внутри уже учтённого (ссылки или кнопки) —
    // один файл. Ход по предкам, а не по разметке data-argon-dl: первичный
    // сбор (tagAttr задан) и postCheck (tagAttr: false) обязаны давать
    // одинаковый набор кандидатов на неизменном DOM (аудит PLUG-381 r42).
    if (seenNodes.has(b)) continue;
    let nestedInCounted = false;
    for (let p = parentOf(b); p; p = parentOf(p)) {
      if (seenNodes.has(p)) {
        nestedInCounted = true;
        break;
      }
    }
    if (nestedInCounted) continue;
    const hasDl = b.hasAttribute ? b.hasAttribute('download') : Boolean(b.getAttribute && b.getAttribute('download') !== null);
    if (detectOnly) {
      const isFileCard = Boolean(b.closest && b.closest('.file-card, .file-chip, [data-file-id], [data-mime-type], [data-attachment-id]'));
      if (!hasDl && !isFileCard) continue;
    } else {
      const label = (((b.getAttribute ? b.getAttribute('aria-label') : '') || '') + ' ' + (b.innerText || '')).trim();
      // Кнопка с атрибутом download — тот же признак готового файла, что и
      // подпись Download/Export (§4.2 «кнопка скачивания»): без него основная
      // проба считала такой ответ готовым, а сбор его пропускал — единый
      // фильтр кандидатов обязан совпадать в обеих пробах (аудит PLUG-381).
      if (!hasDl && !/download|скачать|export|экспорт/i.test(label)) continue;
    }
    seenNodes.add(b);
    const label = (((b.getAttribute ? b.getAttribute('aria-label') : '') || '') + ' ' + (b.innerText || '')).trim();
    const tag = tagAttr ? `${tagAttr}-${seq++}` : '';
    if (tag && b.setAttribute) b.setAttribute('data-argon-dl', tag);
    const card = (b.closest && b.closest('.file-card, .file-chip, [data-file-id], [data-mime-type], [data-attachment-id]')) || null;
    const cardId = card
      ? (card.getAttribute ? (card.getAttribute('data-file-id') || card.getAttribute('data-attachment-id') || null) : null)
      : null;
    let nodeUid = null;
    if (b.getAttribute && typeof b.getAttribute === 'function') nodeUid = b.getAttribute('data-argon-uid');
    if (!nodeUid) {
      const g = (typeof window !== 'undefined' && window) || (typeof document !== 'undefined' && document) || (typeof globalThis !== 'undefined' && globalThis) || {};
      g.__argonNodeUidSeq = (g.__argonNodeUidSeq || 0) + 1;
      nodeUid = `n${g.__argonNodeUidSeq}`;
      if (b.setAttribute && typeof b.setAttribute === 'function') b.setAttribute('data-argon-uid', nodeUid);
    }
    out.push({
      kind: 'click',
      tag,
      name: label.slice(0, 120),
      canClick: hasDl,
      cardId: cardId || null,
      nodeUid,
    });
  }
  return out;
}

// Хосты, куда Gemini ведёт экспортом через Google Docs/Drive — прямой файл
// оттуда без интеграции с Drive не стянуть, фиксируем причину в skipped.
const DRIVE_GATE_HOST_RE = /^(docs|drive|sheets|slides)\.google\.com$/i;

// URL-шаблоны телеметрии и RPC эндпоинтов Google (batchexecute, gen_204, /log,
// telemetry, beacon, /collect, playlog, RPC-эндпоинты google с /_/ или rpcids=,
// а также служебные имена файлов вроде response.bin).
// Ответы таких URL не должны приниматься как файлы даже при заголовке attachment (PLUG-376).
const TELEMETRY_OR_RPC_URL_RE =
  /gen_204|batchexecute|\/log\b|telemetry|beacon|\/collect|playlog|\/_\/|\/rpc\b|rpcids=|response\.bin/i;

const isTelemetryOrRpcName = (name) => /(^|\b|[-_])response\.bin$/i.test(String(name || '').trim());

// Проверка JSON-конверта: Google RPC / batchexecute возвращает тело, начинающееся
// с )]}' (wrb.fr фреймы) либо JSON-объекта { / массива [ (PLUG-376).
function isJsonEnvelope(buf) {
  if (!buf || !buf.length) return false;
  let offset = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < buf.length &&
    (buf[offset] === 0x20 || buf[offset] === 0x09 || buf[offset] === 0x0a || buf[offset] === 0x0d)
  ) {
    offset++;
  }
  if (offset >= buf.length) return false;
  if (buf[offset] === 0x7b /* '{' */ || buf[offset] === 0x5b /* '[' */) return true;
  if (
    offset + 4 <= buf.length &&
    buf.slice(offset, offset + 4).toString('ascii') === ")]}'"
  ) {
    return true;
  }
  return false;
}

// Признак бинарного типа (image/*, video/*, audio/*, zip/doc/pdf или бинарное расширение).
function isBinaryMimeOrExt(mime, name) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (
    /^(image\/|video\/|audio\/|application\/(octet-stream|zip|x-zip-compressed|pdf|msword|vnd\.|x-msdownload))/.test(
      m
    )
  ) {
    return true;
  }
  const ext = String(name || '').split('.').pop().toLowerCase();
  return /^(png|jpe?g|webp|gif|zip|docx|xlsx|pptx|pdf|bin|tar|gz|mp4|webm|mp3)$/.test(ext);
}

// Валидация контента для сетевого ответа (PLUG-376 заход 3):
// 1) JSON-конверт ()]}' или {) при заявленном бинарном типе — отказ (RPC-ответ).
// 2) Для image/* и zip-семейства (docx/xlsx/pptx) — проверка magic bytes первых байт тела.
function isValidResponseContent(body, mime, name) {
  if (!body || !body.length) return false;
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  const n = String(name || '').toLowerCase();
  const isBin = isBinaryMimeOrExt(m, n);

  // Служебный файл response.bin — признак RPC-ответа
  if (isTelemetryOrRpcName(n)) {
    return false;
  }

  // JSON-конверт при бинарном типе — отклонять как RPC
  if (isBin && isJsonEnvelope(body)) {
    return false;
  }

  // PNG: \x89PNG
  if (m === 'image/png' || n.endsWith('.png')) {
    return (
      body.length >= 4 &&
      body[0] === 0x89 &&
      body[1] === 0x50 &&
      body[2] === 0x4e &&
      body[3] === 0x47
    );
  }

  // JPEG: \xFF\xD8
  if (m === 'image/jpeg' || m === 'image/jpg' || n.endsWith('.jpg') || n.endsWith('.jpeg')) {
    return body.length >= 2 && body[0] === 0xff && body[1] === 0xd8;
  }

  // WebP: RIFF....WEBP
  if (m === 'image/webp' || n.endsWith('.webp')) {
    return (
      body.length >= 12 &&
      body.slice(0, 4).toString('ascii') === 'RIFF' &&
      body.slice(8, 12).toString('ascii') === 'WEBP'
    );
  }

  // GIF: GIF8
  if (m === 'image/gif' || n.endsWith('.gif')) {
    return body.length >= 4 && body.slice(0, 4).toString('ascii') === 'GIF8';
  }

  // docx / xlsx / pptx / zip: PK\x03\x04
  if (
    /\.(docx|xlsx|pptx|zip)$/i.test(n) ||
    /application\/(vnd\.openxmlformats|zip|x-zip-compressed)/i.test(m)
  ) {
    return (
      body.length >= 4 &&
      body[0] === 0x50 &&
      body[1] === 0x4b &&
      body[2] === 0x03 &&
      body[3] === 0x04
    );
  }

  // Общий случай image/* без конкретного подтипа
  if (/^image\//i.test(m)) {
    const isPng =
      body.length >= 4 &&
      body[0] === 0x89 &&
      body[1] === 0x50 &&
      body[2] === 0x4e &&
      body[3] === 0x47;
    const isJpg = body.length >= 2 && body[0] === 0xff && body[1] === 0xd8;
    const isWebp =
      body.length >= 12 &&
      body.slice(0, 4).toString('ascii') === 'RIFF' &&
      body.slice(8, 12).toString('ascii') === 'WEBP';
    const isGif = body.length >= 4 && body.slice(0, 4).toString('ascii') === 'GIF8';
    return isPng || isJpg || isWebp || isGif;
  }

  return true;
}

const EXT_BY_MIME = (() => {
  const m = {};
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
    if (!(mime in m)) m[mime] = ext;
  }
  return m;
})();

function withExtFromMime(name, mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!base || path.extname(String(name || ''))) return name;
  const ext = EXT_BY_MIME[base];
  return ext ? `${name}${ext}` : name;
}

async function collectGeneratedFiles(page, opts = {}) {
  const dir = opts.dir;
  const files = [];
  const skipped = [];
  let cands = null;
  const packResult = (extra = {}) => {
    const res = { files, skipped, ...extra };
    Object.defineProperty(res, 'candidates', {
      value: cands || [],
      enumerable: Boolean(opts.returnCandidates),
      configurable: true,
      writable: true,
    });
    return res;
  };
  if ((!dir && !opts.detectOnly) || !page) return packResult();
  const totalMaxCount = numEnv(['WEB_GEMINI_MAX_DOWNLOAD_COUNT', 'ARGON_MAX_DOWNLOAD_COUNT'], 5);
  const maxCount = Math.max(0, totalMaxCount - (opts.alreadyDownloadedCount || 0));
  const downloadedCandidateIds = opts.downloadedCandidateIds || new Set();
  const maxBytes = numEnv(['WEB_GEMINI_MAX_DOWNLOAD_BYTES', 'ARGON_MAX_DOWNLOAD_BYTES'], 50 * 1024 * 1024);
  const nonce = `n${Date.now().toString(36)}`;

  // PLUG-381 (r42): every CDP/eval step of the collection is bounded by the
  // remaining overall deadline — a hung evaluate in the scan or in a
  // download step must not outlive the caller's generation budget. On
  // exhaustion GEN_BUDGET_EXHAUSTED resolves and the step exits into the
  // shared 'session cap exceeded' path.
  const deadline = typeof opts.deadline === 'number' ? opts.deadline : (Date.now() + 900000);
  const dlCall = (fn) => withinBudget(fn, Math.max(0, deadline - Date.now()));
  // Уборка — отдельный маленький фиксированный бюджет, не из остатка капа
  // (§4.5): отмена download и закрытие буферных вкладок обязаны выполняться
  // и при уже исчерпанном бюджете генерации — dlCall с нулевым остатком
  // вернулся бы до вызова dl.cancel(), и запоздалый saveAs оставил бы
  // .part после уборки (аудит PLUG-381).
  const DL_CLEANUP_BUDGET_MS = 500;
  const dlCleanupCall = (fn) => withinBudget(fn, DL_CLEANUP_BUDGET_MS);

  let scanMeta = {};
  try {
    const scan = await dlCall(() => safeEval(
      page,
      ({ idx, promptPrefix, fnSrc, candSrc, tagAttr, detectOnly }) => {
        if (!window.__argonFindTurnTarget && fnSrc) {
          window.__argonFindTurnTarget = (0, eval)('(' + fnSrc + ')');
        }
        // Кеш живёт до перезагрузки вкладки — версионируем по исходнику,
        // иначе при продолжении чата без навигации остаётся старый дедуп.
        if (candSrc && window.__argonFindGeneratedFileCandidatesSrc !== candSrc) {
          window.__argonFindGeneratedFileCandidates = (0, eval)('(' + candSrc + ')');
          window.__argonFindGeneratedFileCandidatesSrc = candSrc;
        }
        const fn = window.__argonFindTurnTarget;
        const target = fn ? fn(document, idx, promptPrefix) : null;
        if (!target) return { candidates: [], meta: {} };
        const findCands = window.__argonFindGeneratedFileCandidates;
        const candidates = findCands ? findCands(target, { detectOnly, tagAttr }) : [];
        const meta = {};
        try {
          const txt = String(target.innerText || '');
          // Экспорт, требующий подключённого Google Drive (xlsx/Docs/Sheets/Slides).
          if (
            /(подключ\w+|connect\w*|requires?|требуется|нужно|activate)\b[\s\S]{0,80}google drive/i.test(txt) ||
            /google drive[\s\S]{0,80}(требуется|required|integration|интеграци|подключ)/i.test(txt)
          ) {
            meta.driveGate = true;
          }
          if (!candidates.length) {
            // Inline-контент без экспорта: canvas/pdf viewer, видео-превью, blob-img.
            const m =
              target.querySelector &&
              target.querySelector(
                'video, canvas, embed, object, generated-image, generated-video, .file-card, .file-chip, [data-file-id], [data-mime-type], img[src^="blob:"], img[src*="googleusercontent"]'
              );
            if (m) {
              meta.nonExportable = true;
              meta.mediaKind = String(m.tagName || 'media').toLowerCase();
            } else if (
              // Асинхронная генерация (видео): файла в этом ходе ещё нет.
              /вернитесь позже|займ(ёт|ет)\s+(?:ещё\s+)?(несколько|пару)\s+минут|come back (later|soon)|(may|might|could) take (a few|several|a couple)( more)? minutes/i.test(
                txt
              )
            ) {
              meta.nonExportable = true;
              meta.mediaKind = 'async media';
            }
          }
        } catch {}
        return { candidates, meta };
      },
      { idx: opts.turnIndex ?? 0, promptPrefix: opts.promptPrefix || '', fnSrc: findTurnTarget.toString(), candSrc: findGeneratedFileCandidates.toString(), tagAttr: nonce, detectOnly: Boolean(opts.detectOnly) }
    ));
    if (scan === GEN_BUDGET_EXHAUSTED) return packResult();
    cands = Array.isArray(scan) ? scan : (scan && scan.candidates) || null;
    scanMeta = (scan && !Array.isArray(scan) && scan.meta) || {};
  } catch {
    return packResult();
  }

  if (!Array.isArray(cands) || !cands.length) {
    if (!opts.detectOnly) {
      if (scanMeta.driveGate) {
        skipped.push({ name: 'generated file', reason: 'requires Google Drive integration' });
      } else if (scanMeta.nonExportable) {
        skipped.push({
          name: `generated ${scanMeta.mediaKind || 'media'}`,
          reason: 'файл не экспортируем в этом ходе',
        });
      }
    }
    return packResult();
  }
  if (opts.detectOnly) return packResult({ hasGeneratedFile: true });

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return packResult();
  }
  const sessTag = sanitizeDownloadName(opts.sessionId || 'dl');
  const ts = Date.now();
  let seq = 0;
  const destFor = (name) => path.join(dir, `${sessTag}-${ts}-${++seq}-${sanitizeDownloadName(name)}`);
  const nameFromUrl = (u) => {
    try {
      const p = new URL(u).pathname;
      return p.split('/').filter(Boolean).pop() || null;
    } catch {
      return null;
    }
  };
  const skipNote = (name, reason) =>
    skipped.push({ name: String(name || 'file').slice(0, 120), reason: String(reason).slice(0, 160) });

  // Потолок попыток: длинный хвост неудачных кандидатов по ~15–25с
  // таймаутов не должен растягивать ход на минуты (ревью PLUG-291).
  const attemptBudget = typeof opts.attemptBudget === 'number' ? opts.attemptBudget : Math.max(8, maxCount * 2);
  const attemptsState = opts.attemptsState || { tries: 0 };

  const CLICK_WAIT_MS = typeof opts.clickWaitMs === 'number' ? opts.clickWaitMs : 10000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const saveBufferToFile = (nameHint, mime, body, candId) => {
    if (Date.now() >= deadline) {
      skipNote(nameHint || 'file', 'session cap exceeded');
      return;
    }
    if (body.length > maxBytes) {
      skipNote(nameHint || 'file', `too large (${body.length} bytes > ${maxBytes})`);
      return;
    }
    const name = sanitizeDownloadName(withExtFromMime(nameHint || 'file', mime));
    const dest = destFor(name);
    const tmp = `${dest}.part`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, dest);
    files.push({
      path: dest,
      name,
      mimeType: String(mime || '').split(';')[0].trim() || mimeFromName(name),
      sizeBytes: body.length,
      candidateId: candId,
    });
    if (candId) downloadedCandidateIds.add(candId);
  };

  const nameForFetched = (headers, url, fallback) =>
    fileNameFromDisposition(headers && headers['content-disposition']) ||
    fallback ||
    nameFromUrl(url) ||
    'file';

  // Класс хоста URL скачивания: 'drive' — Google Docs/Drive (гейт, прямой
  // файл без интеграции не стянуть), 'allowed' — белый список, 'denied' —
  // посторонний хост, 'unknown' — хост определить не удалось.
  const classifyDlUrl = (url) => {
    const h = downloadUrlHost(url);
    if (!h) return 'unknown';
    if (DRIVE_GATE_HOST_RE.test(h)) return 'drive';
    return isAllowedDownloadHost(h) ? 'allowed' : 'denied';
  };

  const dlHostNote = (url) => downloadUrlHost(url) || 'unknown';

  // Кандидат «сетевой ответ = файл»: content-disposition=attachment или
  // бинарный content-type, 2xx и хост белого списка. Фоновая телеметрия
  // (batchexecute/gen_204/пиксели/RPC), служебные response.bin, иконки svg/gif
  // и посторонние хосты до резолва победителя гасятся — не должны побеждать
  // по клику экспорта (PLUG-376 заход 3). Порядок строгий: сначала отсев
  // телеметрии/RPC по URL и имени, потом статус/whitelist, потом disposition/тип.
  const respFileCandidate = (resp) => {
    try {
      const url = (resp.url && resp.url()) || '';
      if (!url) return null;
      // 1. Сначала отсев по URL/пути (batchexecute, gen_204, /log, telemetry, beacon,
      // /collect, playlog, RPC-эндпоинты google, response.bin)
      if (TELEMETRY_OR_RPC_URL_RE.test(url)) return null;

      const hd = (resp.headers && resp.headers()) || {};
      const cd = String(hd['content-disposition'] || '');
      const dispName = fileNameFromDisposition(cd) || '';
      if (isTelemetryOrRpcName(dispName) || isTelemetryOrRpcName(nameFromUrl(url))) return null;

      // 2. Статус и хост белого списка / Drive-гейт
      const h = downloadUrlHost(url);
      if (!h) return null;
      if (DRIVE_GATE_HOST_RE.test(h)) return { resp, url };
      if (!isAllowedDownloadHost(h)) return null;
      const st = typeof resp.status === 'function' ? resp.status() : null;
      if (typeof st === 'number' && (st < 200 || st >= 300)) return null;

      // 3. Заголовки: disposition=attachment или бинарный content-type
      const ct = String(hd['content-type'] || '').toLowerCase();
      if (/attachment/i.test(cd)) return { resp, url };
      if (
        /^(application\/(octet-stream|zip|x-zip-compressed|pdf|msword|vnd\.|x-msdownload)|video\/|audio\/)/.test(
          ct
        ) ||
        /^image\/(?!svg|gif|x-icon|vnd\.microsoft\.icon)/.test(ct)
      ) {
        return { resp, url };
      }
      return null;
    } catch {
      return null;
    }
  };

  // Победитель гонки каналов — первый НЕ-пустой результат; ошибка или
  // таймаут отдельного канала не гасит остальные (ревью PLUG-376).
  const firstNonNull = (promises) =>
    new Promise((resolve) => {
      if (!promises.length) return resolve(null);
      let left = promises.length;
      let done = false;
      for (const pr of promises) {
        Promise.resolve(pr).then(
          (v) => {
            if (done) return;
            if (v) {
              done = true;
              resolve(v);
              return;
            }
            if (--left === 0) resolve(null);
          },
          () => {
            if (!done && --left === 0) resolve(null);
          }
        );
      }
    });

  // Извлечённый URL (новая вкладка / сетевой ответ) стягивается через
  // request-контекст браузера. Хост проверяется и до запроса, и после —
  // req.get идёт по редиректам, финальный URL может уйти с белого списка
  // или на Drive-гейт (ревью PLUG-376).
  const fetchUrlToFile = async (url, fallbackName, candId) => {
    const name = fallbackName || nameFromUrl(url) || 'file';
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      skipNote(name, 'session cap exceeded');
      return;
    }
    const cls0 = classifyDlUrl(url);
    if (cls0 === 'drive') {
      skipNote(name, 'requires Google Drive integration');
      return;
    }
    if (cls0 !== 'allowed') {
      skipNote(name, `host not allowed (${dlHostNote(url)})`);
      return;
    }
    const ctx = page.context && page.context();
    const req = ctx && ctx.request;
    if (!req || typeof req.get !== 'function') {
      skipNote(name, 'no request context');
      return;
    }
    try {
      const resp = await dlCall(() =>
        req.get(url, { timeout: Math.min(15000, Math.max(1, deadline - Date.now())) })
      );
      if (resp === GEN_BUDGET_EXHAUSTED || Date.now() >= deadline) {
        skipNote(name, 'session cap exceeded');
        return;
      }
      if (!resp.ok()) {
        skipNote(name, `http ${resp.status()}`);
        return;
      }
      const finalUrl = (typeof resp.url === 'function' && resp.url()) || url;
      const clsF = classifyDlUrl(finalUrl);
      if (clsF === 'drive') {
        skipNote(name, 'requires Google Drive integration');
        return;
      }
      if (clsF !== 'allowed') {
        skipNote(name, `host not allowed (${dlHostNote(finalUrl)})`);
        return;
      }
      const headers = resp.headers ? resp.headers() : {};
      const cl = Number(headers['content-length'] || 0);
      if (cl > maxBytes) {
        skipNote(name, `too large (${cl} bytes > ${maxBytes})`);
        return;
      }
      const bodyRemMs = deadline - Date.now();
      if (bodyRemMs <= 0) {
        skipNote(name, 'session cap exceeded');
        return;
      }
      const body = await withTimeout(resp.body(), Math.max(1, bodyRemMs), null).catch(() => null);
      if (!body || Date.now() >= deadline) {
        skipNote(name, 'session cap exceeded');
        return;
      }
      const ct = String(headers['content-type'] || '').toLowerCase();
      const fetchedName = nameForFetched(headers, finalUrl, fallbackName);
      if (isBinaryMimeOrExt(ct, fetchedName) && (isJsonEnvelope(body) || isTelemetryOrRpcName(fetchedName))) {
        skipNote(fallbackName || fetchedName, 'telemetry/rpc');
        return;
      }
      saveBufferToFile(fetchedName, headers['content-type'], body, candId);
    } catch (e) {
      skipNote(name, String((e && e.message) || e));
    }
  };

  const tryDownloadByClick = async (c, fallbackName) => {
    const remainingMs = deadline - Date.now();
    const candName = fallbackName || c.name || 'download';
    if (remainingMs <= 0) {
      skipNote(candName, 'session cap exceeded');
      return;
    }
    const el = await dlCall(() => safeQuery(page, `[data-argon-dl="${c.tag}"]`));
    const candId = candidateId(c);
    if (el === GEN_BUDGET_EXHAUSTED) {
      skipNote(candName, 'session cap exceeded');
      return;
    }
    if (!el) {
      skipNote(candName, 'element gone');
      return;
    }
    const ctx = (typeof page.context === 'function') ? page.context() : null;
    const clickStart = Date.now();
    let settled = false;
    let telemetryReject = false;
    // Перехватчики принимают события только с начала клика — фоновая
    // телеметрия и чужие вкладки в общем контексте не должны побеждать.
    let accept = false;
    const dlEvents = [];
    const pageEvents = [];
    const respEvents = [];
    const acceptedDownloads = new Set();
    const canceledDownloads = new Set();
    const downloadCleanupTasks = new Set();
    let successfulDownload = null;
    let downloadCleanupArmed = false;
    let winnerProcessingErrored = false;
    const trackDownloadCleanup = (task) => {
      downloadCleanupTasks.add(task);
      task.then(
        () => downloadCleanupTasks.delete(task),
        () => downloadCleanupTasks.delete(task)
      );
      return task;
    };
    const startDownloadCancel = (dl) => {
      if (!dl || canceledDownloads.has(dl) || dl === successfulDownload) return null;
      canceledDownloads.add(dl);
      const task = (async () => {
        try {
          if (typeof dl.cancel === 'function') await dlCleanupCall(() => dl.cancel());
        } catch {}
      })();
      return trackDownloadCleanup(task);
    };
    const startCancelAcceptedDownloads = (except = null) => {
      for (const dl of acceptedDownloads) {
        if (dl !== except) startDownloadCancel(dl);
      }
    };
    const registerDownload = (dl) => {
      if (!dl) return dl;
      acceptedDownloads.add(dl);
      if (downloadCleanupArmed) startDownloadCancel(dl);
      return dl;
    };
    const armDownloadCleanup = () => {
      downloadCleanupArmed = true;
      startCancelAcceptedDownloads(successfulDownload);
    };
    const flushDownloadCleanup = async () => {
      armDownloadCleanup();
      const cleanupDeadline = Date.now() + DL_CLEANUP_BUDGET_MS;
      while (downloadCleanupTasks.size) {
        const remainingMs = cleanupDeadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          await withTimeout(Promise.allSettled([...downloadCleanupTasks]), Math.max(1, remainingMs), null);
        } catch {}
      }
    };

    // Канал fetch→blob: страница собирает blob и «кликает» по нему —
    // download-ивента нет. Хукаем createObjectURL до клика; сам Blob
    // держим в записи — revokeObjectURL байты уже не отбирает (ревью
    // PLUG-376: паттерн create→click→revoke обгонял опрос по URL).
    try {
      const hookRes = await dlCall(() => page.evaluate(({ since }) => {
        try {
          const rec = (window.__argonDlBlobs = []);
          rec.since = since;
          if (!window.__argonDlBlobHooked) {
            window.__argonDlBlobHooked = true;
            const orig = URL.createObjectURL.bind(URL);
            URL.createObjectURL = (obj) => {
              const u = orig(obj);
              try {
                (window.__argonDlBlobs || (window.__argonDlBlobs = [])).push({
                  url: u,
                  type: (obj && obj.type) || '',
                  ts: Date.now(),
                  blob: obj,
                });
              } catch {}
              return u;
            };
          }
        } catch {}
      }, { since: clickStart }));
      if (hookRes === GEN_BUDGET_EXHAUSTED) {
        skipNote(candName, 'session cap exceeded');
        return;
      }
    } catch {}

    // Подписки ставятся до первой попытки клика — событие, пришедшее во
    // время клика, не теряется; снимаются в cleanupWaiters (утёкший
    // слушатель контекста закрывал чужие вкладки — ревью PLUG-376).
    let dlListener = null;
    let respListener = null;
    let pageListener = null;
    if (typeof page.on === 'function') {
      dlListener = (dl) => {
        if (accept && !settled) {
          const registered = registerDownload(dl);
          dlEvents.push(registered);
          if (dlEvents.length > 1) startDownloadCancel(registered);
        }
      };
      respListener = (resp) => {
        if (!accept || settled) return;
        const cand = respFileCandidate(resp);
        if (cand) {
          respEvents.push(cand);
        } else {
          try {
            const u = (resp.url && resp.url()) || '';
            const hd = (resp.headers && resp.headers()) || {};
            const cd = String(hd['content-disposition'] || '');
            const ct = String(hd['content-type'] || '').toLowerCase();
            const dispName = fileNameFromDisposition(cd) || '';
            if (
              (TELEMETRY_OR_RPC_URL_RE.test(u) ||
                isTelemetryOrRpcName(dispName) ||
                isTelemetryOrRpcName(nameFromUrl(u))) &&
              (/attachment/i.test(cd) || isBinaryMimeOrExt(ct, u))
            ) {
              telemetryReject = true;
            }
          } catch {}
        }
      };
      try {
        page.on('download', dlListener);
      } catch {
        dlListener = null;
      }
      try {
        page.on('response', respListener);
      } catch {
        respListener = null;
      }
    }
    if (ctx) {
      pageListener = (p) => {
        if (accept && !settled) pageEvents.push(p);
      };
      try {
        if (typeof ctx.on === 'function') ctx.on('page', pageListener);
        else if (typeof ctx.once === 'function') ctx.once('page', pageListener);
        else pageListener = null;
      } catch {
        pageListener = null;
      }
    }

    const cleanupWaiters = () => {
      settled = true;
      if (dlListener && typeof page.off === 'function') {
        try {
          page.off('download', dlListener);
        } catch {}
      }
      if (respListener && typeof page.off === 'function') {
        try {
          page.off('response', respListener);
        } catch {}
      }
      if (pageListener && ctx) {
        try {
          if (typeof ctx.off === 'function') ctx.off('page', pageListener);
          else if (typeof ctx.removeListener === 'function') ctx.removeListener('page', pageListener);
        } catch {}
      }
      // Вкладки из буфера, не ставшие победителем, закрываем — они
      // пойманы в окно нашего клика.
      while (pageEvents.length) {
        const p = pageEvents.shift();
        try {
          if (p && p.close) p.close();
        } catch {}
      }
    };

    // Надёжность клика: scrollIntoView → обычный → force → dispatchEvent —
    // кнопки экспорта под оверлеями/в нестабильном состоянии падают на
    // elementHandle.click (E2E PLUG-372).
    if (Date.now() >= deadline) {
      cleanupWaiters();
      skipNote(candName, 'session cap exceeded');
      return;
    }
    let scrollRes = null;
    try {
      scrollRes = await dlCall(() => {
        if (!el.scrollIntoViewIfNeeded) return null;
        const scrollBudget = Math.max(1, Math.min(3000, deadline - Date.now()));
        return el.scrollIntoViewIfNeeded({ timeout: scrollBudget });
      });
    } catch {}
    if (scrollRes === GEN_BUDGET_EXHAUSTED || Date.now() >= deadline) {
      cleanupWaiters();
      skipNote(candName, 'session cap exceeded');
      return;
    }
    let clicked = false;
    let clickErr = null;
    accept = true;
    for (const attempt of [
      () => dlCall(() => el.click({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())) })),
      () => dlCall(() => el.click({ force: true, timeout: Math.max(1, Math.min(3000, deadline - Date.now())) })),
      () =>
        typeof el.dispatchEvent === 'function'
          ? dlCall(() => el.dispatchEvent('click'))
          : Promise.reject(new Error('no dispatchEvent')),
    ]) {
      if (Date.now() >= deadline) {
        clickErr = new Error('session cap exceeded');
        break;
      }
      try {
        const res = await attempt();
        if (res === GEN_BUDGET_EXHAUSTED) {
          clickErr = new Error('session cap exceeded');
          break;
        }
        clicked = true;
        break;
      } catch (e) {
        clickErr = e;
      }
    }
    if (!clicked) {
      cleanupWaiters();
      await flushDownloadCleanup();
      skipNote(candName, String((clickErr && clickErr.message) || clickErr || 'click failed'));
      return;
    }

    // Дедлайн гонки — после успешного клика: бюджет на скролл и ретраи
    // клика из него не вычитается (ревью PLUG-376).
    const clickDeadline = Math.min(deadline, Date.now() + CLICK_WAIT_MS);
    const sleepWithin = async (ms, endMs) => {
      const remainingMs = endMs - Date.now();
      if (remainingMs > 0) await sleep(Math.min(ms, remainingMs));
    };

    // Новая вкладка: window.open стартует с about:blank, waitForLoadState
    // резолвится до навигации — ждём реальный http(s) URL, параллельно
    // гоним download-ивент вкладки; пустой/чужой URL — не победа.
    const inspectNewPage = async (p) => {
      const until = Math.min(clickDeadline, Date.now() + 6000);
      const urlP = (async () => {
        while (!settled && Date.now() < until) {
          let u = '';
          try {
            u = (p.url && p.url()) || '';
          } catch {}
          if (u && /^https?:/i.test(u)) return u;
          try {
            const loadRemMs = Math.min(1500, Math.max(0, until - Date.now()));
            if (p.waitForLoadState && loadRemMs > 0) {
              await withinBudget(
                () =>
                  p.waitForLoadState('domcontentloaded', {
                    timeout: Math.max(1, loadRemMs),
                  }),
                loadRemMs
              );
            }
          } catch {}
          await sleepWithin(120, until);
        }
        return null;
      })();
      const dlP =
        typeof p.waitForEvent === 'function'
          ? withinBudget(
              () => p.waitForEvent('download', { timeout: Math.max(1, until - Date.now()) }),
              Math.max(0, until - Date.now())
            )
              .then((dl) => (dl && dl !== GEN_BUDGET_EXHAUSTED ? { dl: registerDownload(dl) } : null))
              .catch(() => null)
          : Promise.resolve(null);
      // Берём первый НЕ-пустой результат — ошибка одного канала не
      // обгоняет другой (about:blank urlP vs dlP).
      let decided = false;
      const first = await new Promise((resolve) => {
        let left = 2;
        const take = (v) => {
          if (decided) return;
          if (v) {
            decided = true;
            resolve(v);
            return;
          }
          if (--left === 0) resolve(null);
        };
        urlP.then(take, () => take(null));
        dlP.then(take, () => take(null));
      });
      if (settled || !first) {
        try {
          await dlCleanupCall(() => (p.close ? p.close() : null));
        } catch {}
        return null;
      }
      if (first.dl) return { kind: 'download', dl: first.dl, page: p };
      const cls = classifyDlUrl(first);
      if (cls === 'allowed' || cls === 'drive') {
        return { kind: 'page', page: p, url: first };
      }
      try {
        await dlCleanupCall(() => (p.close ? p.close() : null));
      } catch {}
      return null;
    };

    const waiters = [];
    // 1) Нативное download-событие: буфер слушателя с момента клика
    // (или прямой waitForEvent, если page.on в среде недоступен).
    if (dlListener) {
      waiters.push(
        (async () => {
          while (!settled && Date.now() < clickDeadline) {
            if (dlEvents.length) return { kind: 'download', dl: dlEvents[0] };
            await sleepWithin(60, clickDeadline);
          }
          return null;
        })()
      );
    } else if (typeof page.waitForEvent === 'function') {
      waiters.push(
        withinBudget(
          () => page.waitForEvent('download', { timeout: Math.max(1, clickDeadline - Date.now()) }),
          Math.max(0, clickDeadline - Date.now())
        )
          .then((dl) =>
            dl && dl !== GEN_BUDGET_EXHAUSTED ? { kind: 'download', dl: registerDownload(dl) } : null
          )
          .catch(() => null)
      );
    }
    // 2) Новые вкладки контекста из буфера — экспорт открывает viewer/файл
    // в новой странице; URL забираем и стягиваем через request-контекст.
    if (pageListener) {
      waiters.push(
        (async () => {
          const seenPages = new Set();
          while (!settled && Date.now() < clickDeadline) {
            while (pageEvents.length) {
              const p = pageEvents.shift();
              if (seenPages.has(p)) continue;
              seenPages.add(p);
              const r = await inspectNewPage(p);
              if (r) return r;
            }
            await sleepWithin(80, clickDeadline);
          }
          return null;
        })()
      );
    }
    // 3) Сетевой ответ-файл из буфера (валидность проверена в слушателе).
    if (respListener) {
      waiters.push(
        (async () => {
          while (!settled && Date.now() < clickDeadline) {
            if (respEvents.length) return { kind: 'response', ...respEvents[0] };
            await sleepWithin(60, clickDeadline);
          }
          return null;
        })()
      );
    }
    // 4) fetch→blob: опрос blob-URL, записанных хуком после клика.
    waiters.push(
      (async () => {
        while (!settled && Date.now() < clickDeadline) {
          try {
            const list = await withinBudget(() => page.evaluate(
              ({ since }) =>
                Array.isArray(window.__argonDlBlobs)
                  ? window.__argonDlBlobs
                      .filter((e) => e && e.url && e.ts >= since)
                      .map((e) => ({ url: e.url, type: e.type, ts: e.ts }))
                  : [],
              { since: clickStart - 500 }
            ), Math.min(clickDeadline, deadline) - Date.now());
            if (list === GEN_BUDGET_EXHAUSTED) return null;
            const hit = (list || []).find((e) => typeof e.url === 'string' && e.url.startsWith('blob:'));
            if (hit) return { kind: 'blob', entry: hit };
          } catch {
            return null;
          }
          await sleepWithin(200, clickDeadline);
        }
        return null;
      })()
    );

    const winner = await firstNonNull(waiters);
    cleanupWaiters();
    startCancelAcceptedDownloads(winner && winner.kind === 'download' ? winner.dl : null);

    try {
      if (!winner) {
        // Fallback для изображений (PLUG-376 заход 3, расширение PLUG-380):
        // клик по «Скачать в полном размере» в Imagen не порождает событий сети
        // или новой вкладки — пробуем canvas-экстракцию / data: URI изображения
        // из контейнера сообщения (механизм downloadGeneratedMedia).
        let canvasSaved = false;
        try {
          const imgMedia = await dlCall(() => safeEval(
            page,
            ({ tag, idx, promptPrefix }) => {
              const btn = document.querySelector(`[data-argon-dl="${tag}"]`);
              let root = btn ? btn.closest('generated-image, .image-container, message-content, model-response') : null;
              if (!root && window.__argonFindTurnTarget) {
                root = window.__argonFindTurnTarget(document, idx, promptPrefix);
              }
              if (!root) {
                root = document.querySelector('model-response:last-of-type');
              }
              if (!root) return null;
              const img = root.querySelector(
                'generated-image img, img.image, .image-container img, img[src*="blob:"], img[src*="googleusercontent"], img'
              );
              if (!img) return null;
              try {
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth || img.width || 1024;
                canvas.height = img.naturalHeight || img.height || 1024;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0);
                const dataUrl = canvas.toDataURL('image/png');
                if (dataUrl && dataUrl.startsWith('data:image/')) {
                  return { dataUrl, alt: img.alt || '' };
                }
              } catch {}
              if (img.src && typeof img.src === 'string') {
                return { src: img.src, alt: img.alt || '' };
              }
              return null;
            },
            { tag: c.tag, idx: opts.turnIndex ?? 0, promptPrefix: opts.promptPrefix || '' }
          ));
          if (imgMedia === GEN_BUDGET_EXHAUSTED) {
            skipNote(candName, 'session cap exceeded');
            return;
          }

          if (imgMedia && imgMedia.dataUrl && imgMedia.dataUrl.startsWith('data:image/')) {
            const base64 = imgMedia.dataUrl.split(',')[1];
            if (base64) {
              const body = Buffer.from(base64, 'base64');
              if (isValidResponseContent(body, 'image/png', candName)) {
                saveBufferToFile(candName, 'image/png', body, candId);
                canvasSaved = true;
              }
            }
          } else if (imgMedia && imgMedia.src) {
            if (imgMedia.src.startsWith('data:image/')) {
              const base64 = imgMedia.src.split(',')[1];
              if (base64) {
                const body = Buffer.from(base64, 'base64');
                if (isValidResponseContent(body, 'image/png', candName)) {
                  saveBufferToFile(candName, 'image/png', body, candId);
                  canvasSaved = true;
                }
              }
            } else if (/^https?:/i.test(imgMedia.src)) {
              const host = downloadUrlHost(imgMedia.src);
              if (host && isAllowedDownloadHost(host)) {
                await fetchUrlToFile(imgMedia.src, candName, candId);
                canvasSaved = true;
              }
            }
          }
        } catch {}

        if (!canvasSaved) {
          if (telemetryReject) {
            skipNote(candName, 'telemetry/rpc');
          } else {
            skipNote(candName, 'download did not materialize');
          }
        }
      } else if (winner.kind === 'download') {
        const dl = winner.dl;
        // У click-кандидатов href в DOM не было — хост download-события
        // сверяем с белым списком здесь (ревью PLUG-291). Хост не
        // определён (data:, blob без origin) — пропускаем проверку.
        let dlHost = null;
        try {
          const u = dl.url && dl.url();
          dlHost = u ? downloadUrlHost(u) : null;
        } catch {}
        if (dlHost && DRIVE_GATE_HOST_RE.test(dlHost)) {
          skipNote(candName, 'requires Google Drive integration');
        } else if (dlHost && !isAllowedDownloadHost(dlHost)) {
          skipNote(candName, `host not allowed (${dlHost})`);
        } else {
          const name = sanitizeDownloadName(
            (dl.suggestedFilename && dl.suggestedFilename()) || candName || 'file'
          );
          const dest = destFor(name);
          const saveRemMs = deadline - Date.now();
          if (saveRemMs <= 0) {
            skipNote(name, 'session cap exceeded');
            return;
          }
          const CAP_TIMEOUT = Symbol('CAP_TIMEOUT');
          const savePromise = dl.saveAs(`${dest}.part`);
          const saveRes = await withTimeout(
            savePromise,
            Math.max(1, saveRemMs),
            CAP_TIMEOUT
          ).catch(() => null);
          if (saveRes === CAP_TIMEOUT || Date.now() >= deadline) {
            startDownloadCancel(dl);
            // Дожидаемся отменённого saveAs в пределах бюджета уборки:
            // запоздалое завершение не должно записать .part после unlink.
            const cleanupPartFile = () => {
              try { if (fs.existsSync(`${dest}.part`)) fs.unlinkSync(`${dest}.part`); } catch {}
            };
            const saveSettled = savePromise.then(() => {}, () => {});
            saveSettled.then(cleanupPartFile);
            try { await withTimeout(saveSettled, DL_CLEANUP_BUDGET_MS, null); } catch {}
            cleanupPartFile();
            skipNote(name, 'session cap exceeded');
            return;
          }
          let st;
          try {
            st = fs.statSync(`${dest}.part`);
          } catch {
            skipNote(name, 'download did not materialize');
            return;
          }
          if (st.size > maxBytes) {
            try {
              fs.unlinkSync(`${dest}.part`);
            } catch {}
            skipNote(name, `too large (${st.size} bytes > ${maxBytes})`);
            return;
          }
          if (Date.now() >= deadline) {
            try { if (fs.existsSync(`${dest}.part`)) fs.unlinkSync(`${dest}.part`); } catch {}
            skipNote(name, 'session cap exceeded');
            return;
          }
          fs.renameSync(`${dest}.part`, dest);
          files.push({ path: dest, name, mimeType: mimeFromName(name), sizeBytes: st.size, candidateId: candId });
          if (candId) downloadedCandidateIds.add(candId);
          successfulDownload = dl;
        }
      } else if (winner.kind === 'page') {
        const p = winner.page;
        try {
          // URL и хост уже завалидированы в inspectNewPage (allowed|drive).
          if (classifyDlUrl(winner.url) === 'drive') {
            skipNote(candName, 'requires Google Drive integration');
          } else {
            await fetchUrlToFile(winner.url, candName, candId);
          }
        } finally {
          try {
            await dlCleanupCall(() => (p.close ? p.close() : null));
          } catch {}
        }
      } else if (winner.kind === 'response') {
        const resp = winner.resp;
        // Хост ответа уже проверен в слушателе (allowed|drive, 2xx).
        if (classifyDlUrl(winner.url) === 'drive') {
          skipNote(candName, 'requires Google Drive integration');
        } else {
          let body = null;
          let headers = {};
          try {
            headers = (resp.headers && resp.headers()) || {};
            const respRemMs = deadline - Date.now();
            if (respRemMs > 0) {
              body = await withTimeout(resp.body(), Math.max(1, respRemMs), null).catch(() => null);
            }
          } catch {}
          if (!body || Date.now() >= deadline) {
            skipNote(candName, 'session cap exceeded');
            return;
          }
          if (body && body.length) {
            const ct = String(headers['content-type'] || '').toLowerCase();
            const candNameOrFetched = nameForFetched(headers, winner.url, candName);
            if (!isValidResponseContent(body, ct, candNameOrFetched)) {
              skipNote(candName, 'telemetry/rpc');
            } else {
              saveBufferToFile(
                candNameOrFetched,
                headers['content-type'],
                body,
                candId
              );
            }
          } else if (winner.url) {
            await fetchUrlToFile(winner.url, candName, candId);
          } else {
            skipNote(candName, 'download did not materialize');
          }
        }
      } else if (winner.kind === 'blob') {
        const entry = winner.entry;
        const host = downloadUrlHost(entry.url);
        if (host && !isAllowedDownloadHost(host)) {
          skipNote(candName, `host not allowed (${host})`);
        } else {
          // Байты читаем из сохранённого Blob — переживает revokeObjectURL;
          // запасной путь — fetch(blob: URL) по старой схеме (ревью PLUG-376).
          const data = await dlCall(() => page
            .evaluate(async ({ url, lim }) => {
              try {
                let buf = null;
                let mime = '';
                const rec = (window.__argonDlBlobs || []).find((e) => e && e.url === url);
                const blob = rec && rec.blob;
                if (blob && typeof blob.arrayBuffer === 'function') {
                  if ((blob.size || 0) > lim) return { tooLarge: blob.size };
                  mime = blob.type || '';
                  buf = await blob.arrayBuffer();
                } else {
                  const r = await fetch(url);
                  const cl = Number((r.headers && r.headers.get('content-length')) || 0);
                  if (cl > lim) return { tooLarge: cl };
                  mime = (r.headers && r.headers.get('content-type')) || '';
                  buf = await r.arrayBuffer();
                }
                if (!buf || buf.byteLength > lim) {
                  return { tooLarge: buf ? buf.byteLength : 0 };
                }
                const bytes = new Uint8Array(buf);
                let s = '';
                for (let i = 0; i < bytes.length; i += 0x8000) {
                  s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
                }
                return { b64: btoa(s), mime };
              } catch {
                return null;
              }
            }, { url: entry.url, lim: maxBytes })).catch(() => null);
          if (data === GEN_BUDGET_EXHAUSTED) {
            skipNote(candName, 'session cap exceeded');
            return;
          }
          if (data && data.tooLarge != null) {
            skipNote(candName, `too large (${data.tooLarge} bytes > ${maxBytes})`);
          } else if (data && data.b64) {
            const body = Buffer.from(data.b64, 'base64');
            saveBufferToFile(candName, data.mime || entry.type, body, candId);
          } else {
            skipNote(candName, 'blob fetch failed');
          }
        }
      }
    } catch (e) {
      winnerProcessingErrored = true;
      skipNote(candName, String((e && e.message) || e));
    } finally {
      const waitForCleanup = winnerProcessingErrored || Date.now() >= deadline;
      const cleanupJobs = [];
      if (waitForCleanup) {
        cleanupJobs.push(flushDownloadCleanup());
      } else {
        armDownloadCleanup();
      }
      // Вкладка, отдавшая download-ивент, тоже закрывается.
      if (winner && winner.page && typeof winner.page.close === 'function') {
        const closeJob = dlCleanupCall(() => winner.page.close());
        if (waitForCleanup) cleanupJobs.push(closeJob);
        else closeJob.catch(() => {});
      }
      if (cleanupJobs.length) await Promise.allSettled(cleanupJobs);
    }
  };

  for (const c of cands) {
    const candId = candidateId(c);
    if (downloadedCandidateIds.has(candId)) {
      continue;
    }
    if (files.length >= maxCount) {
      skipNote(c.name || c.href || 'file', `count limit (${maxCount})`);
      continue;
    }
    if (Date.now() >= deadline) {
      skipNote(c.name || c.href || 'file', 'session cap exceeded');
      break;
    }
    if (opts.throwIfCancelled) {
      try {
        await opts.throwIfCancelled();
      } catch {
        return packResult({ hasGeneratedFile: files.length > 0 });
      }
    }
    if (attemptsState.tries >= attemptBudget) {
      skipNote(c.name || c.href || 'file', `attempt budget (${attemptBudget})`);
      continue;
    }
    attemptsState.tries += 1;
    if (c.kind === 'link') {
      const linkName = c.name || nameFromUrl(c.href) || 'file';
      const hrefCls = classifyDlUrl(c.href);
      // Белый список DOM-скана пропускает *.google.com — ссылку на
      // Docs/Drive viewer нельзя стягивать как файл (ревью PLUG-376).
      if (hrefCls === 'drive') {
        skipNote(linkName, 'requires Google Drive integration');
      } else if (hrefCls !== 'allowed') {
        skipNote(linkName, `host not allowed (${dlHostNote(c.href)})`);
      } else {
        try {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            skipNote(linkName, 'session cap exceeded');
            break;
          }
          const ctx = page.context && page.context();
          const req = ctx && ctx.request;
          if (!req) throw new Error('no request context');
          const resp = await dlCall(() =>
            req.get(c.href, { timeout: Math.min(15000, Math.max(1, deadline - Date.now())) })
          );
          if (resp === GEN_BUDGET_EXHAUSTED || Date.now() >= deadline) {
            skipNote(linkName, 'session cap exceeded');
            break;
          }
          // req.get идёт по редиректам — финальный хост проверяем тоже.
          const finalUrl = (typeof resp.url === 'function' && resp.url()) || c.href;
          const fCls = classifyDlUrl(finalUrl);
          if (fCls === 'drive') {
            skipNote(linkName, 'requires Google Drive integration');
          } else if (fCls !== 'allowed') {
            skipNote(linkName, `host not allowed (${dlHostNote(finalUrl)})`);
          } else if (!resp.ok()) {
            if (c.canClick) {
              await tryDownloadByClick(c);
            } else {
              skipNote(linkName, `http ${resp.status()}`);
            }
          } else {
            const headers = resp.headers();
            const cl = Number(headers['content-length'] || 0);
            if (cl > maxBytes) {
              skipNote(linkName, `too large (${cl} bytes > ${maxBytes})`);
            } else {
              const linkRemMs = deadline - Date.now();
              if (linkRemMs <= 0) {
                skipNote(linkName, 'session cap exceeded');
                break;
              }
              const body = await withTimeout(resp.body(), Math.max(1, linkRemMs), null).catch(() => null);
              if (!body || Date.now() >= deadline) {
                skipNote(linkName, 'session cap exceeded');
                break;
              }
              if (body.length > maxBytes) {
                skipNote(linkName, `too large (${body.length} bytes > ${maxBytes})`);
              } else {
                const name = sanitizeDownloadName(
                  fileNameFromDisposition(headers['content-disposition']) ||
                    c.name ||
                    nameFromUrl(finalUrl) ||
                    'file'
                );
                const dest = destFor(name);
                const tmp = `${dest}.part`;
                if (Date.now() >= deadline) {
                  skipNote(linkName, 'session cap exceeded');
                  break;
                }
                fs.writeFileSync(tmp, body);
                if (Date.now() >= deadline) {
                  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
                  skipNote(linkName, 'session cap exceeded');
                  break;
                }
                fs.renameSync(tmp, dest);
                files.push({
                  path: dest,
                  name,
                  mimeType: String(headers['content-type'] || '').split(';')[0].trim() || mimeFromName(name),
                  sizeBytes: body.length,
                  candidateId: candId,
                });
                if (candId) downloadedCandidateIds.add(candId);
              }
            }
          }
        } catch (e) {
          if (c.canClick) {
            await tryDownloadByClick(c);
          } else {
            skipNote(linkName, String((e && e.message) || e));
          }
        }
      }
    } else {
      await tryDownloadByClick(c);
    }
  }
  return packResult({ hasGeneratedFile: files.length > 0 });
}

async function downloadGeneratedMedia(page, targetPath) {
  const fs = require('fs');
  const path = require('path');
  const resolvedTarget = path.resolve(targetPath);

  await page.waitForTimeout(1000);

  // 1. Check for rendered image in latest response via canvas toDataURL
  const imgDataUrl = await safeEval(page, () => {
    const lastResp = document.querySelector('model-response:last-of-type');
    if (!lastResp) return null;
    const img = lastResp.querySelector(
      'generated-image img, img.image, .image-container img, img[src*="blob:"], img[src*="googleusercontent"], img'
    );
    if (!img) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width || 1024;
      canvas.height = img.naturalHeight || img.height || 1024;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL('image/png');
    } catch (e) {
      return null;
    }
  });

  if (imgDataUrl && imgDataUrl.startsWith('data:image/')) {
    let dest = resolvedTarget;
    if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
      dest = path.join(resolvedTarget, `gemini-image-${Date.now()}.png`);
    } else if (!path.extname(dest)) {
      dest = `${dest}.png`;
    }
    const base64 = imgDataUrl.split(',')[1];
    fs.writeFileSync(dest, Buffer.from(base64, 'base64'));
    return dest;
  }

  // 2. Check for download button on latest response
  const downloadBtn = await safeQuery(page,
    'model-response:last-of-type button[aria-label*="Download" i], model-response:last-of-type a[download], [data-test-id*="download"]'
  );

  if (downloadBtn) {
    try {
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 8000 }),
        downloadBtn.click()
      ]);
      let dest = resolvedTarget;
      if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
        dest = path.join(resolvedTarget, download.suggestedFilename() || 'gemini-media');
      }
      await download.saveAs(dest);
      return dest;
    } catch {}
  }

  // 3. Check for generated image in latest response with data: URI
  const imgData = await safeEval(page, () => {
    const lastResp = document.querySelector('model-response:last-of-type');
    if (!lastResp) return null;
    const img = lastResp.querySelector(
      'generated-image img, img[src*="googleusercontent"], img[src*="blob:"], .image-container img'
    );
    if (!img) return null;
    return { src: img.src, alt: img.alt || '' };
  });

  if (imgData && imgData.src) {
    let dest = resolvedTarget;
    if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
      dest = path.join(resolvedTarget, `gemini-media-${Date.now()}.png`);
    } else if (!path.extname(dest)) {
      dest = `${dest}.png`;
    }

    if (imgData.src.startsWith('data:')) {
      const base64 = imgData.src.split(',')[1];
      fs.writeFileSync(dest, Buffer.from(base64, 'base64'));
      return dest;
    }
  }

  return null;
}

async function getBrowserStatus(opts = {}) {
  const cdpUp = await isCdpReady();
  const runningMode = getRunningChromeMode();
  const runningProfile = getRunningChromeProfile();
  const activeProfile = profileManager.getActiveProfile();

  if (!cdpUp) {
    return {
      connected: false,
      mode: null,
      runningProfile: null,
      activeProfile,
      tabs: []
    };
  }

  const playwright = getPlaywright();
  const browser = await playwright.chromium.connectOverCDP(cdpUrl());
  const tabs = [];

  try {
    for (const ctx of browser.contexts()) {
      for (const [idx, page] of ctx.pages().entries()) {
        const title = await page.title().catch(() => 'Untitled');
        tabs.push({
          index: idx + 1,
          title: title.trim(),
          url: page.url()
        });
      }
    }
  } finally {
    await browser.close();
  }

  return {
    connected: true,
    mode: runningMode || 'visible',
    runningProfile,
    activeProfile,
    tabs
  };
}

module.exports = {
  getPlaywright,
  setCdpPort,
  ModelUnavailable,
  RESET_REGEX_EXTENDED,
  selectModelAndThinking,
  isModelShown,
  readSelectionDom,
  readSelectionState,
  menuItemHasLockIcon,
  upsellDialogConfirmsLock,
  markVisibleDialogs,
  isSiteNotice,
  clickSiteErrorRetry,
  stopGeneration,
  findTurnTarget,
  checkTurnStatus,
  buildTargetOutline,
  resolveStallThresholds,
  isTurnComplete,
  waitForHistoryStabilization,
  fileResponseHistory,
  captureFileResponse,
  getGeminiPage,
  checkRobotVerification,
  dismissOverlays,
  sendPrompt,
  ensureChrome,
  stopChrome,
  isCdpReady,
  getRunningChromeMode,
  getRunningChromeProfile,
  getBrowserStatus,
  getUploadToolsButton,
  attachFile,
  collectGeneratedFiles,
  findGeneratedFileCandidates,
  sanitizeDownloadName,
  isAllowedDownloadHost,
  downloadUrlHost,
  downloadGeneratedMedia,
  TELEMETRY_OR_RPC_URL_RE,
  isTelemetryOrRpcName,
  isJsonEnvelope,
  isBinaryMimeOrExt,
  isValidResponseContent,
  listConversations,
  listConversationsInternal,
  getConversationTranscript,
  deleteConversation,
  deleteConversationInternal,
  captureUsageLimits: usageLimits.captureUsageLimits,
  parseUsageLimits: usageLimits.parseUsageLimits,
  extractWrbFrames: usageLimits.extractWrbFrames,
  findMetricRecords: usageLimits.findMetricRecords,
  readAccountsUsage: usageLimits.readAccountsUsage,
  updateAccountUsage: usageLimits.updateAccountUsage,
  parseHNvQHb,
  unwrapUrl,
  isGoogleSearchUrl,
  usageLimits,
  profileManager,
  candidateId,
  candidatesSignature,
  MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
  extractMessageContentAnswerText,
  _setDriverHooks
};

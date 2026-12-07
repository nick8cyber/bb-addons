// PLUG-470 D8–D11: inner-agent §7.4.6 r22 «Ход с ошибкой сайта», §7.4.2 п. 5.
// The fixture page gemini-error-turn.html is built from the screenshot of
// 4 Dec 2026 — its selectors are not confirmed by live markup.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { server } from "./fixtures/isolated-server.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const { sendPrompt, dismissOverlays, _setDriverHooks } = driver;
const { classifyFailure, formatStallOutcomeReason } = server;
const FIXTURE = readFileSync(new URL("./fixtures/gemini-error-turn.html", import.meta.url), "utf8");
const PROMPT = "Correct the previous reply and return the verdict";
const mask = (text) => text.replace(/secret_[a-z_]+/g, "[MASKED]");
const probeArgs = {
  fnSrc: driver.findTurnTarget.toString(), checkSrc: driver.checkTurnStatus.toString(),
  mcTextSrc: driver.extractMessageContentAnswerText.toString(), statusSelector: driver.MESSAGE_CONTENT_SERVICE_STATUS_SELECTOR,
};
const probeStatus = ({ fnSrc, checkSrc, mcTextSrc, statusSelector }) => {
  window.__webGeminiFindTurnTarget = (0, eval)("(" + fnSrc + ")");
  window.__webGeminiExtractMessageContentAnswerText = (0, eval)("(" + mcTextSrc + ")");
  window.__webGeminiMessageContentServiceStatusSelector = statusSelector;
  return (0, eval)("(" + checkSrc + ")")(document, 0, null, { statusSelector });
};

let browser;
test.before(async () => {
  browser = await driver.getPlaywright().chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); });

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-site-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixturePage(t, { scenario = "success", html = FIXTURE } = {}) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  t.after(() => page.close().catch(() => {}));
  await page.setContent(html.replace("PROMPT", PROMPT));
  await page.evaluate((value) => { document.body.dataset.scenario = value; }, scenario);
  return page;
}

// The driver runs against a stub page for navigation and typing; every DOM
// probe of the turn (status, overlays, retry click, evidence) runs on the
// real fixture page in Chromium.
function hybridPage(real) {
  const calls = { screenshots: 0 };
  const page = {
    calls,
    url: () => "https://gemini.google.com/app/c/deadbeefcafef00d",
    goto: async () => {},
    reload: async () => {},
    waitForSelector: async () => ({ click: async () => {} }),
    waitForTimeout: (ms = 200) => delay(Math.min(ms, 250)),
    keyboard: { press: async () => {}, insertText: async () => {} },
    $: async () => null,
    $$: async () => [],
    screenshot: async () => { calls.screenshots += 1; return Buffer.from("FAKE_PNG"); },
    evaluate: async (fn, arg) => {
      const source = typeof fn === "function" ? fn.toString() : "";
      if (source.includes("maxLength")) return null;
      if (arg && typeof arg === "object" && arg.sel) return true;
      const realProbe = typeof arg === "string" || fn === driver.clickSiteErrorRetry || source.includes("clickSiteErrorRetry") ||
        (arg && typeof arg === "object" && (arg.checkSrc || "statusSelector" in arg));
      if (realProbe) return real.evaluate(fn, arg);
      if (arg && typeof arg === "object" && arg.fnSrc) return true;
      return null;
    },
  };
  return page;
}

function hooks(page) {
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => page,
  });
}

const run = (dir, extra = {}) => sendPrompt({
  prompt: PROMPT,
  isNewChat: false,
  convId: "deadbeefcafef00d",
  stallMs: 600_000,
  stateDir: dir,
  screenshotDir: join(dir, "turn-0001"),
  attempt: 1,
  accountId: "fixture",
  maskText: mask,
  ...extra,
});

test("a site notice is not a dialog", async (t) => {
  const dir = tempDir(t);
  const page = await fixturePage(t, { scenario: "ignored" });
  // The notice of the live case is skipped by the dialog recogniser.
  await dismissOverlays(page, { isTurn: true, screenshotDir: dir });
  assert.equal(await page.locator("#notice-pane").isVisible(), true, "the notice is not closed");

  // The same element inside a dialog container stays a dialog.
  const inDialog = await fixturePage(t, {
    html: FIXTURE.replace('<mat-snack-bar-container class="mat-mdc-snack-bar-container">', '<mat-dialog-container><mat-snack-bar-container class="mat-mdc-snack-bar-container">')
      .replace("</mat-snack-bar-container>", "</mat-snack-bar-container></mat-dialog-container>"),
  });
  await assert.rejects(dismissOverlays(inDialog, { isTurn: true, screenshotDir: dir }), (err) => err.code === "WEB_GEMINI_UNKNOWN_DIALOG");

  // A visible modal backdrop makes it a dialog as well.
  const withBackdrop = await fixturePage(t, {
    html: FIXTURE.replace('<div class="cdk-global-overlay-wrapper">', '<div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div><div class="cdk-global-overlay-wrapper">'),
  });
  await assert.rejects(dismissOverlays(withBackdrop, { isTurn: true, screenshotDir: dir }), (err) => err.code === "WEB_GEMINI_UNKNOWN_DIALOG");

  // Predicate on the page.
  const notice = await page.evaluate((src) => (0, eval)("(" + src + ")")(document.querySelector("#notice-pane"), document), driver.isSiteNotice.toString());
  assert.equal(notice, true);

  // In the evidence record the notice goes to page.notices, not dialogs.
  const real = await fixturePage(t, { scenario: "again" });
  hooks(hybridPage(real));
  try {
    await assert.rejects(run(dir), (err) => {
      assert.equal(err.code, "WEB_GEMINI_SITE_ERROR");
      const { page: state } = err.stallEvidence.record;
      assert.deepEqual(state.dialogs, []);
      assert.equal(state.notices.length, 1);
      assert.match(state.notices[0].text, /^Что-то пошло не так\. \(1\)/);
      assert.equal(state.notices[0].role, "status");
      return true;
    });
  } finally {
    _setDriverHooks(null);
  }
});

test("a site error turn is retried once", async (t) => {
  const dir = tempDir(t);
  const real = await fixturePage(t, { scenario: "success" });
  hooks(hybridPage(real));
  try {
    const started = Date.now();
    const res = await run(dir);
    assert.match(String(res?.text ?? ""), /Final answer after retry\./);
    assert.equal(await real.evaluate(() => window.retryClicks), 1);
    assert.ok(Date.now() - started < 60_000, "no STALL_MS wait");
  } finally {
    _setDriverHooks(null);
  }
  // The error block without message-content is recognised as well.
  const status = await (await fixturePage(t, {
    html: FIXTURE.replace('<message-content class="model-response-text">', "<div>").replace("</message-content>", "</div>"),
  })).evaluate(probeStatus, probeArgs);
  assert.equal(status.siteError, true);
  assert.equal(status.hasFinishedContent, false);
  // An answer with real content and a retry-like label is not a site error.
  const answered = await (await fixturePage(t, {
    html: FIXTURE.replace("<span>Произошла ошибка.</span>", "<span>Тест упал: Произошла ошибка в модуле, исправь импорт.</span>"),
  })).evaluate(probeStatus, probeArgs);
  assert.equal(answered.siteError, false);
});

test("a repeated or unaccepted retry fails fast without parking the account", async (t) => {
  for (const scenario of ["again", "ignored"]) {
    const dir = tempDir(t);
    const real = await fixturePage(t, { scenario });
    hooks(hybridPage(real));
    try {
      const started = Date.now();
      await assert.rejects(run(dir), (err) => {
        assert.equal(err.code, "WEB_GEMINI_SITE_ERROR", scenario + ": " + err.message);
        assert.equal(err.stallEvidence.record.branch, "site-error");
        assert.equal(err.stallEvidence.record.code, "WEB_GEMINI_SITE_ERROR");
        assert.ok(existsSync(join(dir, "turn-0001", "evidence", "a1-site-error.json")));
        return true;
      });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 40_000, scenario + ": the driver does not wait for STALL_MS (" + elapsed + " ms)");
      if (scenario === "ignored") assert.ok(elapsed >= 9_000, "the retry gets up to 10 s to be accepted");
      assert.equal(await real.evaluate(() => window.retryClicks), 1, scenario + ": exactly one click");
    } finally {
      _setDriverHooks(null);
    }
  }

  // Category site-error: no cooldown, no parking; outcome line "site error:".
  const err = Object.assign(new Error("site error: the page showed an error block in the response and the retry was not accepted"),
    { code: "WEB_GEMINI_SITE_ERROR" });
  assert.deepEqual(classifyFailure(err), { category: "site-error", cooldownMs: 0, untilMs: 0, rotatable: true, parkedReason: null });
  assert.equal(formatStallOutcomeReason("site-error", null), "site error: evidence=none");

  const mock = await studioServer(t, {
    task: true,
    accounts: ["a"],
    env: { WEB_GEMINI_SITE: "gemini" },
    model: `() => {
      const error = new Error("site error: the page showed an error block in the response again after one retry");
      error.code = "WEB_GEMINI_SITE_ERROR";
      error.stallEvidence = { path: "inner-agent/turns/k/turn-0001/evidence/a1-site-error.json",
        record: { attempt: 1, branch: "site-error", code: "WEB_GEMINI_SITE_ERROR", sinceProgressMs: 1000,
          page: { targetFound: true, hasStopButton: false, isGenerating: false, hasFinishedContent: false, domIdleMs: 500,
            dialogs: [], notices: [{ role: "status", ariaLabel: null, text: "Что-то пошло не так." }] }, snapshot: null } };
      throw error;
    }`,
  });
  const { error } = await mock.prompt(await mock.newSession(), "# SE-1 · Check\n\n## Description\n\nCheck the notes.");
  assert.ok(error);
  assert.match(error.message, /^\[web-gemini:failed\] site error: stop=no target=yes generating=no answer=no status=- domIdle=0m0s noProgress=0m1s dialogs=0 shot=no evidence=turn-0001\/evidence\/a1-site-error\.json$/, error.message);
  assert.doesNotMatch(error.message, /Что-то пошло не так/);
  const a = mock.ledger().accounts.a ?? {};
  assert.ok(!a.parkedReason, "not parked");
  assert.ok(!(a.cooldownUntilMs > Date.now()), "not cooled");
});

test("the generation cap during the retry wait is a stream timeout, not a site error", async (t) => {
  const dir = tempDir(t);
  const real = await fixturePage(t, { scenario: "ignored" });
  hooks(hybridPage(real));
  const saved = process.env.WEB_GEMINI_SESSION_CAP_MS;
  process.env.WEB_GEMINI_SESSION_CAP_MS = "4000";
  try {
    await assert.rejects(run(dir), (err) => {
      assert.equal(err.code, "WEB_GEMINI_STREAM_TIMEOUT", err.code + ": " + err.message);
      assert.notEqual(err.stallEvidence?.record?.branch, "site-error");
      return true;
    });
    assert.equal(await real.evaluate(() => window.retryClicks), 1, "the retry was clicked once before the cap");
  } finally {
    if (saved === undefined) delete process.env.WEB_GEMINI_SESSION_CAP_MS;
    else process.env.WEB_GEMINI_SESSION_CAP_MS = saved;
    _setDriverHooks(null);
  }
});

test("dialog evidence keeps the triggering dialog text", async (t) => {
  for (const present of [[], [{ role: "dialog", ariaLabel: null, text: "Other secret_token dialog" }]]) {
    const dir = tempDir(t);
    const page = {
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
      waitForSelector: async () => ({ click: async () => {} }),
      waitForTimeout: async () => {},
      keyboard: { press: async () => {}, insertText: async () => {} },
      $: async () => null,
      $$: async () => [],
      screenshot: async () => Buffer.from("PNG"),
      evaluate: async (fn, arg) => {
        if (arg && typeof arg === "object" && arg.checkSrc && arg.noticeSrc) {
          // Evidence probe: the triggering dialog is already gone from the page.
          return { targetFound: false, hasStopButton: false, bodyText: "", rawDialogs: present, rawNotices: [] };
        }
        if (arg && typeof arg === "object" && arg.sel) return true;
        if (arg && typeof arg === "object" && arg.fnSrc) return true;
        return null;
      },
    };
    _setDriverHooks({
      ensureChrome: async () => {},
      connectOverCDP: async () => ({ close: async () => {} }),
      getGeminiPage: async () => page,
      dismissOverlays: async () => {
        const err = new Error("unknown dialog: Usage limit reached");
        err.code = "WEB_GEMINI_UNKNOWN_DIALOG";
        err.dialogText = "Usage limit   reached. secret_key Try again later.";
        throw err;
      },
    });
    try {
      await assert.rejects(sendPrompt({ prompt: PROMPT, convId: "conv-dialog", stateDir: dir, screenshotDir: join(dir, "turn-0001"), attempt: 1, maskText: mask }),
        (err) => {
          assert.equal(err.code, "WEB_GEMINI_UNKNOWN_DIALOG");
          const { dialogs } = err.stallEvidence.record.page;
          assert.deepEqual(dialogs[0], { role: "dialog", ariaLabel: null, text: "Usage limit reached. [MASKED] Try again later." });
          assert.equal(dialogs.length, 1 + present.length);
          if (present.length) assert.equal(dialogs[1].text, "Other [MASKED] dialog");
          return true;
        });
      const saved = JSON.parse(readFileSync(join(dir, "turn-0001", "evidence", "a1-dialog.json"), "utf8"));
      assert.equal(saved.page.dialogs[0].text, "Usage limit reached. [MASKED] Try again later.");
    } finally {
      _setDriverHooks(null);
    }
  }
});

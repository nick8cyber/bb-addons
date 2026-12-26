import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { findStudioTab, makeStudioPage } from "./fixtures/studio-page.mjs";

let fixture;
test.before(async () => {
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
  fixture = await makeStudioPage();
});
test.after(async () => { await fixture?.close(); });

test("copy capture is re-armed on every turn", async () => {
  const seed = await fixture.run({ requireFullDelivery: true });
  const browser = await fixture.connect();
  try {
    const page = await findStudioTab(browser, seed.convId);
    await page.evaluate(() => sessionStorage.setItem("mock-restore-turn", "1"));
    await page.reload();
    assert.equal(await page.evaluate(() => Boolean(window.__bbStudioCopyArmed)), false);
    const continued = await fixture.run({ isNewChat: false, convId: seed.convId,
      prompt: "follow up after reload", requireFullDelivery: true });
    assert.equal(continued.convId, seed.convId);
    assert.equal(continued.text, "follow up after reload");
    assert.equal(continued.textSource, "aistudio-copy-markdown");
    assert.equal(await page.evaluate(() => Boolean(window.__bbStudioCopyArmed)), true);
  } finally { await browser.close(); }
});

test("task turn fails closed when markdown capture fails", async () => {
  const seed = await fixture.run({ requireFullDelivery: true });
  const browser = await fixture.connect();
  try {
    const page = await findStudioTab(browser, seed.convId);
    const chunks = [];
    await assert.rejects(fixture.run({
      prompt: "empty capture", isNewChat: false, convId: seed.convId, requireFullDelivery: true,
      onChunk: (chunk) => chunks.push(chunk),
    }), { code: "WEB_GEMINI_AISTUDIO_CAPTURE_FAILED" });
    assert.equal(await page.evaluate(() => document.body.dataset.copies), "4");
    assert.deepEqual(chunks, []);
  } finally { await browser.close(); }
});

test("chat falls back to page text and mismatch is diagnostic only", async () => {
  const empty = await fixture.run({ prompt: "empty capture" });
  assert.equal(empty.textSource, "aistudio-dom");
  assert.match(empty.text, /finding one/);
  const mismatch = await fixture.run({ prompt: "copy mismatch", requireFullDelivery: true });
  assert.equal(mismatch.textSource, "aistudio-copy-markdown");
  assert.equal(mismatch.meta.copyMismatch, true);
  assert.equal(mismatch.text, "unrelated response");
});

test("driver tests cannot be skipped", () => {
  const tests = readFileSync(new URL("./aistudio-driver.test.mjs", import.meta.url), "utf8");
  const recovery = readFileSync(new URL("./aistudio-driver-recovery.test.mjs", import.meta.url), "utf8");
  const browser = readFileSync(new URL("./fixtures/studio-page.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(tests, /\bskip\s*:/);
  assert.doesNotMatch(recovery, /\bskip\s*:/);
  assert.doesNotMatch(browser, /\bskip\s*:/);
  assert.match(browser, /GEMINI_CHROME_BIN \|\| process\.env\.CHROME_BIN \|\| chromium\.executablePath\(\)/);
  assert.match(browser, /fs\.accessSync\(browserPath, fs\.constants\.X_OK\)/);
});

test("fixtures resolve the browser library like the driver", () => {
  // provider-argon §6 п. 35 (r37): fixtures take playwright through the
  // driver's getPlaywright(), so the tests run in a copy without node_modules
  // when the library is in the server's external directory.
  const dir = new URL("./fixtures/", import.meta.url);
  for (const name of readdirSync(dir).filter((file) => /\.(?:c|m)?js$/.test(file))) {
    const source = readFileSync(new URL(name, dir), "utf8");
    assert.doesNotMatch(source, /require\(\s*["'`]playwright(?:-core)?["'`]\s*\)/, name);
    assert.doesNotMatch(source, /\bfrom\s+["'`]playwright(?:-core)?["'`]/, name);
    assert.doesNotMatch(source, /import\(\s*["'`]playwright(?:-core)?["'`]\s*\)/, name);
  }
  const page = readFileSync(new URL("studio-page.mjs", dir), "utf8");
  assert.match(page, /require\("\.\.\/\.\.\/src\/aistudio-driver\.js"\)\.getPlaywright\(\)/);
});

test("idle cleanup expires old tabs and keeps no more than three", async (t) => {
  process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS = "60000";
  t.after(() => { delete process.env.WEB_GEMINI_AISTUDIO_TAB_IDLE_MS; });
  const browser = await fixture.connect();
  try {
    const ctx = browser.contexts()[0];
    const make = async (name, age) => {
      const page = await ctx.newPage();
      await page.goto(fixture.mock.url);
      await page.evaluate(({ name, age }) => {
        window.name = name;
        window.__aistudioLastUsedAt = Date.now() - age;
      }, { name, age });
      return page;
    };
    const expired = await make("bb-aistudio:expired", 120_000);
    const foreign = await make("dashboard", 120_000);
    const fresh = await Promise.all([0, 1, 2, 3].map((n) => make("bb-aistudio:fresh-" + n, n)));
    const result = await fixture.run();
    assert.equal(expired.isClosed(), true);
    assert.equal(foreign.isClosed(), false);
    const survivors = await Promise.all(ctx.pages().filter((page) => page.url().startsWith(fixture.mock.url))
      .map((page) => page.evaluate(() => window.name)));
    assert.ok(survivors.filter((name) => name.startsWith("bb-aistudio:")).length <= 3);
    assert.ok(fresh.some((page) => page.isClosed()));
    assert.ok(survivors.includes("bb-aistudio:" + result.convId));
  } finally { await browser.close(); }
});

test("throttled retries do not wait beyond the remaining budget", async (t) => {
  // Scale the 60s / 120s delays to milliseconds while retaining the 3x factor.
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "2";
  process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS = "60,120";
  t.after(() => {
    process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES = "0";
    delete process.env.WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS;
  });
  const browser = await fixture.connect();
  try {
    await browser.contexts()[0].addCookies([{ name: "mockmode", value: "throttled", url: fixture.mock.url }]);
    const delays = [];
    await assert.rejects(fixture.run({ unavailableBudgetMs: 360, onRetry: (ms) => delays.push(ms) }), {
      code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE", kind: "throttled", retries: 1, waitedMs: 180,
    });
    assert.deepEqual(delays, [180]);
  } finally {
    await browser.contexts()[0].clearCookies();
    await browser.close();
  }
});

test("the CDP close callback closes only the tab owned by the attempt", async () => {
  const seed = await fixture.run();
  const browser = await fixture.connect();
  try {
    const kept = await findStudioTab(browser, seed.convId);
    let closeTab;
    await assert.rejects(fixture.run({
      prompt: "wait for stop",
      onAttemptPage: (close) => { if (close) closeTab = close; },
      onSubmitted: () => { void closeTab(); },
    }), { code: "WEB_GEMINI_AISTUDIO_PAGE_ERROR" });
    assert.equal(kept.isClosed(), false);
  } finally { await browser.close(); }
});

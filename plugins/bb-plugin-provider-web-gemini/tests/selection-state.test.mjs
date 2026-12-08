// PLUG-498 N1–N3: inner-agent r25 §7.6.1–§7.6.2 — selection state on every send
// (`driver:selection`, `selection` in `sendPrompt` result / `err.selection` / `record.json`)
// and opt-in selected-model check (`WEB_GEMINI_REQUIRE_MODEL_SHOWN=1`).
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as journal from "../src/turn-journal.mjs";
import { provider, workspace } from "./fixtures/task-provider.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const { sendPrompt, ModelUnavailable, _setDriverHooks } = driver;

const VERDICT_TASK =
  "# SEL-1 · Review notes\n\n## Description\n\nReview untouched.md.\n\n" +
  'End with JSON {"verdict":"OK"|"CHANGES","blockers":N}';
const ANSWER = 'All clear.\n{"verdict":"OK","blockers":0}';

let browser;
test.before(async () => {
  browser = await driver.getPlaywright().chromium.launch({ headless: true });
});
test.after(async () => {
  await browser?.close();
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const turnRecord = (ws) => {
  const [session] = journal.listSessionRecords(ws.state);
  const lastTurn = journal.listTurns(ws.state, session.key).at(-1);
  return {
    session,
    turn: lastTurn.record,
    dir: journal.turnDir(ws.state, session.key, lastTurn.turnNo),
  };
};

const logLines = (stateDir, stage) => {
  const logFile = join(stateDir, "acp-server.log");
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.includes(" " + stage + " "))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
};

const readLedger = (stateDir) =>
  existsSync(join(stateDir, "accounts-state.json"))
    ? JSON.parse(readFileSync(join(stateDir, "accounts-state.json"), "utf8"))
    : { accounts: {} };

function buildSelectionHtml({
  pickerText = "Hydrogen",
  pickerAria = "Выбор режима, сейчас используется Hydrogen",
  tierLabel = "Ultra",
  tierHidden = false,
  previews = 0,
  menuMode = "update", // "update" | "sticky" | "update-on-second" | "locked" | "upsell" | "missing" | "fail-second-open"
  updatedPickerText = "Neon",
  updatedPickerAria = "Выбор режима, сейчас используется Neon",
  answerText = "Ответ готов.",
  stallOnSend = false,
} = {}) {
  const chipsHtml = Array.from(
    { length: previews },
    (_, i) => `<file-preview style="display:inline-block;width:80px;height:24px">pkg-${i + 1}.md</file-preview>`
  ).join("");
  const tierHtml =
    tierLabel === null
      ? ""
      : `<span class="mavatar-tier-label" style="${tierHidden ? "display:none" : "display:inline-block"}">${tierLabel}</span>`;
  const ariaAttr = pickerAria === null ? "" : ` aria-label="${pickerAria.replace(/"/g, "&quot;")}"`;

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Offline Gemini Selection Fixture</title></head>
<body>
  <header>${tierHtml}</header>
  <main id="chat"></main>
  <div id="menu-root"></div>
  <div id="dialog-root"></div>
  <input-container class="input-area" style="display:block;padding:8px">
    <button id="picker-btn" class="input-area-switch"${ariaAttr} style="display:inline-block;width:140px;height:32px">${pickerText}</button>
    <button data-test-id="upload-button" aria-label="Upload & tools" style="display:inline-block;width:32px;height:32px">+</button>
    <input id="file-input" type="file" style="display:none">
    <div id="chips">${chipsHtml}</div>
    <div id="editor" contenteditable="true" role="textbox" style="display:block;width:400px;height:60px;border:1px solid #ccc"></div>
    <button id="send-btn" class="send-button" aria-label="Send message" style="display:inline-block;width:80px;height:32px">Send</button>
  </input-container>
  <script>
    window.__stats = { pickerClicks: 0, menuItemClicks: 0, thinkingClicks: 0, uploadClicks: 0, sendClicks: 0, totalControlClicks: 0 };
    const menuMode = ${JSON.stringify(menuMode)};
    const updatedText = ${JSON.stringify(updatedPickerText)};
    const updatedAria = ${JSON.stringify(updatedPickerAria)};
    const answerText = ${JSON.stringify(answerText)};
    const stallOnSend = ${JSON.stringify(stallOnSend)};

    const pickerBtn = document.getElementById("picker-btn");
    const menuRoot = document.getElementById("menu-root");
    const dialogRoot = document.getElementById("dialog-root");
    const fileInput = document.getElementById("file-input");
    const chips = document.getElementById("chips");
    const editor = document.getElementById("editor");
    const sendBtn = document.getElementById("send-btn");
    const chat = document.getElementById("chat");

    document.querySelector('[data-test-id="upload-button"]').addEventListener("click", () => {
      window.__stats.uploadClicks += 1;
      window.__stats.totalControlClicks += 1;
    });

    fileInput.addEventListener("change", () => {
      for (const f of fileInput.files || []) {
        const chip = document.createElement("file-preview");
        chip.style.cssText = "display:inline-block;width:90px;height:24px";
        chip.textContent = f.name;
        chips.appendChild(chip);
      }
    });

    pickerBtn.addEventListener("click", () => {
      window.__stats.pickerClicks += 1;
      window.__stats.totalControlClicks += 1;
      if (menuMode === "fail-second-open" && window.__stats.pickerClicks >= 2) {
        menuRoot.innerHTML = "";
        return;
      }
      const lockIcon = menuMode === "locked"
        ? '<mat-icon data-mat-icon-name="lock" class="lock" style="display:inline-block;width:16px;height:16px">lock</mat-icon>'
        : "";
      const neonItem = menuMode === "missing"
        ? ""
        : '<gem-menu-item id="item-neon" role="menuitem" data-mode-id="neon" style="display:block;width:200px;height:32px">Глубокий анализ\\n4 Neon' + lockIcon + '</gem-menu-item>';
      menuRoot.innerHTML =
        '<gem-menu role="menu" style="display:block;padding:4px;border:1px solid #444">' +
          '<gem-menu-item id="item-hydrogen" role="menuitem" data-mode-id="hydrogen" style="display:block;width:200px;height:32px">Повседневные дела\\n4 Hydrogen</gem-menu-item>' +
          neonItem +
          '<gem-menu-item id="item-thinking" role="menuitem" value="thinking_level" aria-expanded="true" aria-controls="think-sub" style="display:block;width:200px;height:32px">Уровень рассуждений</gem-menu-item>' +
          '<div id="think-sub" class="submenu-container" style="display:block">' +
            '<gem-menu-item id="think-high" role="menuitem" style="display:block;width:160px;height:28px">Высокий (High)</gem-menu-item>' +
            '<gem-menu-item id="think-medium" role="menuitem" style="display:block;width:160px;height:28px">Средний (Medium)</gem-menu-item>' +
          '</div>' +
        '</gem-menu>';

      const neonEl = document.getElementById("item-neon");
      if (neonEl) {
        neonEl.addEventListener("click", () => {
          window.__stats.menuItemClicks += 1;
          window.__stats.totalControlClicks += 1;
          menuRoot.innerHTML = "";
          if (menuMode === "update" || (menuMode === "update-on-second" && window.__stats.menuItemClicks >= 2)) {
            pickerBtn.textContent = updatedText;
            if (updatedAria !== null) pickerBtn.setAttribute("aria-label", updatedAria);
          } else if (menuMode === "upsell") {
            dialogRoot.innerHTML =
              '<mat-dialog-container role="dialog" style="display:block;width:300px;height:120px">' +
                '<p>Подписка Google AI Ultra</p>' +
                '<button type="button">Перейти на тариф Ultra</button>' +
                '<button type="button">Не сейчас</button>' +
              '</mat-dialog-container>';
          }
        });
      }
      for (const id of ["think-high", "think-medium"]) {
        const th = document.getElementById(id);
        if (th) {
          th.addEventListener("click", () => {
            window.__stats.thinkingClicks += 1;
            window.__stats.totalControlClicks += 1;
            menuRoot.innerHTML = "";
          });
        }
      }
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") menuRoot.innerHTML = "";
    });

    sendBtn.addEventListener("click", () => {
      window.__stats.sendClicks += 1;
      const uq = document.createElement("user-query");
      uq.textContent = editor.innerText || "";
      while (chips.firstChild) uq.appendChild(chips.firstChild);
      editor.innerHTML = "";
      chat.appendChild(uq);

      if (stallOnSend) {
        const stop = document.createElement("button");
        stop.setAttribute("aria-label", "Stop response");
        stop.setAttribute("data-test-id", "stop-button");
        stop.style.cssText = "display:inline-block;width:40px;height:24px";
        stop.textContent = "Stop";
        chat.appendChild(stop);
        return;
      }

      const mr = document.createElement("model-response");
      mr.innerHTML =
        '<message-content class="model-response-text" style="white-space:pre-wrap"></message-content>' +
        '<div class="actions-container"><button aria-label="Copy" style="display:inline-block;width:40px;height:20px">Copy</button></div>';
      mr.querySelector("message-content").textContent = answerText;
      chat.appendChild(mr);
    });
  </script>
</body>
</html>`;
}

async function createOfflinePage(t, htmlOpts = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close().catch(() => {}));
  const html = buildSelectionHtml(htmlOpts);
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("https://gemini.google.com/app")) {
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
      return;
    }
    if (url.startsWith("https://gemini.google.com/")) {
      await route.fulfill({ status: 200, contentType: "text/plain", body: "" });
      return;
    }
    await route.abort();
  });
  const page = await context.newPage();
  await page.goto("https://gemini.google.com/app/c_sel_fixture", { waitUntil: "domcontentloaded" });
  return page;
}

async function withDriverPage(page, fn) {
  const prevPark = process.env.GEMINI_PARK_IDLE;
  const prevStable = process.env.WEB_GEMINI_STABLE_DURATION_MS;
  process.env.GEMINI_PARK_IDLE = "0";
  process.env.WEB_GEMINI_STABLE_DURATION_MS = "60";
  _setDriverHooks({
    ensureChrome: async () => {},
    connectOverCDP: async () => ({ close: async () => {} }),
    getGeminiPage: async () => page,
  });
  try {
    return await fn();
  } finally {
    _setDriverHooks(null);
    if (prevPark === undefined) delete process.env.GEMINI_PARK_IDLE;
    else process.env.GEMINI_PARK_IDLE = prevPark;
    if (prevStable === undefined) delete process.env.WEB_GEMINI_STABLE_DURATION_MS;
    else process.env.WEB_GEMINI_STABLE_DURATION_MS = prevStable;
  }
}

test("every send records the selection state", async (t) => {
  const dir = tempDir(t);
  const mask = (s) => String(s).replace(/SECRET_TAG/g, "[MASKED]");

  // 1. Direct sendPrompt: clicking model + thinking, masking text fields, reading tierLabel & previews.
  const pageClicked = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    pickerAria: "Mode picker, currently Hydrogen",
    tierLabel: "Ultra SECRET_TAG",
    previews: 1,
    menuMode: "update",
    updatedPickerText: "Neon",
    updatedPickerAria: "Выбор режима, сейчас используется Neon SECRET_TAG",
  });
  const resClicked = await withDriverPage(pageClicked, () =>
    sendPrompt({
      prompt: "Check selection state",
      model: "neon",
      thinking: "high",
      convId: "c_sel_fixture",
      isNewChat: false,
      strict: true,
      strictModel: true,
      stateDir: dir,
      screenshotDir: join(dir, "turn-0001"),
      accountId: "acc1",
      maskText: mask,
    })
  );
  assert.deepEqual(resClicked.selection, {
    model: "neon",
    thinking: "high",
    modelStep: "clicked",
    thinkingStep: "clicked",
    pickerText: "Neon",
    pickerAria: "Выбор режима, сейчас используется Neon [MASKED]",
    shown: true,
    tierLabel: "Ultra [MASKED]",
    previews: 1,
  });

  // 2. Reading selection never opens menus or clicks controls: when model is already shown
  // and thinking is omitted, picker/menu click counters stay at 0.
  for (const [label, shownExpected] of [
    ["Neon", true],
    ["Deeper analysis", true],
    ["Hydrogen", false],
    ["Авто", false],
  ]) {
    const pageNoClick = await createOfflinePage(t, {
      pickerText: label,
      pickerAria: null,
      tierLabel: null,
      previews: 0,
      menuMode: "sticky",
    });
    const res = await withDriverPage(pageNoClick, () =>
      sendPrompt({
        prompt: "Read without clicking",
        model: "neon",
        thinking: null,
        convId: "c_sel_fixture",
        isNewChat: false,
        strict: false,
        strictModel: false,
        stateDir: dir,
        maskText: mask,
      })
    );
    const stats = await pageNoClick.evaluate(() => window.__stats);
    if (shownExpected) {
      assert.equal(stats.pickerClicks, 0, `${label}: reading selection must not click picker`);
      assert.equal(stats.menuItemClicks, 0, `${label}: reading selection must not click menu items`);
      assert.equal(stats.totalControlClicks, 0, `${label}: no control clicks during selection read`);
      assert.equal(res.selection.modelStep, "already");
    }
    assert.equal(res.selection.thinkingStep, "skipped");
    assert.equal(res.selection.shown, shownExpected, `shown for "${label}"`);
    assert.equal(res.selection.tierLabel, null, "missing tier label element yields null");
    assert.equal(res.selection.pickerText, label);
    assert.equal(res.selection.pickerAria, null);
    assert.equal(res.selection.previews, 0);
  }

  // Also check model=null, thinking=null: zero clicks on picker/menu even when button says Hydrogen.
  const pageSkipped = await createOfflinePage(t, { pickerText: "Hydrogen", pickerAria: null, tierLabel: null });
  const resSkipped = await withDriverPage(pageSkipped, () =>
    sendPrompt({
      prompt: "No model requested",
      model: null,
      thinking: null,
      convId: "c_sel_fixture",
      isNewChat: false,
      stateDir: dir,
      maskText: mask,
    })
  );
  const skippedStats = await pageSkipped.evaluate(() => window.__stats);
  assert.equal(skippedStats.totalControlClicks, 0, "selection read alone never clicks anything");
  assert.equal(resSkipped.selection.modelStep, "skipped");
  assert.equal(resSkipped.selection.thinkingStep, "skipped");

  // 3. Without maskText, all text fields of selection are null while non-text fields remain populated.
  const pageNoMask = await createOfflinePage(t, {
    pickerText: "Deeper analysis",
    pickerAria: "Mode picker Deeper analysis",
    tierLabel: "Ultra",
    previews: 2,
  });
  const resNoMask = await withDriverPage(pageNoMask, () =>
    sendPrompt({
      prompt: "No maskText provided",
      model: "neon",
      thinking: null,
      convId: "c_sel_fixture",
      isNewChat: false,
      strict: true,
      stateDir: dir,
      maskText: null,
    })
  );
  assert.deepEqual(resNoMask.selection, {
    model: "neon",
    thinking: null,
    modelStep: "already",
    thinkingStep: "skipped",
    pickerText: null,
    pickerAria: null,
    shown: true,
    tierLabel: null,
    previews: 2,
  });

  // 4. Error thrown after selection was read carries err.selection.
  const pageStall = await createOfflinePage(t, {
    pickerText: "Neon",
    pickerAria: "Mode picker Neon",
    tierLabel: "Ultra",
    previews: 0,
    stallOnSend: true,
  });
  await assert.rejects(
    withDriverPage(pageStall, () =>
      sendPrompt({
        prompt: "Will stall after send",
        model: "neon",
        thinking: null,
        convId: "c_sel_fixture",
        isNewChat: false,
        strict: true,
        stallMs: 250,
        stateDir: dir,
        screenshotDir: join(dir, "turn-0002"),
        maskText: mask,
      })
    ),
    (err) => {
      assert.equal(err.code, "WEB_GEMINI_STALLED");
      assert.ok(err.selection, "error after selection read must carry err.selection");
      assert.equal(err.selection.pickerText, "Neon");
      assert.equal(err.selection.shown, true);
      assert.equal(err.selection.tierLabel, "Ultra");
      return true;
    }
  );

  // 5. Errors before selection read carry NO err.selection:
  //    (a) WEB_GEMINI_PROMPT_TOO_LARGE
  await assert.rejects(
    withDriverPage(pageNoMask, () =>
      sendPrompt({
        prompt: "x".repeat(120_000),
        model: "neon",
        convId: "c_sel_fixture",
        stateDir: dir,
        maskText: mask,
      })
    ),
    (err) => {
      assert.equal(err.code, "WEB_GEMINI_PROMPT_TOO_LARGE");
      assert.equal(err.selection, undefined);
      return true;
    }
  );
  //    (b) ModelUnavailable (locked model)
  const pageLocked = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    menuMode: "locked",
  });
  await assert.rejects(
    withDriverPage(pageLocked, () =>
      sendPrompt({
        prompt: "Locked model",
        model: "neon",
        convId: "c_sel_fixture",
        strict: true,
        strictModel: true,
        stateDir: dir,
        maskText: mask,
      })
    ),
    (err) => {
      assert.ok(err instanceof ModelUnavailable);
      assert.equal(err.selection, undefined);
      return true;
    }
  );
  //    (c) WEB_GEMINI_DELIVERY_FAILED (missing required attachment)
  const pageDeliveryFail = await createOfflinePage(t, { pickerText: "Neon" });
  await assert.rejects(
    withDriverPage(pageDeliveryFail, () =>
      sendPrompt({
        prompt: "Missing attachment",
        model: "neon",
        convId: "c_sel_fixture",
        strict: true,
        requireFullDelivery: true,
        files: [join(dir, "does-not-exist.md")],
        stateDir: dir,
        maskText: mask,
      })
    ),
    (err) => {
      assert.equal(err.code, "WEB_GEMINI_DELIVERY_FAILED");
      assert.equal(err.selection, undefined);
      return true;
    }
  );

  // 6. Provider integration: task turn with 2 sends logs 2 driver:selection events and keeps
  // the last send's selection in record.json; regular chat also logs driver:selection;
  // pre-read failures emit NO driver:selection event.
  const ws = workspace(t, ["a"]);
  const app = provider(
    ws,
    `(options, count) => count === 1
      ? {
          text: '<tool name="read_file" path="untouched.md"/>',
          selection: {
            model: options.model, thinking: options.thinking,
            modelStep: "clicked", thinkingStep: "clicked",
            pickerText: "Neon", pickerAria: "Mode Neon", shown: true, tierLabel: "Ultra", previews: 1,
          },
        }
      : {
          text: ${JSON.stringify(ANSWER)},
          selection: {
            model: options.model, thinking: options.thinking,
            modelStep: "already", thinkingStep: "already",
            pickerText: "Deeper analysis", pickerAria: "Mode Deeper analysis", shown: true, tierLabel: "Ultra", previews: 0,
          },
        }`
  );
  const resp = await app.prompt(await app.session(), VERDICT_TASK);
  assert.equal(resp.result?.stopReason, "end_turn", JSON.stringify(resp.error));
  const selEvents = logLines(ws.state, "driver:selection");
  assert.equal(selEvents.length, 2, "one driver:selection per send");
  for (const ev of selEvents) {
    for (const k of [
      "sessionId",
      "account",
      "model",
      "thinking",
      "modelStep",
      "thinkingStep",
      "pickerText",
      "pickerAria",
      "shown",
      "tierLabel",
      "previews",
    ]) {
      assert.ok(k in ev, `driver:selection must have ${k}`);
    }
  }
  assert.equal(selEvents[0].pickerText, "Neon");
  assert.equal(selEvents[1].pickerText, "Deeper analysis");
  assert.deepEqual(turnRecord(ws).turn.selection, {
    model: "neon",
    thinking: "medium",
    modelStep: "already",
    thinkingStep: "already",
    pickerText: "Deeper analysis",
    pickerAria: "Mode Deeper analysis",
    shown: true,
    tierLabel: "Ultra",
    previews: 0,
  });

  // Regular chat also writes driver:selection.
  const chatSrv = await studioServer(t, {
    task: false,
    accounts: ["chatAcc"],
    env: { WEB_GEMINI_SITE: "gemini" },
    model: `(call, options) => ({
      text: "Hello from regular chat",
      selection: {
        model: options.model, thinking: options.thinking,
        modelStep: "already", thinkingStep: "already",
        pickerText: "Neon", pickerAria: null, shown: true, tierLabel: "Ultra", previews: 0,
      },
    })`,
  });
  const chatSid = await chatSrv.newSession();
  const chatRes = await chatSrv.prompt(chatSid, "Hi");
  assert.equal(chatRes.result?.stopReason, "end_turn", JSON.stringify(chatRes.error));
  const chatSelEvents = logLines(chatSrv.state, "driver:selection");
  assert.equal(chatSelEvents.length, 1);
  assert.equal(chatSelEvents[0].account, "chatAcc");
  assert.equal(chatSelEvents[0].pickerText, "Neon");

  // Pre-read errors in provider emit zero driver:selection events.
  for (const code of ["ARGON_MODEL_UNAVAILABLE", "WEB_GEMINI_DELIVERY_FAILED", "WEB_GEMINI_PROMPT_TOO_LARGE"]) {
    const failWs = workspace(t, ["a"]);
    const failApp = provider(
      failWs,
      `() => {
        const err = new Error(${JSON.stringify("failed before read: " + code)});
        err.code = ${JSON.stringify(code)};
        if (${JSON.stringify(code)} === "ARGON_MODEL_UNAVAILABLE") { err.isLocked = true; err.lockedModel = "neon"; }
        throw err;
      }`
    );
    const failRes = await failApp.prompt(await failApp.session(), VERDICT_TASK);
    assert.ok(failRes.error, code);
    assert.equal(logLines(failWs.state, "driver:selection").length, 0, `no driver:selection on ${code}`);
  }
});

test("an unselected model is only recorded by default", async (t) => {
  const prevEnv = process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN;
  delete process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN;
    else process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN = prevEnv;
  });

  const dir = tempDir(t);
  const turnDir = join(dir, "turn-0001");
  const page = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    pickerAria: "Выбор режима, сейчас используется Hydrogen",
    tierLabel: "Ultra",
    menuMode: "sticky", // clicking Neon does not change button text and opens no upsell dialog
    answerText: ANSWER,
  });

  const res = await withDriverPage(page, () =>
    sendPrompt({
      prompt: "Proceed when check is off",
      model: "neon",
      thinking: "high",
      convId: "c_sel_fixture",
      isNewChat: false,
      strict: true,
      strictModel: true,
      requireFullDelivery: true,
      stateDir: dir,
      screenshotDir: turnDir,
      accountId: "a",
      maskText: (s) => s,
    })
  );
  assert.equal(String(res.text), ANSWER);
  assert.equal(res.selection.modelStep, "clicked");
  assert.equal(res.selection.shown, false);
  const stats = await page.evaluate(() => window.__stats);
  assert.equal(stats.menuItemClicks, 1, "no retry when WEB_GEMINI_REQUIRE_MODEL_SHOWN is unset");
  assert.equal(stats.sendClicks, 1, "send proceeds normally");
  assert.equal(existsSync(join(turnDir, "evidence", "a1-selection.json")), false, "no selection evidence file");

  // Provider level: driver:selection records shown: false, turn passes, no selection evidence.
  const ws = workspace(t, ["a"]);
  const app = provider(
    ws,
    `(options) => ({
      text: ${JSON.stringify(ANSWER)},
      selection: {
        model: options.model, thinking: options.thinking,
        modelStep: "clicked", thinkingStep: "clicked",
        pickerText: "Hydrogen", pickerAria: "Выбор режима, сейчас используется Hydrogen",
        shown: false, tierLabel: "Ultra", previews: 0,
      },
    })`
  );
  const resp = await app.prompt(await app.session(), VERDICT_TASK);
  assert.equal(resp.result?.stopReason, "end_turn", JSON.stringify(resp.error));
  const selEvents = logLines(ws.state, "driver:selection");
  assert.equal(selEvents.length, 1);
  assert.equal(selEvents[0].shown, false);
  const { turn, dir: tDir } = turnRecord(ws);
  assert.equal(turn.outcome, "passed");
  assert.equal(turn.selection.shown, false);
  assert.equal(existsSync(join(tDir, "evidence")), false);
});

test("the opt-in check stops the send without parking the account", async (t) => {
  const prevEnv = process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN;
  process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN = "1";
  t.after(() => {
    if (prevEnv === undefined) delete process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN;
    else process.env.WEB_GEMINI_REQUIRE_MODEL_SHOWN = prevEnv;
  });

  const dir = tempDir(t);
  const sampleAttachment = join(dir, "sample.md");
  writeFileSync(sampleAttachment, "attachment payload\n");

  // 1. Driver: strict task turn with sticky picker retries once, writes a1-selection.{json,png}
  // with previews: null, never uploads or sends, err.message === "model not selected".
  const turnDir1 = join(dir, "turn-0001");
  const pageStickyNeon = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    pickerAria: "Mode picker, currently Hydrogen",
    tierLabel: "Ultra",
    previews: 2,
    menuMode: "sticky",
  });
  let attachCalled = false;
  await assert.rejects(
    (async () => {
      const prevPark = process.env.GEMINI_PARK_IDLE;
      process.env.GEMINI_PARK_IDLE = "0";
      _setDriverHooks({
        ensureChrome: async () => {},
        connectOverCDP: async () => ({ close: async () => {} }),
        getGeminiPage: async () => pageStickyNeon,
        attachFile: async () => {
          attachCalled = true;
        },
      });
      try {
        await sendPrompt({
          prompt: "Must stop before upload and send",
          model: "neon",
          thinking: "high",
          convId: "c_sel_fixture",
          isNewChat: false,
          strict: true,
          strictModel: true,
          requireFullDelivery: true,
          files: [sampleAttachment],
          attempt: 1,
          accountId: "a",
          stateDir: dir,
          screenshotDir: turnDir1,
          maskText: (s) => s,
        });
      } finally {
        _setDriverHooks(null);
        if (prevPark === undefined) delete process.env.GEMINI_PARK_IDLE;
        else process.env.GEMINI_PARK_IDLE = prevPark;
      }
    })(),
    (err) => {
      assert.equal(err.code, "WEB_GEMINI_MODEL_NOT_SELECTED");
      assert.equal(err.message, "model not selected");
      assert.ok(err.selection);
      assert.equal(err.selection.previews, null);
      assert.equal(err.selection.shown, false);
      assert.equal(err.selection.pickerText, "Hydrogen");
      assert.ok(err.stallEvidence);
      return true;
    }
  );
  assert.equal(attachCalled, false, "attachment upload must not be called");
  const stickyStats = await pageStickyNeon.evaluate(() => window.__stats);
  assert.equal(stickyStats.menuItemClicks, 2, "initial click + exactly one retry");
  assert.equal(stickyStats.uploadClicks, 0);
  assert.equal(stickyStats.sendClicks, 0, "send must not be clicked");

  const selJsonPath = join(turnDir1, "evidence", "a1-selection.json");
  const selPngPath = join(turnDir1, "evidence", "a1-selection.png");
  assert.ok(existsSync(selJsonPath), "a1-selection.json must exist");
  assert.ok(existsSync(selPngPath), "a1-selection.png must exist");
  assert.equal(statSync(join(turnDir1, "evidence")).mode & 0o777, 0o700);
  assert.equal(statSync(selJsonPath).mode & 0o777, 0o600);
  assert.equal(statSync(selPngPath).mode & 0o777, 0o600);
  const selRec = JSON.parse(readFileSync(selJsonPath, "utf8"));
  assert.equal(selRec.branch, "selection");
  assert.equal(selRec.code, "WEB_GEMINI_MODEL_NOT_SELECTED");
  assert.equal(selRec.selection.previews, null);
  assert.equal(selRec.stallMs, null);
  assert.equal(selRec.sinceProgressMs, null);
  assert.equal(selRec.highWindowMs, null);
  assert.equal(selRec.lastThoughtAt, null);
  assert.equal(selRec.page.lastDomChangeAt, null);
  assert.equal(selRec.page.domIdleMs, null);
  assert.ok(selRec.snapshot.endsWith("turn-0001/evidence/a1-selection.png"));

  // 2. Retry that succeeds (button shows model after retry) does NOT cancel the send.
  const turnDirRetryOk = join(dir, "turn-0002");
  const pageRetryOk = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    pickerAria: "Mode picker, currently Hydrogen",
    menuMode: "update-on-second",
    updatedPickerText: "Deeper analysis",
    updatedPickerAria: "Mode picker, currently Deeper analysis",
    answerText: ANSWER,
  });
  const resRetryOk = await withDriverPage(pageRetryOk, () =>
    sendPrompt({
      prompt: "Retry succeeds",
      model: "neon",
      thinking: "high",
      convId: "c_sel_fixture",
      isNewChat: false,
      strict: true,
      strictModel: true,
      requireFullDelivery: true,
      attempt: 1,
      stateDir: dir,
      screenshotDir: turnDirRetryOk,
      maskText: (s) => s,
    })
  );
  assert.equal(String(resRetryOk.text), ANSWER);
  assert.equal(resRetryOk.selection.shown, true);
  assert.equal((await pageRetryOk.evaluate(() => window.__stats)).menuItemClicks, 2);
  assert.equal(existsSync(join(turnDirRetryOk, "evidence", "a1-selection.json")), false);

  // 3. Lock icon, upsell dialog, and missing menu item still throw ModelUnavailable without selection evidence.
  for (const [mode, prop] of [
    ["locked", "isLocked"],
    ["upsell", "isLocked"],
    ["missing", "modelMissing"],
  ]) {
    const subTurnDir = join(dir, `turn-${mode}`);
    const p = await createOfflinePage(t, { pickerText: "Hydrogen", menuMode: mode });
    await assert.rejects(
      withDriverPage(p, () =>
        sendPrompt({
          prompt: `Case ${mode}`,
          model: "neon",
          convId: "c_sel_fixture",
          isNewChat: false,
          strict: true,
          strictModel: true,
          requireFullDelivery: true,
          stateDir: dir,
          screenshotDir: subTurnDir,
          maskText: (s) => s,
        })
      ),
      (err) => {
        assert.ok(err instanceof ModelUnavailable, `${mode}: must throw ModelUnavailable`);
        assert.equal(Boolean(err[prop]), true, `${mode}: expected ${prop}`);
        return true;
      }
    );
    assert.equal(existsSync(join(subTurnDir, "evidence", "a1-selection.json")), false, `${mode}: no selection record`);
  }

  // 4. Failure of the retry itself (menu failed to open on retry) throws selector error without selection record.
  const turnDirRetryFail = join(dir, "turn-retry-fail");
  const pageRetryFail = await createOfflinePage(t, {
    pickerText: "Hydrogen",
    menuMode: "fail-second-open",
  });
  // Override waitForSelector timeout on menu items during 2nd open so test finishes quickly (< 500ms).
  const origWaitForSelector = pageRetryFail.waitForSelector.bind(pageRetryFail);
  pageRetryFail.waitForSelector = (sel, opts) => {
    if (typeof sel === "string" && sel.includes("gem-menu-item")) {
      return origWaitForSelector(sel, { ...opts, timeout: 250 });
    }
    return origWaitForSelector(sel, opts);
  };
  await assert.rejects(
    withDriverPage(pageRetryFail, () =>
      sendPrompt({
        prompt: "Retry menu fails to open",
        model: "neon",
        convId: "c_sel_fixture",
        isNewChat: false,
        strict: true,
        strictModel: true,
        requireFullDelivery: true,
        stateDir: dir,
        screenshotDir: turnDirRetryFail,
        maskText: (s) => s,
      })
    ),
    (err) => {
      assert.notEqual(err.code, "WEB_GEMINI_MODEL_NOT_SELECTED");
      assert.ok(!(err instanceof ModelUnavailable));
      assert.equal(err.selection, undefined);
      return true;
    }
  );
  assert.equal(existsSync(join(turnDirRetryFail, "evidence", "a1-selection.json")), false);

  // 5. Non-strict mode AND regular chat (strict=true, requireFullDelivery=false): check is NOT active even when env=1.
  for (const [caseName, opts] of [
    ["non-strict", { strict: false, strictModel: false, requireFullDelivery: true }],
    ["regular-chat", { strict: true, strictModel: true, requireFullDelivery: false }],
  ]) {
    const subDir = join(dir, `turn-${caseName}`);
    const p = await createOfflinePage(t, {
      pickerText: "Hydrogen",
      menuMode: "sticky",
      answerText: ANSWER,
    });
    const r = await withDriverPage(p, () =>
      sendPrompt({
        prompt: `Allowed in ${caseName}`,
        model: "neon",
        convId: "c_sel_fixture",
        isNewChat: false,
        stateDir: dir,
        screenshotDir: subDir,
        maskText: (s) => s,
        ...opts,
      })
    );
    assert.equal(String(r.text), ANSWER, caseName);
    assert.equal(r.selection.shown, false, caseName);
    assert.equal((await p.evaluate(() => window.__stats)).menuItemClicks, 1, `${caseName}: no retry`);
    assert.equal(existsSync(join(subDir, "evidence", "a1-selection.json")), false, `${caseName}: no selection record`);
  }

  // 6. Provider end-to-end: recognized by code (including pickerText "Deeper analysis", "timeout", "модель недоступна"),
  // no rotation across ["a", "b"], no lockedModels/cooldownUntilMs/parkedReason, no probeAuthHint HTTP call,
  // err.message === "model not selected", stage === "delivery", exact outcome line format.
  let cdpProbeHits = 0;
  const fakeCdp = http.createServer((req, res) => {
    cdpProbeHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ url: "https://accounts.google.com/ServiceLogin", title: "Sign in" }]));
  });
  await new Promise((resolve) => fakeCdp.listen(0, "127.0.0.1", resolve));
  t.after(() => fakeCdp.close());
  const cdpPort = fakeCdp.address().port;

  for (const buttonLabel of ["Deeper analysis", "timeout", "модель недоступна"]) {
    const ws = workspace(t, ["a", "b"]);
    // Launch provider without calling onSubmitted before pre-send failure (matching real gemini-driver):
    const customEntry = join(ws.dir, "pre-send-entry.mjs");
    const customLog = join(ws.dir, "pre-send-calls.jsonl");
    const isolatedUrl = new URL("./fixtures/isolated-server.mjs", import.meta.url).href;
    writeFileSync(
      customEntry,
      `
      import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
      import { join, relative } from "node:path";
      import { server } from ${JSON.stringify(isolatedUrl)};
      server.startServer({ webDriver: { async sendPrompt(options) {
        appendFileSync(${JSON.stringify(customLog)}, JSON.stringify({ accountId: options.accountId }) + "\\n");
        const evDir = join(options.screenshotDir, "evidence");
        mkdirSync(evDir, { recursive: true, mode: 0o700 });
        const shotAbs = join(evDir, "a1-selection.png");
        const jsonAbs = join(evDir, "a1-selection.json");
        writeFileSync(shotAbs, Buffer.from("PNG"), { mode: 0o600 });
        const selection = {
          model: options.model,
          thinking: options.thinking,
          modelStep: "clicked",
          thinkingStep: "skipped",
          pickerText: ${JSON.stringify(buttonLabel)},
          pickerAria: null,
          shown: false,
          tierLabel: "Ultra",
          previews: null,
        };
        const record = {
          schema: "web-gemini-stall-evidence/1",
          code: "WEB_GEMINI_MODEL_NOT_SELECTED",
          branch: "selection",
          at: new Date().toISOString(),
          attempt: 1,
          account: options.accountId,
          thinking: options.thinking,
          stallMs: null,
          elapsedMs: 120,
          sinceProgressMs: null,
          highWindowMs: null,
          lastThoughtAt: null,
          selection,
          page: {
            targetFound: false,
            hasStopButton: false,
            isGenerating: false,
            isBusyOrThinking: false,
            hasFinishedContent: false,
            hasActiveThinkingOrTool: false,
            statusText: null,
            targetTextLength: 0,
            lastDomChangeAt: null,
            domIdleMs: null,
            visibleTextTail: "",
            dialogs: [],
            notices: [],
          },
          snapshot: relative(options.stateDir, shotAbs),
          errors: [],
        };
        writeFileSync(jsonAbs, JSON.stringify(record, null, 2), { mode: 0o600 });
        const err = new Error("model not selected");
        err.code = "WEB_GEMINI_MODEL_NOT_SELECTED";
        err.selection = selection;
        err.stallEvidence = { path: relative(options.stateDir, jsonAbs), record };
        throw err;
      } } });
      `
    );
    writeFileSync(
      ws.pool,
      JSON.stringify({
        accounts: [
          { id: "a", cdpPort },
          { id: "b", cdpPort },
        ],
      })
    );
    const { spawn } = await import("node:child_process");
    const { createInterface } = await import("node:readline");
    const { thread: fixtureThread } = await import("./fixtures/task-provider.mjs");
    const { BB_THREAD_ID: _inh, ...inhEnv } = process.env;
    const child = spawn(process.execPath, [customEntry, "--session-access=read-only", "--bb-thread-id=" + fixtureThread], {
      env: {
        ...inhEnv,
        BB_CLI: ws.bb,
        WEB_GEMINI_STATE_DIR: ws.state,
        WEB_GEMINI_POOL_FILE: ws.pool,
        WEB_GEMINI_FAKE: "0",
        ARGON_FAKE: "0",
        WEB_GEMINI_BACKENDS: "[]",
        WEB_GEMINI_REQUIRE_MODEL_SHOWN: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    ws.processes.push(child);
    const msgs = [];
    createInterface({ input: child.stdout }).on("line", (l) => msgs.push(JSON.parse(l)));
    let rpcId = 0;
    const rpc = async (method, params) => {
      const id = ++rpcId;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const hit = msgs.find((m) => m.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("rpc timeout");
    };
    const sid = (await rpc("session/new", { cwd: ws.cwd })).result.sessionId;
    const resp = await rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: VERDICT_TASK }] });
    const calls = readFileSync(customLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(resp.error, buttonLabel);
    assert.equal(resp.error.data.outcome, "failed", buttonLabel);
    assert.equal(resp.error.data.stage, "delivery", buttonLabel);
    assert.equal(calls.length, 1, `${buttonLabel}: must not rotate to second account`);
    assert.equal(calls[0].accountId, "a");
    assert.equal(cdpProbeHits, 0, `${buttonLabel}: probeAuthHint must never be called`);

    const expectedReason = `model not selected: wanted=neon shown="${buttonLabel}" shot=yes evidence=turn-0001/evidence/a1-selection.json`;
    assert.equal(resp.error.data.reason, expectedReason, buttonLabel);
    assert.equal(resp.error.message, `[web-gemini:failed] ${expectedReason}`, buttonLabel);
    assert.doesNotMatch(resp.error.message, /mandatory task context could not be delivered/);

    const accounts = readLedger(ws.state).accounts || {};
    for (const id of Object.keys(accounts)) {
      const entry = accounts[id]?.sites?.gemini ?? accounts[id] ?? {};
      assert.ok(!entry.parkedReason, `${buttonLabel}: account ${id} must not be parked`);
      assert.ok(!(entry.cooldownUntilMs > Date.now()), `${buttonLabel}: account ${id} must not be cooled`);
      assert.ok(!entry.lockedModels?.length, `${buttonLabel}: account ${id} lockedModels must not change`);
    }

    const { turn } = turnRecord(ws);
    assert.equal(turn.outcome, "failed");
    assert.equal(turn.reason, expectedReason);
    assert.equal(turn.selection?.pickerText, buttonLabel);
    assert.equal(logLines(ws.state, "driver:selection").length, 1, `${buttonLabel}: driver:selection written at failure point`);
    assert.equal(logLines(ws.state, "driver:stall").length, 1, `${buttonLabel}: driver:stall written for selection record`);
  }
});

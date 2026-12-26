import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const {
  sendPrompt,
  checkTurnStatus,
  findTurnTarget,
  buildTargetOutline,
  resolveStallThresholds,
  _setDriverHooks,
} = driver;

const isolated = fileURLToPath(new URL("./fixtures/isolated-server.mjs", import.meta.url));

const NODE_FOLLOWING = 4;
const NODE_PRECEDING = 2;

function matchSingle(node, sel) {
  sel = sel.replace(/\s+i(?=\])/g, "").trim();
  if (sel === "*") return true;
  if (sel.includes(":not(")) {
    const idx = sel.indexOf(":not(");
    const base = sel.slice(0, idx).trim();
    if (base && !matchSingle(node, base)) return false;
    return true;
  }
  if (sel.includes(" ")) {
    const subParts = sel.split(/\s+/);
    if (subParts.length >= 2) {
      const parentSel = subParts.slice(0, -1).join(" ");
      const childSel = subParts[subParts.length - 1];
      if (!matchSingle(node, childSel)) return false;
      let p = node.parent;
      while (p) {
        if (matchSingle(p, parentSel)) return true;
        p = p.parent;
      }
      return false;
    }
  }
  if (/^[a-z0-9_-]+$/i.test(sel)) {
    return node.tagName.toLowerCase() === sel.toLowerCase();
  }
  if (sel.startsWith(".")) {
    const cls = sel.slice(1).toLowerCase();
    const nodeClass = (node.getAttribute("class") || "").toLowerCase();
    return nodeClass.split(/\s+/).includes(cls);
  }
  const tagMatch = sel.match(/^([a-z0-9_-]+)?\[([^\]]+)\]/i);
  if (tagMatch) {
    const wantTag = tagMatch[1];
    if (wantTag && node.tagName.toLowerCase() !== wantTag.toLowerCase()) return false;
    const attrExpr = tagMatch[2];
    if (attrExpr.includes("*=")) {
      const [a, val] = attrExpr.split("*=");
      const cleanVal = val.replace(/["'\s]/g, "").replace(/\s*i$/, "").toLowerCase();
      const actual = node.getAttribute(a.trim());
      if (actual == null) return false;
      return actual.toLowerCase().includes(cleanVal);
    }
    if (attrExpr.includes("=")) {
      const [a, val] = attrExpr.split("=");
      const cleanVal = val.replace(/["']/g, "");
      return node.getAttribute(a.trim()) === cleanVal;
    }
    return node.getAttribute(attrExpr.trim()) !== null;
  }
  return false;
}

function nodeMatchesSelector(node, selector) {
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (matchSingle(node, part)) return true;
  }
  return false;
}

function createEl({
  id = "el",
  tagName = "div",
  innerText = "",
  attributes = {},
  children = [],
  preceding = [],
  following = [],
} = {}) {
  const el = {
    id,
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    innerText,
    disabled: Boolean(attributes.disabled),
    parent: null,
    get parentElement() {
      return this.parent;
    },
    get nextElementSibling() {
      if (!this.parent || !Array.isArray(this.parent.children)) return null;
      const i = this.parent.children.indexOf(this);
      return i >= 0 && i + 1 < this.parent.children.length ? this.parent.children[i + 1] : null;
    },
    getAttribute(attr) {
      return Object.prototype.hasOwnProperty.call(attributes, attr) ? attributes[attr] : null;
    },
    hasAttribute(attr) {
      return Object.prototype.hasOwnProperty.call(attributes, attr);
    },
    setAttribute(attr, val) {
      attributes[attr] = String(val);
    },
    removeAttribute(attr) {
      delete attributes[attr];
    },
    compareDocumentPosition(other) {
      if (following.includes(other.id)) return NODE_FOLLOWING;
      if (preceding.includes(other.id)) return NODE_PRECEDING;
      return 0;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const results = [];
      const check = (node) => {
        if (nodeMatchesSelector(node, sel)) results.push(node);
        for (const ch of node.children || []) {
          ch.parent = node;
          check(ch);
        }
      };
      for (const ch of this.children || []) {
        ch.parent = this;
        check(ch);
      }
      return results;
    },
    closest(sel) {
      for (let p = this; p; p = p.parent) {
        if (nodeMatchesSelector(p, sel)) return p;
      }
      return null;
    },
    children,
  };
  for (const ch of children) ch.parent = el;
  return el;
}

function docOf(children) {
  const root = createEl({ id: "doc-root", tagName: "body", children });
  return {
    body: root,
    querySelectorAll(sel) {
      const res = root.querySelectorAll(sel);
      if (nodeMatchesSelector(root, sel)) res.unshift(root);
      return res;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
}

const PROMPT = "Review the generating stall threshold specification";
const stopBtnEl = () =>
  createEl({
    id: "stop-0",
    tagName: "button",
    attributes: { "aria-label": "Stop generating", "data-test-id": "stop-button" },
  });
const uqEl = (following = ["r0", "p0"]) =>
  createEl({ id: "q0", tagName: "user-query", innerText: PROMPT, following });

const modelDoc = ({
  text = "",
  stop = true,
  done = false,
  spinner = false,
  extraChildren = [],
  siblings = [],
} = {}) =>
  docOf([
    uqEl(["r0", "p0"]),
    ...siblings,
    createEl({
      id: "r0",
      tagName: "model-response",
      preceding: ["q0"],
      innerText: text,
      children: [
        createEl({ id: "mc0", tagName: "message-content", innerText: text }),
        ...(spinner
          ? [
              createEl({
                id: "sp0",
                tagName: "mat-spinner",
                children: [createEl({ id: "sp0-inner", tagName: "span" })],
              }),
            ]
          : []),
        ...extraChildren,
        ...(done ? [createEl({ id: "fb0", tagName: "response-feedback" })] : []),
      ],
    }),
    ...(stop ? [stopBtnEl()] : []),
  ]);

const lostDoc = ({ stop = false, siblings = [] } = {}) =>
  docOf([
    uqEl(["r0", "p0"]),
    ...siblings,
    ...(stop ? [stopBtnEl()] : []),
  ]);

const thinkingBlinkDoc = ({ animated = true, stop = false, text = "Searching the web…" } = {}) =>
  docOf([
    uqEl(["r0", "p0"]),
    createEl({
      id: "r0",
      tagName: "model-response",
      preceding: ["q0"],
      innerText: text,
      children: [
        createEl({ id: "mc0", tagName: "message-content", innerText: "" }),
        createEl({
          id: "ov0",
          tagName: "thinking-overlay",
          children: [
            createEl({
              id: "th0",
              tagName: "div",
              innerText: text,
              attributes: { class: animated ? "animated-thinking-content" : "thinking-container" },
            }),
          ],
        }),
      ],
    }),
    ...(stop ? [stopBtnEl()] : []),
  ]);

function makeHarness(t, { advanceMs = 200, startDelayPolls = 0 } = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), "plug597-test-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const realDateNow = Date.now;
  const state = {
    doc: modelDoc({ text: "", stop: true }),
    stopVisible: true,
    stopClicked: false,
    now: 1_000_000,
    poll: 0,
    startChecks: 0,
    streamStartedAt: null,
    firstStatusAt: null,
    pollTimes: [],
    onPoll: null,
    failPoll: null,
  };
  Date.now = () => state.now;
  t.after(() => {
    Date.now = realDateNow;
    _setDriverHooks(null);
  });

  const page = {
    url: () => "https://gemini.google.com/app/c/abc123def456",
    goto: async () => {},
    waitForSelector: async () => ({
      click: async () => {},
      innerText: async () => "",
      getAttribute: async () => null,
    }),
    waitForTimeout: async (ms = advanceMs) => {
      // Initial start-wait uses 1000ms slices; polling uses 200ms slices; safeEval retry uses 300ms.
      if (ms === 300) return;
      state.now += ms === 200 ? advanceMs : ms;
    },
    keyboard: { press: async () => {}, insertText: async () => {} },
    screenshot: async () => Buffer.from("FAKE_PNG"),
    $: async (sel) => {
      if (sel && /stop/i.test(sel) && state.stopVisible) {
        return {
          click: async () => {
            state.stopClicked = true;
          },
          isDisabled: async () => false,
          getAttribute: async () => null,
        };
      }
      return null;
    },
    $$: async () => [],
    evaluate: async (fn, arg) => {
      const src = typeof fn === "function" ? fn.toString() : "";
      if (src.includes("maxLength")) return null;
      if (src.includes("Before you continue")) return "none";
      if (arg && arg.sel) return true;
      // Evidence collection evaluate (has outlineSrc)
      if (arg && arg.outlineSrc) {
        const status = checkTurnStatus(state.doc, arg.idx, arg.promptPrefix, {
          detectOnly: Boolean(arg.detectOnly),
          statusSelector: arg.statusSelector,
        });
        const targetOutline = arg.collectOutline
          ? buildTargetOutline(state.doc, arg.idx, arg.promptPrefix)
          : null;
        return {
          targetFound: Boolean(status?.targetFound),
          hasStopButton: Boolean(status?.hasStopButton || state.stopVisible),
          isBusyOrThinking: Boolean(status?.isBusyOrThinking),
          hasFinishedContent: Boolean(status?.hasFinishedContent),
          hasActiveThinkingOrTool: Boolean(status?.hasActiveThinkingOrTool),
          statusText: status?.statusText ?? null,
          targetTextLength: status?.targetTextLength ?? 0,
          targetOutline,
          targetOutlineError: null,
          bodyText: "",
          nonAnswerTail: null,
          rawDialogs: [],
          rawNotices: [],
        };
      }
      // Main turn status poll (has checkSrc)
      if (arg && arg.checkSrc) {
        if (state.firstStatusAt === null) {
          state.firstStatusAt = state.now;
          state.streamStartedAt = state.now - advanceMs;
        }
        if (state.failPoll && state.failPoll(state.poll, state)) {
          throw new Error("Execution context was destroyed");
        }
        const p = state.poll++;
        state.pollTimes.push(state.now);
        if (state.onPoll) {
          state.onPoll(p, state);
        }
        return checkTurnStatus(state.doc, arg.idx, arg.promptPrefix, {
          detectOnly: Boolean(arg.detectOnly),
          statusSelector: arg.statusSelector,
        });
      }
      // Post-completion probes
      if (arg && arg.stopBtnSelector && arg.actionSelector) {
        const st = checkTurnStatus(state.doc, arg.idx, arg.promptPrefix, {
          detectOnly: Boolean(arg.detectOnly),
          statusSelector: arg.statusSelector,
        });
        const target = findTurnTarget(state.doc, arg.idx, arg.promptPrefix);
        const mc = target?.querySelector("message-content");
        return {
          alive: Boolean(target),
          hasStop: Boolean(st.hasStopButton || state.stopVisible),
          isBusy: Boolean(st.isBusyOrThinking),
          hasFinishedContent: Boolean(st.hasFinishedContent),
          hasActionButtons: Boolean(st.hasActionButtons),
          hasFile: false,
          fileCands: [],
          candsSig: "",
          mcText: mc ? mc.innerText : null,
        };
      }
      if (arg && arg.stopBtnSelector) {
        const st = checkTurnStatus(state.doc, arg.idx, arg.promptPrefix);
        const target = findTurnTarget(state.doc, arg.idx, arg.promptPrefix);
        return {
          alive: Boolean(target),
          hasStop: Boolean(st.hasStopButton || state.stopVisible),
          isBusy: Boolean(st.isBusyOrThinking),
        };
      }
      if (arg && arg.fnSrc) {
        if (src.includes("querySelector('message-content')")) {
          const target = findTurnTarget(state.doc, arg.idx, arg.promptPrefix);
          const mc = target?.querySelector("message-content");
          return mc ? mc.innerText : null;
        }
        if (src.includes("model-thoughts")) return true;
        // Start-of-generation probe
        state.startChecks++;
        if (state.startChecks <= startDelayPolls) return false;
        const target = findTurnTarget(state.doc, arg.idx, arg.promptPrefix);
        return target !== null || state.stopVisible;
      }
      return null;
    },
  };

  const drive = (opts = {}) => {
    _setDriverHooks({
      ensureChrome: async () => {},
      connectOverCDP: async () => ({ close: async () => {} }),
      getGeminiPage: async () => page,
    });
    return sendPrompt({
      prompt: PROMPT,
      isNewChat: false,
      thinking: "medium",
      model: "carbon",
      convId: "abc123def456",
      stateDir: tmpDir,
      screenshotDir: join(tmpDir, "turn-0001"),
      maskText: (x) => x,
      ...opts,
    });
  };

  return { state, drive, tmpDir };
}

test("37(a): Stop visible, silent past STALL_MS (< GENERATING_STALL_MS), then text arrives -> succeeds with firstTextMs & maxQuietMs > STALL_MS", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  h.state.onPoll = (p, s) => {
    // Poll 0 at +200ms, poll 1 at +400ms, poll 2 at +600ms (> stallMs=400, < generatingStallMs=1200)
    if (p === 3) {
      // +800ms: text arrives
      s.doc = modelDoc({ text: "Final answer text", stop: true });
    } else if (p >= 4) {
      s.doc = modelDoc({ text: "Final answer text", stop: false, done: true });
      s.stopVisible = false;
    }
  };
  const res = await h.drive({ stallMs: 400, generatingStallMs: 1200 });
  assert.equal(String(res), "Final answer text");
  assert.ok(res.firstTextMs > 400, `firstTextMs (${res.firstTextMs}) must exceed STALL_MS (400)`);
  assert.ok(res.maxQuietMs > 400, `maxQuietMs (${res.maxQuietMs}) must exceed STALL_MS (400)`);
});

test("37(b): Stop visible, no text -> WEB_GEMINI_STALLED on first poll >= GENERATING_STALL_MS, trigger=silent, firstTextMs=null", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  const elapsed = h.state.now - h.state.streamStartedAt;
  assert.equal(elapsed, 1200, `must stall on first poll >= 1200ms, got ${elapsed}ms`);
  const rec = caught.stallEvidence?.record;
  assert.ok(rec, "stallEvidence record must exist");
  assert.equal(rec.branch, "target-found");
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.firstTextMs, null);
  assert.equal(rec.stallMs, 1200);
  assert.equal(rec.signFlips, 0);
  assert.match(caught.message, /no progress for 1s/);
});

test("37(v): Text starts and freezes with Stop visible -> stalls at GENERATING_STALL_MS from last progress, firstTextMs is a number", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let textArrivedAt = null;
  h.state.onPoll = (p, s) => {
    if (p === 2) {
      // +600ms: text starts and then freezes
      textArrivedAt = s.now;
      s.doc = modelDoc({ text: "Partial response...", stop: true });
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.equal(h.state.now - textArrivedAt, 1200, "must stall at GENERATING_STALL_MS from last text progress");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.stallMs, 1200);
  assert.equal(typeof rec.firstTextMs, "number");
  assert.equal(rec.firstTextMs, 600);
});

test("37(g): Stop disappears with no answer -> stalls after STALL_MS from disappearance, trigger=no-signs", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let stopGoneAt = null;
  h.state.onPoll = (p, s) => {
    if (p === 3) {
      // +800ms (> stallMs=400, < generatingStallMs=1200): Stop disappears
      stopGoneAt = s.now;
      s.doc = modelDoc({ text: "", stop: false });
      s.stopVisible = false;
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.equal(h.state.now - stopGoneAt, 400, "must stall at full STALL_MS after Stop disappears");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.branch, "target-found");
  assert.equal(rec.trigger, "no-signs");
  assert.equal(rec.stallMs, 400);
  assert.equal(rec.signFlips, 1);
});

test("37(d): Stop visible silent > STALL_MS, then Stop and target vanish together -> full STALL_MS from that poll, target-lost, trigger=no-signs", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let lostAt = null;
  h.state.onPoll = (p, s) => {
    if (p === 3) {
      // +800ms (> stallMs=400): Stop and target vanish on same poll
      lostAt = s.now;
      s.doc = lostDoc({ stop: false });
      s.stopVisible = false;
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.equal(h.state.now - lostAt, 400, "must wait full STALL_MS after Stop+target vanish");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.branch, "target-lost");
  assert.equal(rec.trigger, "no-signs");
  assert.equal(rec.stallMs, 400);
  assert.equal(rec.signFlips, 1);
});

test("37(d2): Stop visible silent > STALL_MS, then Stop+target vanish < STALL_MS and return unchanged within cap budget -> full GENERATING_STALL_MS from return, trigger=silent", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let returnedAt = null;
  // stallMs=400, generatingStallMs=1000, generatingFlipCapMs=2000 -> cap-gen = 1000
  // silence: +600ms (>400), vanished at +600ms, returned at +800ms (total 800 <= 1000)
  h.state.onPoll = (p, s) => {
    if (p === 2) {
      // +600ms: Stop and target vanish
      s.doc = lostDoc({ stop: false });
      s.stopVisible = false;
    } else if (p === 3) {
      // +800ms: Stop and target return unchanged (absence was 200ms < stallMs=400)
      returnedAt = s.now;
      s.doc = modelDoc({ text: "", stop: true });
      s.stopVisible = true;
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.ok(h.state.now > returnedAt, "must not stall on the first poll after return");
  assert.equal(h.state.now - returnedAt, 1000, "must stall at full GENERATING_STALL_MS from return");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.branch, "target-found");
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.stallMs, 1000);
  assert.equal(rec.signFlips, 2);
});

test("37(d3): Target found with spinner only (no Stop), silent > STALL_MS, then one failed probe (status=null) -> no stall and GENERATING_STALL_MS countdown not shifted", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: false, spinner: true });
  h.state.stopVisible = false;
  let failedAttempts = 0;
  h.state.failPoll = (p, s) => {
    // Poll 3 is at +800ms (> stallMs=400, < generatingStallMs=1200).
    // Fail all 4 attempts (initial + 3 safeEval retries) so status === null reaches the loop.
    if (p === 3 && failedAttempts < 4) {
      failedAttempts++;
      if (failedAttempts === 4) s.poll++; // advance poll counter past the failed poll
      return true;
    }
    return false;
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.equal(failedAttempts, 4, "failed probe must exhaust safeEval retries and deliver status=null");
  const elapsed = h.state.now - h.state.streamStartedAt;
  assert.equal(elapsed, 1200, `failed probe must not trigger early stall or shift GENERATING_STALL_MS, got ${elapsed}ms`);
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.stallMs, 1200);
  assert.equal(rec.signFlips, 0);
});

test("37(e): Target lost, Stop visible -> GENERATING_STALL_MS threshold, target-lost, trigger=silent", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = lostDoc({ stop: true });
  h.state.stopVisible = true;
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  const elapsed = h.state.now - h.state.streamStartedAt;
  assert.equal(elapsed, 1200, `lost target with Stop must use GENERATING_STALL_MS=1200, got ${elapsed}ms`);
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.branch, "target-lost");
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.stallMs, 1200);
});

test("37(e2): Target found, Stop disappears while spinner stays, page unchanged -> stalls at GENERATING_STALL_MS from Stop disappearance, trigger=silent", async (t) => {
  const h = makeHarness(t, { advanceMs: 200 });
  h.state.doc = modelDoc({ text: "", stop: true, spinner: true });
  h.state.stopVisible = true;
  let stopGoneAt = null;
  h.state.onPoll = (p, s) => {
    if (p === 2) {
      // +600ms: Stop disappears, spinner stays
      stopGoneAt = s.now;
      s.doc = modelDoc({ text: "", stop: false, spinner: true });
      s.stopVisible = false;
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ stallMs: 400, generatingStallMs: 1200 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.equal(h.state.now - stopGoneAt, 1200, "must stall at GENERATING_STALL_MS from Stop disappearance");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.branch, "target-found");
  assert.equal(rec.trigger, "silent");
  assert.equal(rec.stallMs, 1200);
});

test("37(zh): thinking=high keeps PLUG-411 rules unchanged and emits trigger=no-stop on stall", async (t) => {
  const h = makeHarness(t, { advanceMs: 500 });
  h.state.doc = modelDoc({ text: "", stop: true });
  h.state.stopVisible = true;
  let stopGoneAt = null;
  h.state.onPoll = (p, s) => {
    // Stay silent with Stop visible for 3000ms (> generatingStallMs=1000 and > flipCap=2000): must NOT stall!
    if (p === 6) {
      stopGoneAt = s.now;
      s.doc = modelDoc({ text: "", stop: false });
      s.stopVisible = false;
    }
  };
  let caught;
  await assert.rejects(
    h.drive({ thinking: "high", stallMs: 1000, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
    (err) => {
      caught = err;
      return err.code === "WEB_GEMINI_STALLED";
    }
  );
  assert.ok(stopGoneAt !== null, "must survive past GENERATING_STALL_MS and GENERATING_FLIP_CAP_MS while Stop is visible in high");
  assert.equal(h.state.now - stopGoneAt, 1000, "high must stall at STALL_MS from Stop disappearance");
  const rec = caught.stallEvidence?.record;
  assert.equal(rec.trigger, "no-stop");
  assert.equal(rec.stallMs, 1000);
  assert.equal(rec.signFlips, null);
  assert.equal(rec.sinceContentProgressMs, null);
});

test("37(z): Threshold selection priority, invalid value skipping, FLASH_LITE suffix, floors, and flip-cap rules", () => {
  // 1. Explicit generatingStallMs wins over everything
  assert.deepEqual(
    resolveStallThresholds({
      stallMs: 500,
      generatingStallMs: 900,
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_STALL_MS_CARBON: "700000", WEB_GEMINI_GENERATING_STALL_MS: "500000" },
    }),
    { STALL_MS: 500, GENERATING_STALL_MS: 900, GENERATING_FLIP_CAP_MS: 1800 }
  );

  // 2. Single explicit stallMs sets both STALL_MS and GENERATING_STALL_MS (ignoring env)
  assert.deepEqual(
    resolveStallThresholds({
      stallMs: 600,
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_STALL_MS_CARBON: "700000", WEB_GEMINI_GENERATING_STALL_MS: "500000" },
    }),
    { STALL_MS: 600, GENERATING_STALL_MS: 600, GENERATING_FLIP_CAP_MS: 1200 }
  );

  // 3. Per-model env WEB_GEMINI_GENERATING_STALL_MS_<MODEL> including FLASH_LITE
  for (const [model, suffix] of [
    ["carbon", "CARBON"],
    ["neon", "NEON"],
    ["hydrogen", "HYDROGEN"],
    ["pro", "PRO"],
    ["flash-lite", "FLASH_LITE"],
  ]) {
    const r = resolveStallThresholds({
      model,
      thinking: "medium",
      env: { [`WEB_GEMINI_GENERATING_STALL_MS_${suffix}`]: "420000", WEB_GEMINI_GENERATING_STALL_MS: "250000" },
    });
    assert.equal(r.STALL_MS, 120_000, `${model} STALL_MS`);
    assert.equal(r.GENERATING_STALL_MS, 420_000, `${model} per-model env (${suffix})`);
    assert.equal(r.GENERATING_FLIP_CAP_MS, 840_000, `${model} default flip cap = 2x`);
  }

  // 4. General WEB_GEMINI_GENERATING_STALL_MS
  assert.deepEqual(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_STALL_MS: "240000" },
    }),
    { STALL_MS: 120_000, GENERATING_STALL_MS: 240_000, GENERATING_FLIP_CAP_MS: 480_000 }
  );

  // 5. Default 300_000 (and no ARGON_* alias for new vars)
  assert.deepEqual(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { ARGON_GENERATING_STALL_MS: "999999", ARGON_GENERATING_FLIP_CAP_MS: "999999" },
    }),
    { STALL_MS: 120_000, GENERATING_STALL_MS: 300_000, GENERATING_FLIP_CAP_MS: 600_000 }
  );

  // Invalid values (NaN, 0, negative) are skipped at every step
  for (const bad of [NaN, "abc", 0, "0", -50, "-10"]) {
    const r = resolveStallThresholds({
      stallMs: bad,
      generatingStallMs: bad,
      generatingFlipCapMs: bad,
      model: "carbon",
      thinking: "medium",
      env: {
        WEB_GEMINI_GENERATING_STALL_MS_CARBON: String(bad),
        WEB_GEMINI_GENERATING_STALL_MS: "260000",
        WEB_GEMINI_GENERATING_FLIP_CAP_MS: String(bad),
      },
    });
    assert.equal(r.STALL_MS, 120_000);
    assert.equal(r.GENERATING_STALL_MS, 260_000);
    assert.equal(r.GENERATING_FLIP_CAP_MS, 520_000);
  }

  // Floor STALL_MS for steps 3-5
  assert.deepEqual(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_STALL_MS: "400000", WEB_GEMINI_GENERATING_STALL_MS_CARBON: "200000" },
    }),
    { STALL_MS: 400_000, GENERATING_STALL_MS: 400_000, GENERATING_FLIP_CAP_MS: 800_000 }
  );
  assert.deepEqual(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_STALL_MS: "400000" },
    }),
    { STALL_MS: 400_000, GENERATING_STALL_MS: 400_000, GENERATING_FLIP_CAP_MS: 800_000 }
  );

  // GENERATING_FLIP_CAP_MS: explicit param, env, default 2x, floor GENERATING_STALL_MS + STALL_MS
  assert.equal(
    resolveStallThresholds({
      stallMs: 400,
      generatingStallMs: 1000,
      generatingFlipCapMs: 1100,
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_FLIP_CAP_MS: "5000" },
    }).GENERATING_FLIP_CAP_MS,
    1100,
    "explicit generatingFlipCapMs takes precedence unclamped"
  );
  assert.equal(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_FLIP_CAP_MS: "500000" },
    }).GENERATING_FLIP_CAP_MS,
    500_000,
    "env generatingFlipCapMs used when >= GENERATING_STALL_MS + STALL_MS"
  );
  assert.equal(
    resolveStallThresholds({
      model: "carbon",
      thinking: "medium",
      env: { WEB_GEMINI_GENERATING_FLIP_CAP_MS: "350000" },
    }).GENERATING_FLIP_CAP_MS,
    420_000,
    "env generatingFlipCapMs floored at GENERATING_STALL_MS + STALL_MS (300k + 120k)"
  );
  assert.equal(
    resolveStallThresholds({
      stallMs: 500,
      generatingStallMs: 200,
      thinking: "medium",
      env: {},
    }).GENERATING_FLIP_CAP_MS,
    700,
    "default 2*GENERATING_STALL_MS (400) floored at GENERATING_STALL_MS + STALL_MS (700)"
  );
});

test("37(i): driver:done logs generationMs, firstTextMs, maxQuietMs; start delay is in generationMs but not firstTextMs; AI Studio logs null for firstTextMs & maxQuietMs", async (t) => {
  // Part 1: driver-level check of start delay (2 polls * 1000ms = 2000ms before streamStartTime)
  {
    const h = makeHarness(t, { advanceMs: 200, startDelayPolls: 2 });
    h.state.doc = modelDoc({ text: "", stop: true });
    h.state.stopVisible = true;
    h.state.onPoll = (p, s) => {
      if (p === 2) {
        // +600ms from streamStartTime
        s.doc = modelDoc({ text: "Delayed start answer", stop: true });
      } else if (p >= 3) {
        s.doc = modelDoc({ text: "Delayed start answer", stop: false, done: true });
        s.stopVisible = false;
      }
    };
    const res = await h.drive({ stallMs: 400, generatingStallMs: 1200 });
    assert.ok(res.generationMs >= 2600, `generationMs (${res.generationMs}) must include 2000ms start delay`);
    assert.equal(res.firstTextMs, 600, `firstTextMs (${res.firstTextMs}) must exclude start delay`);
    assert.equal(res.maxQuietMs, 600, `maxQuietMs (${res.maxQuietMs}) must reflect quiet time while generating`);
  }

  // Part 2: acp-server.mjs driver:done log fields for Gemini Web AND AI Studio
  const runServerOnce = async (site, driverResult) => {
    const dir = mkdtempSync(join(tmpdir(), `plug597-done-${site}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const state = join(dir, "state");
    const cwd = join(dir, "repo");
    mkdirSync(state);
    mkdirSync(cwd);
    const entry = join(dir, "start.mjs");
    writeFileSync(
      join(state, "pool.json"),
      JSON.stringify({ accounts: [{ id: "acc1", cdpPort: 19520, profileDir: cwd }] })
    );
    writeFileSync(
      entry,
      `
import { server } from ${JSON.stringify(isolated)};
server.startServer({ webDriver: { async sendPrompt(options) {
  options.onSubmitted?.();
  const res = new String("hello");
  res.text = "hello";
  res.convId = "conv-1";
  Object.assign(res, ${JSON.stringify(driverResult)});
  return res;
} } });
`
    );
    const inherited = { ...process.env };
    delete inherited.BB_THREAD_ID;
    const proc = spawn(process.execPath, [entry], {
      env: {
        ...inherited,
        WEB_GEMINI_STATE_DIR: state,
        WEB_GEMINI_SITE: site,
        WEB_GEMINI_FAKE: "0",
        ARGON_FAKE: "0",
        WEB_GEMINI_POOL_FILE: join(state, "pool.json"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = createInterface({ input: proc.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) pending.get(msg.id)(msg);
    });
    const exited = once(proc, "exit");
    t.after(async () => {
      proc.stdin.end();
      if (proc.exitCode === null && proc.signalCode === null) {
        await Promise.race([exited, delay(2000, null, { ref: false })]);
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
          await exited;
        }
      }
    });
    let id = 0;
    const send = (method, params) =>
      new Promise((resolve, reject) => {
        const cur = ++id;
        const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 20_000);
        timer.unref();
        pending.set(cur, (m) => {
          clearTimeout(timer);
          pending.delete(cur);
          resolve(m);
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: cur, method, params }) + "\n");
      });
    const ns = await send("session/new", { cwd });
    const sessionId = ns.result.sessionId;
    if (driverResult._thinking) {
      await send("session/set_config_option", { sessionId, configId: "thinking", value: driverResult._thinking });
    }
    await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    const logText = readFileSync(join(state, "acp-server.log"), "utf8");
    const doneLine = logText
      .split("\n")
      .find((l) => l.includes(" driver:done "));
    assert.ok(doneLine, `driver:done must be logged for ${site}`);
    return JSON.parse(doneLine.slice(doneLine.indexOf("{")));
  };

  const geminiDone = await runServerOnce("gemini", {
    generationMs: 4200,
    firstTextMs: 1100,
    maxQuietMs: 900,
    maxStopGapMs: 3400,
    _thinking: "high",
  });
  assert.equal(geminiDone.generationMs, 4200);
  assert.equal(geminiDone.firstTextMs, 1100);
  assert.equal(geminiDone.maxQuietMs, 900);
  assert.equal(geminiDone.maxStopGapMs, 3400);

  const geminiNoGap = await runServerOnce("gemini", {
    generationMs: 2100,
    firstTextMs: 500,
    maxQuietMs: 200,
    maxStopGapMs: null,
    _thinking: "high",
  });
  assert.equal(geminiNoGap.maxStopGapMs, null);

  const studioDone = await runServerOnce("aistudio", {
    generationMs: 3100,
    firstTextMs: null,
    maxQuietMs: null,
  });
  assert.equal(studioDone.generationMs, 3100);
  assert.equal(studioDone.firstTextMs, null);
  assert.equal(studioDone.maxQuietMs, null);
});

test("37(k): Blinking generation sign without content progress stalls on first poll >= GENERATING_FLIP_CAP_MS with trigger=flip-cap (4 runs incl. thinking indicator without Stop)", async (t) => {
  // Run 1: Target lost, Stop blinks
  await t.test("run 1: target lost, Stop blinks", async (t) => {
    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = lostDoc({ stop: true });
    h.state.stopVisible = true;
    let flips = 0;
    let prev = null;
    h.state.onPoll = (p, s) => {
      const stop = p % 2 === 0;
      s.doc = lostDoc({ stop });
      s.stopVisible = stop;
      if (prev !== null && stop !== prev) flips++;
      prev = stop;
    };
    let caught;
    await assert.rejects(
      h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
      (err) => {
        caught = err;
        return err.code === "WEB_GEMINI_STALLED";
      }
    );
    const elapsed = h.state.now - h.state.streamStartedAt;
    assert.equal(elapsed, 2000, `must stall on first poll >= flip cap 2000ms, got ${elapsed}ms`);
    const rec = caught.stallEvidence?.record;
    assert.equal(rec.branch, "target-lost");
    assert.equal(rec.trigger, "flip-cap");
    assert.equal(rec.stallMs, 2000);
    assert.equal(rec.signFlips, flips);
    assert.ok(rec.sinceContentProgressMs >= 2000);
    assert.ok(rec.sinceProgressMs < 2000);
  });

  // Run 2: Target found, Stop blinks
  await t.test("run 2: target found, Stop blinks", async (t) => {
    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = modelDoc({ text: "", stop: true });
    h.state.stopVisible = true;
    let flips = 0;
    let prev = null;
    h.state.onPoll = (p, s) => {
      const stop = p % 2 === 0;
      s.doc = modelDoc({ text: "", stop });
      s.stopVisible = stop;
      if (prev !== null && stop !== prev) flips++;
      prev = stop;
    };
    let caught;
    await assert.rejects(
      h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
      (err) => {
        caught = err;
        return err.code === "WEB_GEMINI_STALLED";
      }
    );
    const elapsed = h.state.now - h.state.streamStartedAt;
    assert.equal(elapsed, 2000, `must stall on first poll >= flip cap 2000ms, got ${elapsed}ms`);
    const rec = caught.stallEvidence?.record;
    assert.equal(rec.branch, "target-found");
    assert.equal(rec.trigger, "flip-cap");
    assert.equal(rec.stallMs, 2000);
    assert.equal(rec.signFlips, flips);
    assert.ok(rec.sinceContentProgressMs >= 2000);
    assert.ok(rec.sinceProgressMs < 2000);
  });

  // Run 3: Target found, spinner inside it blinks (childCount changes, contentChildCount unchanged)
  await t.test("run 3: target found, spinner blinks (childCount changes)", async (t) => {
    // Verify checkTurnStatus childCount vs contentChildCount directly
    const stWith = checkTurnStatus(modelDoc({ text: "", stop: false, spinner: true }), 0, PROMPT.slice(0, 40));
    const stWithout = checkTurnStatus(modelDoc({ text: "", stop: false, spinner: false }), 0, PROMPT.slice(0, 40));
    assert.ok(stWith.childCount > stWithout.childCount, "spinner must increase childCount");
    assert.equal(stWith.contentChildCount, stWithout.contentChildCount, "contentChildCount must ignore busySelector and descendants");

    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = modelDoc({ text: "", stop: false, spinner: true });
    h.state.stopVisible = false;
    let flips = 0;
    let prev = null;
    h.state.onPoll = (p, s) => {
      const spinner = p % 2 === 0;
      s.doc = modelDoc({ text: "", stop: false, spinner });
      s.stopVisible = false;
      if (prev !== null && spinner !== prev) flips++;
      prev = spinner;
    };
    let caught;
    await assert.rejects(
      h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
      (err) => {
        caught = err;
        return err.code === "WEB_GEMINI_STALLED";
      }
    );
    const elapsed = h.state.now - h.state.streamStartedAt;
    assert.equal(elapsed, 2000, `spinner blink must stall at flip cap 2000ms, got ${elapsed}ms`);
    const rec = caught.stallEvidence?.record;
    assert.equal(rec.branch, "target-found");
    assert.equal(rec.trigger, "flip-cap");
    assert.equal(rec.stallMs, 2000);
    assert.equal(rec.signFlips, flips);
  });

  // Run 4 (Architect design_check): Target found, no Stop, thinking indicator blinks -> flip-cap
  await t.test("run 4: target found, no Stop, thinking indicator blinks -> flip-cap", async (t) => {
    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = thinkingBlinkDoc({ animated: true, stop: false });
    h.state.stopVisible = false;
    h.state.onPoll = (p, s) => {
      s.doc = thinkingBlinkDoc({ animated: p % 2 === 0, stop: false });
      s.stopVisible = false;
    };
    let caught;
    await assert.rejects(
      h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 2000 }),
      (err) => {
        caught = err;
        return err.code === "WEB_GEMINI_STALLED";
      }
    );
    const elapsed = h.state.now - h.state.streamStartedAt;
    assert.equal(elapsed, 2000, `blinking thinking indicator without Stop must stall at flip cap 2000ms, got ${elapsed}ms`);
    const rec = caught.stallEvidence?.record;
    assert.equal(rec.branch, "target-found");
    assert.equal(rec.trigger, "flip-cap");
    assert.equal(rec.stallMs, 2000);
    assert.equal(rec.signFlips, 0);
  });
});

test("37(k2): Blinking generation sign with periodic text growth shorter than flip cap survives past GENERATING_FLIP_CAP_MS and completes", async (t) => {
  await t.test("target found, Stop blinks while text grows periodically past cap", async (t) => {
    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = modelDoc({ text: "", stop: true });
    h.state.stopVisible = true;
    let text = "";
    // flip cap = 1600ms; total run ~3000ms (15 polls) with text growing every 5 polls (1000ms < 1600ms)
    h.state.onPoll = (p, s) => {
      if (p === 5) text = "Part 1.";
      if (p === 10) text = "Part 1. Part 2.";
      if (p === 15) text = "Part 1. Part 2. Done.";
      if (p >= 16) {
        s.doc = modelDoc({ text, stop: false, done: true });
        s.stopVisible = false;
        return;
      }
      const stop = p % 2 === 0;
      s.doc = modelDoc({ text, stop });
      s.stopVisible = stop;
    };
    const res = await h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 1600 });
    assert.equal(String(res), "Part 1. Part 2. Done.");
    assert.ok(h.state.now - h.state.streamStartedAt > 1600, "turn must survive beyond flip cap");
  });

  await t.test("target lost with blinking Stop, briefly returns for text growth past cap", async (t) => {
    const h = makeHarness(t, { advanceMs: 200 });
    h.state.doc = lostDoc({ stop: true });
    h.state.stopVisible = true;
    let text = "";
    h.state.onPoll = (p, s) => {
      if (p === 5) {
        text = "Chunk 1.";
        s.doc = modelDoc({ text, stop: true });
        s.stopVisible = true;
        return;
      }
      if (p === 10) {
        text = "Chunk 1. Chunk 2.";
        s.doc = modelDoc({ text, stop: true });
        s.stopVisible = true;
        return;
      }
      if (p >= 15) {
        text = "Chunk 1. Chunk 2. Final.";
        s.doc = modelDoc({ text, stop: false, done: true });
        s.stopVisible = false;
        return;
      }
      const stop = p % 2 === 0;
      s.doc = lostDoc({ stop });
      s.stopVisible = stop;
    };
    const res = await h.drive({ stallMs: 600, generatingStallMs: 1000, generatingFlipCapMs: 1600 });
    assert.equal(String(res), "Chunk 1. Chunk 2. Final.");
    assert.ok(h.state.now - h.state.streamStartedAt > 1600, "lost-target blinking turn with text growth must survive past flip cap");
  });
});

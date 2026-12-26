/**
 * Layout harness for the "Antigravity Account Pool" settings section.
 *
 * - Mounts the built settings UI (`dist/app.js`) on the fake DOM with fixture RPC data
 *   (long e-mail-like labels; active + cooling, cooling both groups, active with 0 % used,
 *   disabled + parked, unavailable with a probe error, an own switch threshold and a
 *   pool-default one) for an owner and a satellite (the same rows plus a `localOnly`
 *   row) and checks captions, the help block, the threshold block, full labels and the
 *   absence of viewport breakpoints.
 * - Serializes the rendered section into static pages that load the built
 *   `dist/app.css` with BB-like dark theme variables, one per container width
 *   (360, 650, 1100 px) and variant (owner, satellite). If a headless Chrome is on the machine (`AGY_LAYOUT_CHROME`,
 *   else `google-chrome`, `chromium`, `chromium-browser`, `chrome` on PATH), it checks
 *   each page for overlapping boxes, horizontal overflow and clipped text, and writes
 *   a PNG screenshot. Without Chrome that test is skipped.
 *
 * Output directory: `AGY_LAYOUT_OUT` or a fresh temp directory (printed). No network,
 * no new dependencies.
 *
 * Run: `node --test harness-settings-layout.mjs` after `bb plugin build .`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { clickElement, createMinimalDom, findAll, findByAriaLabel, setInputValue } from "./harness-fake-dom.mjs";

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const WIDTHS = [360, 650, 1100];
const DESKTOP_WINDOW_WIDTH = 1440;
const OUT_DIR = process.env.AGY_LAYOUT_OUT || mkdtempSync(join(tmpdir(), "agy-settings-layout-"));
mkdirSync(OUT_DIR, { recursive: true });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const LABELS = {
  a: "first.quite.long.account.label.a@example.com",
  b: "second.long.account.label.b01@example.com",
  c: "team.antigravity.reserve.accnt.01@example.com",
  d: "old.unused.parked.disabled.account.01@example.com",
  e: "nightly-ci-runner-shared-01@example.com",
  f: "own.switch.threshold.ninety.pct.1@example.com",
  g: "pool.default.switch.threshold.acct1@example.com",
};
const LOCAL_LABEL = "satellite.local.only.home.acct1@example.com";
const VARIANTS = ["owner", "satellite"];
const pageName = (variant, width) => (variant === "owner" ? `settings-${width}` : `settings-satellite-${width}`);

function win(durationMs, utilization, resetInMs, observedAgoMs, nowMs, extra = {}) {
  return {
    bucketId: durationMs === null ? "hash:fixture" : `duration:${durationMs}`,
    durationMs,
    utilization,
    resetAtMs: resetInMs === null ? null : nowMs + resetInMs,
    exhausted: utilization === 1,
    observedAtMs: nowMs - observedAgoMs,
    stale: false,
    ...extra,
  };
}

function usage(nowMs, groups, errorCode = null) {
  return {
    lastAttemptAtMs: nowMs - 2 * MIN,
    lastSuccessAtMs: errorCode ? null : nowMs - 2 * MIN,
    lastResult: errorCode ? "error" : "success",
    errorCode,
    groups,
  };
}

function account(overrides) {
  return {
    tier: 10,
    switchThreshold: 0.98,
    switchThresholdSource: "pool",
    enabled: true,
    locallyAvailable: true,
    localOnly: false,
    activeGroups: [],
    parkedReason: null,
    cooldownUntilMs: { gemini: 0, "3p": 0 },
    wholeAccountCooldownUntilMs: 0,
    lastUsedMs: 0,
    usage: null,
    ...overrides,
  };
}

function fixtureStatus(nowMs, variant = "owner") {
  const status = {
    hostId: "h1",
    role: variant === "satellite" ? "satellite" : "owner",
    asOfMs: nowMs,
    routingRevision: 42,
    config: { accountSelection: "first", switchThreshold: 0.98 },
    accounts: [
      // (a) active Claude, Gemini cooling 1d 19h, two stale windows
      account({
        label: LABELS.a,
        position: 1,
        activeGroups: ["3p"],
        cooldownUntilMs: { gemini: nowMs + DAY + 19 * HOUR, "3p": 0 },
        lastUsedMs: nowMs - MIN,
        usage: usage(nowMs, {
          gemini: [
            win(18_000_000, 1, 4 * HOUR, 40 * MIN, nowMs),
            win(604_800_000, 0.87, DAY + 19 * HOUR, 40 * MIN, nowMs),
          ],
          "3p": [win(18_000_000, 0.05, 3 * HOUR, MIN, nowMs), win(604_800_000, 0.31, 5 * DAY, MIN, nowMs)],
        }),
      }),
      // (b) cooling both groups
      account({
        label: LABELS.b,
        position: 2,
        cooldownUntilMs: { gemini: nowMs + 3 * HOUR + 12 * MIN, "3p": nowMs + 4 * DAY + 2 * HOUR },
        lastUsedMs: nowMs - 30 * MIN,
        usage: usage(nowMs, {
          gemini: [win(18_000_000, 1, 3 * HOUR + 12 * MIN, 3 * MIN, nowMs), win(604_800_000, 0.64, 2 * DAY, 3 * MIN, nowMs)],
          "3p": [win(18_000_000, 0.92, HOUR, 3 * MIN, nowMs), win(604_800_000, 1, 4 * DAY + 2 * HOUR, 3 * MIN, nowMs)],
        }),
      }),
      // (c) active Gemini, 0 % used
      account({
        label: LABELS.c,
        position: 3,
        tier: 5,
        activeGroups: ["gemini"],
        lastUsedMs: nowMs - 5 * MIN,
        usage: usage(nowMs, {
          gemini: [win(18_000_000, 0, 5 * HOUR, MIN, nowMs), win(604_800_000, 0, 7 * DAY, MIN, nowMs)],
          "3p": [win(18_000_000, 0, 5 * HOUR, MIN, nowMs), win(null, null, null, MIN, nowMs)],
        }),
      }),
      // (d) disabled + parked
      account({ label: LABELS.d, position: 4, enabled: false, parkedReason: "auth-dead" }),
      // (e) unavailable locally, probe failed
      account({
        label: LABELS.e,
        position: 5,
        tier: 1,
        locallyAvailable: false,
        usage: usage(nowMs, {}, "TIMEOUT"),
      }),
      // (f) own switch threshold 0.9 (Э7)
      account({
        label: LABELS.f,
        position: 6,
        switchThreshold: 0.9,
        switchThresholdSource: "account",
        usage: usage(nowMs, { gemini: [win(18_000_000, 0.91, 2 * HOUR, MIN, nowMs)] }),
      }),
      // (g) no own threshold: the pool default 0.98 (Э7)
      account({
        label: LABELS.g,
        position: 7,
        usage: usage(nowMs, { gemini: [win(18_000_000, 0.4, 2 * HOUR, MIN, nowMs)] }),
      }),
    ],
  };
  if (variant === "satellite") {
    status.accounts.push(account({ label: LOCAL_LABEL, position: 8, localOnly: true }));
  }
  return status;
}

const HOSTS = [
  { id: "h1", name: "Workstation", connected: true },
  { id: "h2", name: "Build server", connected: false },
];

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link"]);
function escapeText(s) {
  return s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}
function escapeAttr(s) {
  return escapeText(s).replace(/"/gu, "&quot;");
}

/** Serializes the fake DOM to HTML, carrying live form state (value, checked, selected, disabled). */
function serialize(node) {
  if (node.nodeType === 3) return escapeText(node.textContent);
  if (node.nodeType !== 1) return "";
  const tag = node.tagName.toLowerCase();
  const attrs = { ...node.attributes };
  if (typeof node.className === "string" && node.className && attrs.class === undefined) attrs.class = node.className;
  if (node.disabled) attrs.disabled = "";
  else delete attrs.disabled;
  if ((tag === "input" || tag === "button") && node.type && attrs.type === undefined) attrs.type = node.type;
  if (tag === "input") {
    if (node.type === "checkbox") {
      if (node.checked) attrs.checked = "";
      else delete attrs.checked;
    } else {
      attrs.value = node.value;
    }
  }
  if (tag === "option") {
    if (node.selected) attrs.selected = "";
    else delete attrs.selected;
  }
  if (tag === "progress" && node.value !== undefined && attrs.value === undefined) attrs.value = String(node.value);
  if (tag === "details") attrs.open = "";
  const attrText = Object.entries(attrs)
    .map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${escapeAttr(String(v))}"`))
    .join("");
  if (VOID_TAGS.has(tag)) return `<${tag}${attrText}>`;
  return `<${tag}${attrText}>${node.childNodes.map(serialize).join("")}</${tag}>`;
}

// BB-like dark theme tokens and a minimal preflight in `@layer base`, below the plugin's
// `@layer utilities` (the host app normally provides both).
const THEME_CSS = `
:root {
  color-scheme: dark;
  --background: oklch(0.145 0 0);
  --foreground: oklch(0.985 0 0);
  --muted: oklch(0.269 0 0);
  --muted-foreground: oklch(0.708 0 0);
  --border: oklch(1 0 0 / 12%);
  --destructive: oklch(0.704 0.191 22.216);
  --radius: 0.5rem;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@layer base {
  *, ::before, ::after { box-sizing: border-box; margin: 0; padding: 0; border: 0 solid; }
  ul { list-style: none; }
  button, input, select { font: inherit; color: inherit; background: transparent; }
  button { cursor: pointer; }
}
html, body { background: var(--background); color: var(--foreground);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 14px; line-height: 1.5; }
body { padding: 16px; }
.frame { border: 1px dashed oklch(1 0 0 / 25%); padding: 0; }
.frame-caption { font-size: 11px; color: var(--muted-foreground); margin-bottom: 6px; }
`;

// Runs in Chrome: overlap / overflow / clipping checks; result goes to <pre id="layout-report">.
const CHECK_SCRIPT = `
(() => {
  const frame = document.querySelector(".frame");
  const fr = frame.getBoundingClientRect();
  const problems = [];
  const describe = (el) => {
    const t = (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().replace(/\\s+/g, " ");
    return el.tagName.toLowerCase() + ":" + t.slice(0, 60);
  };
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const all = [...frame.querySelectorAll("*")].filter(visible);
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.left < fr.left - 0.5 || r.right > fr.right + 0.5) problems.push("overflow " + describe(el) + " [" + Math.round(r.left - fr.left) + "," + Math.round(r.right - fr.left) + "]");
  }
  const leafTags = new Set(["INPUT", "SELECT", "BUTTON", "PROGRESS"]);
  const leaves = all.filter((el) => leafTags.has(el.tagName) ||
    (el.children.length === 0 && el.textContent.trim() !== "" && !el.closest("button, select, summary")));
  const contains = (a, b) => a.contains(b) || b.contains(a);
  for (let i = 0; i < leaves.length; i++) {
    const a = leaves[i].getBoundingClientRect();
    for (let j = i + 1; j < leaves.length; j++) {
      if (contains(leaves[i], leaves[j])) continue;
      const b = leaves[j].getBoundingClientRect();
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w > 1 && h > 1) problems.push("overlap " + describe(leaves[i]) + " <> " + describe(leaves[j]));
    }
    const el = leaves[i];
    if (!["INPUT", "SELECT", "PROGRESS"].includes(el.tagName) && getComputedStyle(el).display !== "inline" &&
        el.scrollWidth > el.clientWidth + 1) problems.push("clipped " + describe(el));
  }
  const labels = [];
  for (const row of frame.querySelectorAll("[data-account]")) {
    const label = row.getAttribute("data-account");
    const el = [...row.querySelectorAll("span")].find((s) => s.getAttribute("title") === label);
    if (!el) { problems.push("no label element for " + label); continue; }
    const r = el.getBoundingClientRect();
    if (el.textContent !== label) problems.push("label text differs for " + label);
    if (r.width < 120) problems.push("label too narrow (" + Math.round(r.width) + "px) for " + label);
    labels.push({ label, width: Math.round(r.width), lines: Math.round(r.height / parseFloat(getComputedStyle(el).lineHeight)) });
  }
  const thresholdBlocks = [];
  for (const row of frame.querySelectorAll("[data-account]")) {
    const label = row.getAttribute("data-account");
    const field = [...row.querySelectorAll("input")].find((el) => el.getAttribute("aria-label") === "Switch threshold for " + label);
    if (!field) { problems.push("no threshold field for " + label); continue; }
    const block = field.parentElement.parentElement;
    const caption = [...block.querySelectorAll("span")].find((s) => s.textContent === "Switch at");
    const controls = [...field.parentElement.children].filter(visible).map((el) => {
      const r = el.getBoundingClientRect();
      return { text: (el.getAttribute("aria-label") || el.textContent).slice(0, 40), top: Math.round(r.top), mid: Math.round((r.top + r.bottom) / 2) };
    });
    thresholdBlocks.push({ label, controls, captionBottom: caption ? Math.round(caption.getBoundingClientRect().bottom) : 1e9 });
  }
  const report = { width: Math.round(fr.width), height: Math.ceil(document.documentElement.scrollHeight),
    leaves: leaves.length, labels, problems, thresholdBlocks };
  document.getElementById("layout-report").textContent = JSON.stringify(report);
})();
`;

function pageHtml(sectionHtml, width, appCss) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>agy pool settings at ${width}px</title>
<style>@layer theme, base, components, utilities;</style>
<style>${appCss}</style><style>${THEME_CSS}</style></head>
<body>
<div class="frame-caption">Antigravity Account Pool — section width ${width}px</div>
<div class="frame" data-bb-plugin="provider-agy" style="width:${width}px">${sectionHtml}</div>
<pre id="layout-report" hidden></pre>
<script>${CHECK_SCRIPT}</script>
</body></html>
`;
}

function findChrome() {
  const candidates = process.env.AGY_LAYOUT_CHROME
    ? [process.env.AGY_LAYOUT_CHROME]
    : ["google-chrome", "chromium", "chromium-browser", "chrome"];
  for (const c of candidates) {
    const r = spawnSync(c, ["--version"], { encoding: "utf8", timeout: 20_000 });
    if (r.status === 0) return c;
  }
  return null;
}

function runChrome(chrome, profileDir, args) {
  return spawnSync(
    chrome,
    [
      "--headless",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--blink-settings=preferredColorScheme=0",
      `--user-data-dir=${profileDir}`,
      ...args,
    ],
    { encoding: "utf8", timeout: 90_000, maxBuffer: 64 * 1024 * 1024 },
  );
}

const renderedSectionHtml = {};

async function renderSection(variant) {
  const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    runtime: globalThis.__bbPluginRuntime,
    MessageChannel: globalThis.MessageChannel,
  };
  const fakeWin = {
    document: doc,
    navigator: { userAgent: "node" },
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    Event: FakeEvent,
    event: undefined,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = fakeWin;
  globalThis.window = fakeWin;
  globalThis.document = doc;
  if (typeof saved.MessageChannel === "function") {
    globalThis.MessageChannel = class UnreffedMessageChannel extends saved.MessageChannel {
      constructor() {
        super();
        this.port1?.unref?.();
        this.port2?.unref?.();
      }
    };
  }

  const nowMs = Date.now();
  const status = fixtureStatus(nowMs, variant);
  const rowLabels = status.accounts.map((a) => a.label);
  const rpcCalls = [];
  const React = require("react");
  globalThis.__bbPluginRuntime = {
    react: React,
    jsxRuntime: require("react/jsx-runtime"),
    pluginSdkApp: {
      definePluginApp: (setup) => setup,
      useRpc: () => ({
        call: async (method, input) => {
          rpcCalls.push({ method, input });
          if (method === "agy-pool.v1.hosts") return { ok: true, value: { hosts: HOSTS } };
          if (method === "agy-pool.v1.status") return { ok: true, value: status };
          return { ok: false, error: { code: "INVALID_ARGUMENT", message: "fixture: read-only" } };
        },
      }),
    },
  };
  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");
  try {
    const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?t=${Date.now()}`);
    const sections = [];
    appMod.default({
      slots: { experimental_providerIcon() {}, settingsSection: (reg) => sections.push(reg) },
    });
    const poolSection = sections.find((s) => s.id === "agy-account-pool");
    assert.ok(poolSection, "agy-account-pool section registered");
    const container = new FakeElement("div", doc);
    doc.body.appendChild(container);
    const root = createRoot(container);
    ReactDOM.flushSync(() => root.render(React.createElement(poolSection.component)));
    await waitFor(() => container.textContent.includes(rowLabels.at(-1)), 4_000, "fixture rows");

    if (variant === "owner") {
      // A client-side validation error, to show the per-row error placement (no RPC call).
      setInputValue(findByAriaLabel(container, `Tier for ${LABELS.c}`), "0", FakeEvent, ReactDOM);
      clickElement(findByAriaLabel(container, `Save tier for ${LABELS.c}`), FakeEvent, ReactDOM);
      await waitFor(() => container.textContent.includes("use the Enabled switch"), 2_000, "row error");
    }
    assert.deepEqual(
      rpcCalls.map((c) => c.method).filter((m) => m !== "agy-pool.v1.status"),
      ["agy-pool.v1.hosts"],
      "rendering the fixture issues no mutating RPC",
    );
    assert.ok(
      rpcCalls.every((c) => c.method === "agy-pool.v1.hosts" || c.input.hostId),
      "every call except hosts carries hostId",
    );

    const html = container.childNodes.map(serialize).join("");
    // Э7 threshold block per row: caption, "% used", default mark, Save and Use default.
    const thresholdRows = Object.fromEntries(rowLabels.map((label) => {
      const row = findAll(container, (n) => n.nodeType === 1 && n.getAttribute("data-account") === label)[0];
      const spans = findAll(row, (n) => n.nodeType === 1 && n.tagName === "SPAN").map((n) => n.textContent);
      const save = findByAriaLabel(row, `Save switch threshold for ${label}`);
      const useDefault = findByAriaLabel(row, `Use default switch threshold for ${label}`);
      return [label, {
        caption: spans.includes("Switch at"),
        used: spans.includes("% used"),
        defaultMark: spans.includes("default"),
        field: findByAriaLabel(row, `Switch threshold for ${label}`)?.value ?? null,
        saveDisabled: save ? save.disabled === true : null,
        useDefault: useDefault ? { disabled: useDefault.disabled === true } : null,
      }];
    }));
    const helpText = findAll(container, (n) => n.nodeType === 1 && n.tagName === "DETAILS")[0]?.textContent ?? "";
    const classTokens = findAll(container, (n) => n.nodeType === 1)
      .flatMap((n) => (n.getAttribute("class") ?? "").split(/\s+/u))
      .filter(Boolean);
    const text = container.textContent;
    const rows = findAll(container, (n) => n.nodeType === 1 && n.getAttribute("data-account") !== null);
    const badges = findAll(
      container,
      (n) => n.nodeType === 1 && n.tagName === "SPAN" && /\brounded\b/u.test(n.getAttribute("class") ?? "") && /\bborder\b/u.test(n.getAttribute("class") ?? ""),
    );
    ReactDOM.flushSync(() => root.unmount());
    // Let React drain its scheduled work before the fake window goes away.
    await sleep(100);
    return { html, classTokens, text, rows, badges, thresholdRows, helpText, status };
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.__bbPluginRuntime = saved.runtime;
    if (saved.MessageChannel) globalThis.MessageChannel = saved.MessageChannel;
  }
}

test("settings layout: fixture rows render full labels, captions and help, without viewport breakpoints", async () => {
  for (const variant of VARIANTS) await checkVariant(variant);
});

async function checkVariant(variant) {
  const { html, classTokens, text, rows, badges, thresholdRows, helpText, status } = await renderSection(variant);
  renderedSectionHtml[variant] = html;
  const allLabels = status.accounts.map((a) => a.label);

  const viewport = classTokens.filter((c) => /^(?:[a-z-]+:)*(?:sm|md|lg|xl|2xl):/u.test(c));
  assert.deepEqual(viewport, [], "no viewport breakpoints inside the section");
  assert.ok(classTokens.some((c) => c.startsWith("grid-cols-[repeat(auto-fit")), "quota cards use an auto-fit grid");

  assert.deepEqual(
    rows.map((r) => r.getAttribute("data-account")),
    allLabels,
    "one row per account, in position order",
  );
  for (const label of allLabels) {
    const el = findAll(rows.find((r) => r.getAttribute("data-account") === label), (n) => n.nodeType === 1 && n.getAttribute("title") === label)[0];
    assert.ok(el, `label element for ${label}`);
    assert.equal(el.textContent, label, "the full label is rendered");
    assert.match(el.getAttribute("class"), /\bbreak-all\b/u, "the label wraps instead of truncating");
    assert.doesNotMatch(el.getAttribute("class"), /\btruncate\b/u);
  }
  for (const badge of badges) {
    assert.match(badge.getAttribute("class"), /\bwhitespace-nowrap\b/u, `badge "${badge.textContent}" wraps as a unit`);
  }

  // Captions and help
  assert.match(text, /How the pool picks an account/u);
  for (const term of ["Tier", "Order", "Enabled", "Strategy", "Switch at", "Refresh usage / Refresh quota", "Clear cooldown"]) {
    assert.ok(text.includes(term), `help/caption mentions ${term}`);
  }
  for (const term of ["Switch at", "switch threshold", "Expiring first"]) {
    assert.ok(helpText.includes(term), `help mentions ${term}`);
  }
  assert.equal(helpText.includes("Switch threshold"), false, "the help has no Switch threshold item");
  assert.match(helpText, /Pool default: 98 % used/u);

  // Э7 threshold block in every row.
  for (const account of status.accounts) {
    const r = thresholdRows[account.label];
    const own = account.switchThresholdSource === "account";
    assert.equal(r.caption, true, `${account.label}: Switch at caption`);
    assert.equal(r.used, true, `${account.label}: % used`);
    assert.equal(r.defaultMark, !own, `${account.label}: default mark only without an own threshold`);
    assert.equal(r.useDefault !== null, own, `${account.label}: Use default only with an own threshold`);
    assert.equal(r.field, own ? "90" : "98", `${account.label}: field in percent`);
    if (variant === "satellite") {
      assert.equal(r.saveDisabled, true, `${account.label}: Save disabled on a satellite`);
      if (r.useDefault) assert.equal(r.useDefault.disabled, true, `${account.label}: Use default disabled on a satellite`);
    }
  }
  assert.ok(status.accounts.some((a) => a.switchThresholdSource === "account"));
  assert.ok(status.accounts.some((a) => a.switchThresholdSource === "pool"));
  if (variant === "satellite") assert.equal(status.accounts.at(-1).localOnly, true);
  assert.match(text, /reserve/u);
  for (const caption of ["Order", "Tier", "Cooldown group", "Refresh quota", "Enabled"]) {
    assert.ok(text.split(caption).length - 1 >= rows.length, `every row shows the "${caption}" caption`);
  }
  assert.match(text, /All groups/u);

  // Row content
  assert.match(text, /#1/u);
  assert.match(text, /Active \(Claude\)/u);
  assert.match(text, /Active \(Gemini\)/u);
  assert.match(text, /Cooling \(Gemini\) · 1d 1[89]h left · until /u);
  assert.match(text, /Cooling \(Claude\) · 4d [12]h left · until /u);
  assert.match(text, /Disabled/u);
  assert.match(text, /Parked \(auth dead\)/u);
  assert.match(text, /Unpark/u);
  assert.match(text, /Unavailable \(TIMEOUT\)/u);
  assert.match(text, /0% used/u);
  assert.match(text, /100% used/u);
  assert.match(text, /Stale · observed /u);
  assert.match(text, /Other window/u);
  if (variant === "owner") {
    assert.match(text, /Tier must be an integer >= 1\. To turn the account off, use the Enabled switch\./u);
  } else {
    assert.match(text, /Satellite \(read-only\)/u);
    assert.match(text, /Local only/u);
  }

  for (const width of WIDTHS) {
    const appCss = readFileSync(join(process.cwd(), "dist", "app.css"), "utf8");
    writeFileSync(join(OUT_DIR, `${pageName(variant, width)}.html`), pageHtml(html, width, appCss));
  }
  console.log(`# layout pages (${variant}): ${OUT_DIR}`);
}

test("settings layout: no overlap, overflow or clipped text at 360/650/1100 px in headless Chrome (screenshots)", async (t) => {
  assert.ok(VARIANTS.every((v) => renderedSectionHtml[v]), "the render test ran first");
  const chrome = findChrome();
  if (!chrome) {
    t.skip("no headless Chrome on this machine (set AGY_LAYOUT_CHROME)");
    return;
  }
  const profileDir = mkdtempSync(join(tmpdir(), "agy-layout-chrome-"));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  for (const [variant, width] of VARIANTS.flatMap((v) => WIDTHS.map((w) => [v, w]))) {
    const page = pathToFileURL(join(OUT_DIR, `${pageName(variant, width)}.html`)).href;
    const windowWidth = width + 34;
    // Check twice: in a window just wider than the section, and in a desktop-wide window
    // around the narrow section, as in BB's settings column (viewport rules would fire there).
    let report = null;
    for (const checkWidth of [windowWidth, DESKTOP_WINDOW_WIDTH]) {
      const dump = runChrome(chrome, profileDir, [`--window-size=${checkWidth},1200`, "--dump-dom", page]);
      assert.equal(dump.status, 0, `chrome --dump-dom at ${width}px in a ${checkWidth}px window: ${dump.stderr}`);
      const raw = dump.stdout.match(/<pre id="layout-report" hidden="">([^<]*)<\/pre>/u)?.[1];
      assert.ok(raw, `layout report at ${width}px in a ${checkWidth}px window`);
      const r = JSON.parse(raw.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
      console.log(`# ${variant} ${width}px in a ${checkWidth}px window: height ${r.height}, ${r.leaves} boxes, labels ${r.labels.map((l) => `${l.width}px/${l.lines}l`).join(" ")}`);
      assert.equal(r.width, width, "the frame has the requested width");
      assert.deepEqual(r.problems, [], `layout problems (${variant}) at ${width}px in a ${checkWidth}px window`);
      // Э7: the threshold block stays one unit — caption above, field, Save and Use default on one line.
      for (const block of r.thresholdBlocks) {
        assert.ok(block.controls.every((c) => Math.abs(c.mid - block.controls[0].mid) <= 2),
          `${variant} ${width}px: threshold block of ${block.label} stays on one line ${JSON.stringify(block.controls)}`);
        assert.ok(block.captionBottom <= Math.min(...block.controls.map((c) => c.top)) + 1,
          `${variant} ${width}px: caption above the field for ${block.label}`);
      }
      assert.equal(r.thresholdBlocks.length, variant === "owner" ? 7 : 8, "one threshold block per row");
      report ??= r;
    }

    const png = join(OUT_DIR, `${pageName(variant, width)}.png`);
    const shot = runChrome(chrome, profileDir, [`--window-size=${windowWidth},${report.height + 16}`, `--screenshot=${png}`, page]);
    assert.equal(shot.status, 0, `chrome --screenshot (${variant}) at ${width}px: ${shot.stderr}`);
    console.log(`# screenshot: ${png}`);
  }
});

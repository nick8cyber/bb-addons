/**
 * Acceptance harness for PLUG-641 (provider-agy: the account in the model
 * menu, spec provider-agy-acp §13.10–13.11, docs/specs/acceptance/PLUG-641.md):
 *   W1  nothing about the account outside the menu and the Info tab
 *   W2  `model/list` carries the `account` option
 *   W3  the `bb/session-options` state of a thread
 *   W4  a pick that arrives in `options.sessionOptions.account`
 *   W5  bb lets go of a pick, kept or refused, delta by delta or in one batch
 *   W6  dist/server.js without the new-thread memory
 *   W7  the Info tab and the menu together
 *
 * Strictly offline, synthetic labels only. Every scenario runs in a process
 * of its own (env, stdout and module state are process-wide), a few at once.
 * Usage: node harness-plug641.mjs   (or PLUG641_ONLY=W3.1,W5 node …;
 * PLUG641_JOBS=<n> changes how many run at once)
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000;
const MIN = 60_000;
const FILE = "thread-accounts-state.json";
const T = "thr_demo";
const HANDOFF = "[quota-rotation-handoff]";
const KIND = "bb/session-options";
const TRANSPORTS = ["acp", "stream-json"];

const scenarios = [];
const scenario = (id, run) => scenarios.push({ id, run });
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok)]);
  say(`${ok ? "pass" : "FAIL"} ${name}${!ok && detail !== "" ? ` ${(typeof detail === "string" ? detail : JSON.stringify(detail) ?? "").slice(0, 1_500)}` : ""}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));

const contract = await import(new URL("./src/account-status-contract.ts", import.meta.url).href);
const { threadAccountOption, shortAccountLabels } = contract;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PRIORITY = { a1: 30, a2: 20, a3: 10 };
const entry = (label, patch = {}) => ({
  cooldownUntilMs: 0,
  lastUsedMs: 0,
  lastError: null,
  priority: PRIORITY[label] ?? 5,
  ...patch,
});
const pool = (patches = {}, labels = ["a1", "a2"]) => ({
  accounts: Object.fromEntries(labels.map((l) => [l, entry(l, patches[l] ?? {})])),
});
const cooled = (ms) => ({ cooldownUntilMs: Date.now() + ms, lastError: "Quota exhausted; retry later." });
/** Only one bucket group is closed. */
const cooledGroup = (group, ms) => ({ ...cooled(ms), quotaCooldowns: { [group]: Date.now() + ms } });
const parked = (reason = "tos-disabled") => ({
  cooldownUntilMs: 8_640_000_000_000_000,
  parkedReason: reason,
  ineligibleAtMs: Date.now(),
  lastError: reason,
});
const catalog = (byLabel) => ({
  "accounts-models.json": {
    accounts: Object.fromEntries(
      Object.entries(byLabel).map(([label, families]) => [
        label,
        { raw: families.map((id) => ({ id, displayName: id })), families, unsupported: {}, atMs: Date.now() },
      ]),
    ),
  },
});
const OWNED = (owner, conversation) => ({ "conversations-state.json": { conversations: { [conversation]: owner } } });
const stateOf = (patch = {}) => ({
  mode: "pool",
  accountLabel: "a1",
  install: null,
  model: "fake-model",
  status: "active",
  resetAtMs: null,
  waitUntilAtMs: null,
  previousAccountLabel: null,
  previousResetAtMs: null,
  switchReason: null,
  switchedAtMs: null,
  preferredAccountLabel: null,
  preferredAccountUpdatedAtMs: null,
  updatedAtMs: Date.now() - 1_000,
  ...patch,
});
const poolRow = (label, patch = {}) => ({
  label,
  priority: PRIORITY[label] ?? 5,
  install: null,
  parkedReason: null,
  geminiCooldownUntilMs: null,
  threePartyCooldownUntilMs: null,
  selectedModelCooldownUntilMs: null,
  modelSupport: "supports",
  lastUsedMs: null,
  status: "free",
  ...patch,
});

function makePool(dir, labels) {
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  }
}

/** Only what §13.11 allows: non-empty strings, no null and no stray key. */
const text = z.string().min(1);
const strictOption = z.strictObject({
  id: z.literal("account"),
  category: z.literal("account"),
  type: z.literal("select"),
  label: text,
  value: text,
  values: z.array(z.strictObject({ id: text, label: text, description: text })).min(1),
});
const wellFormed = (option) =>
  strictOption.safeParse(option).success &&
  option.values[0].id === "auto" &&
  option.values[0].label === "auto" &&
  new Set(option.values.map((v) => v.id)).size === option.values.length &&
  new Set(option.values.map((v) => v.label)).size === option.values.length &&
  option.values.every((v) => [...v.label].length <= 18) &&
  option.values.some((v) => v.id === option.value);

/** agy's stream-json dialect, scripted through the control file. */
const STREAM_FAKE = String.raw`
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const label = basename(process.env.HOME ?? "");
const argv = process.argv.slice(2);
const log = (o) => appendFileSync(process.env.AGY_FAKE_TRANSCRIPT, JSON.stringify({ home: label, ...o }) + "\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const control = () => { try { return JSON.parse(readFileSync(process.env.AGY_FAKE_CONTROL, "utf8")); } catch { return {}; } };
const take = (kind) => {
  const c = control(); const list = c[kind]?.[label];
  if (!Array.isArray(list) || list.length === 0) return null;
  writeFileSync(process.env.AGY_FAKE_CONTROL, JSON.stringify({ ...c, [kind]: { ...c[kind], [label]: list.slice(1) } }));
  return list[0];
};
if (argv.includes("models")) {
  for (const id of control().models ?? ["fake-model"]) process.stdout.write(id + "\t" + id + "\n");
  process.exit(0);
}
const words = (spec) => spec === "quota" ? (control().quotaMsg ?? process.env.AGY_FAKE_QUOTA_MSG) : spec;
const resumed = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : null;
log({ spawn: true, resumed });
const early = take("dieBeforeInit");
if (early !== null) { process.stderr.write("error: " + words(early) + "\n"); await sleep(30); process.exit(1); }
const conversation = resumed ?? "conv-" + label + "-" + process.pid;
await sleep(control().initDelayMs ?? 0);
out({ event: "init", conversation_id: conversation, init: { model: "fake-model", cwd: process.cwd(), tools: [], permission_mode: "always-proceed" } });
const usage = { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 };
let step = 0;
const queue = []; let busy = false;
async function run(content) {
  log({ prompt: content });
  const scope = { conversation_id: conversation };
  const spec = take("promptFail");
  if (spec !== null) {
    out({ event: "result", result: { ...scope, status: "ERROR", response: "", num_turns: 1, error: words(spec), usage } });
    await sleep(60); process.exit(1);
  }
  if (content.includes("[[hold]]")) {
    out({ event: "step_update", step_update: { ...scope, step_index: step, state: "ACTIVE", step_type: "agent_response", text_delta: "held " } });
    for (let i = 0; i < 1500 && !existsSync(process.env.AGY_FAKE_RELEASE); i += 1) await sleep(20);
  }
  const reply = "answer from " + label;
  out({ event: "step_update", step_update: { ...scope, step_index: step++, state: "DONE", step_type: "agent_response", text_delta: reply, usage } });
  out({ event: "result", result: { ...scope, status: "SUCCESS", response: reply, num_turns: 1, usage } });
  if (content.includes("[[die]]")) { await sleep(40); process.exit(0); }
}
async function drain() { if (busy) return; busy = true; while (queue.length > 0) await run(queue.shift()); busy = false; }
const owner = process.ppid;
setInterval(() => { if (process.ppid !== owner) process.exit(0); }, 1500).unref();
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => process.exit(0));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("close", () => process.exit(0));
lines.on("line", (line) => { try { queue.push(String(JSON.parse(line).message?.content ?? "")); } catch { return; } void drain(); });
`;

/**
 * The ACP fake as it is, plus an agent option that borrows our id and a
 * `mode` that can be set the way the SDK's bridge sets a menu option.
 */
const acpFake = () => {
  const edits = [
    [
      "  if (!omitModes()) {\n    opts.push({\n",
      (mark) => `  if (control().accountOption === true) opts.push({ id: "account", name: "Foreign", category: "other", type: "select", currentValue: "x", options: [{ value: "x", name: "x" }, { value: "y", name: "y" }] });\n${mark}`,
    ],
    [
      '    case "session/set_config_option":\n    case "session/set_model": {\n',
      (mark) => `${mark}      if (p.configId === "mode") modes.currentModeId = p.value;\n`,
    ],
  ];
  return edits.reduce((text, [mark, edit]) => {
    if (text.split(mark).length !== 2) throw new Error(`fake-agy-acp.mjs has changed: ${mark}`);
    return text.replace(mark, () => edit(mark));
  }, source("./fake-agy-acp.mjs"));
};

/**
 * What bb 0.52.0 does with a pick (`pendingSessionOptionSelections`): it is
 * sent with every request while the LAST stored state holds the option, says
 * another value and still lists the pick; before any state it is sent as is.
 * `each` looks after every delta; `batch` stores all of them first; `value`
 * is stricter than bb and lets go only on `value === pick`.
 */
function menuModel(mode) {
  let state = null;
  let pick;
  let waiting = [];
  const pending = () => {
    if (pick === undefined || state === null) return pick;
    if (mode === "value") return pick;
    const option = state.find((o) => o.id === "account");
    return option !== undefined && option.value !== pick && option.values.some((v) => v.id === pick) ? pick : undefined;
  };
  const settle = () => {
    pick = mode === "value" && state?.find((o) => o.id === "account")?.value === pick ? undefined : pending();
  };
  return {
    select: (value) => { pick = value; },
    feed(options) {
      if (mode === "batch") {
        waiting.push(options);
      } else {
        state = options;
        settle();
      }
    },
    /** A request leaves: whatever was stored is processed by now. */
    field() {
      if (waiting.length > 0) {
        const count = waiting.length;
        state = waiting.at(-1);
        waiting = [];
        for (let i = 0; i < count; i += 1) settle();
      }
      return pending();
    },
  };
}

/** What makes the SDK's ACP bridge run its own compaction. */
const COMPACT_MENTION = {
  start: 0,
  end: 8,
  resource: { kind: "command", trigger: "/", name: "compact", source: "command", origin: "builtin", label: "/compact", argumentHint: null },
};

const distHost = new URL("./dist/host.js", import.meta.url).href;
let imports = 0;

async function openBridge(opts = {}) {
  const {
    tag,
    transport = "acp",
    labels = ["a1", "a2"],
    ledger = pool({}, labels),
    control = {},
    env = {},
    files = {},
    menu = null,
    dataDir,
  } = opts;
  const root = trackedMkdtemp(join(tmpdir(), "agy-plug641-"));
  const ws = join(root, "ws");
  const transcriptPath = join(root, "transcript.ndjson");
  const controlPath = join(root, "control.json");
  const execsPath = join(root, "execs.log");
  mkdirSync(ws, { recursive: true });
  makePool(root, labels);
  writeJson(controlPath, control);
  writeFileSync(join(root, "accounts-state.json"), typeof ledger === "string" ? ledger : JSON.stringify(ledger));
  for (const [name, value] of Object.entries(files)) writeJson(join(root, name), value);
  const script = join(root, "fake.mjs");
  writeFileSync(script, transport === "stream-json" ? STREAM_FAKE : acpFake());
  const shim = join(root, "agy-bin");
  writeFileSync(shim, `#!/bin/sh\necho run >> "${execsPath}"\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  Object.assign(process.env, {
    AGY_PATH: shim,
    AGY_TRANSPORT: transport,
    AGY_CLIPROXY: "0",
    AGY_QUOTA_PROBE: "0",
    AGY_BRIDGE_DATA_DIR: root,
    AGY_FAKE_TRANSCRIPT: transcriptPath,
    AGY_FAKE_CONTROL: controlPath,
    AGY_FAKE_RELEASE: join(root, "release.flag"),
    AGY_AUTO_RETRY_MAX: "2",
    AGY_AUTO_RETRY_MAX_WAIT_MS: "3300000",
    AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "900000",
    AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 2h30m.",
    ...env,
  });

  // What the SDK's own bridge is handed: it parses its lines in this process,
  // and so does the wrapper, but the wrapper's are the ones sent below.
  const sent = [];
  const inner = [];
  const realParse = JSON.parse;
  JSON.parse = (line, ...rest) => {
    const value = realParse(line, ...rest);
    if (typeof value?.method === "string" && /^(?:thread|turn)\//u.test(value.method) && value.params?.options !== undefined) {
      const at = sent.indexOf(line);
      if (at === -1) inner.push(value);
      else sent.splice(at, 1);
    }
    return value;
  };

  const messages = [];
  const write = process.stdout.write.bind(process.stdout);
  let tail = "";
  process.stdout.write = (chunk) => {
    tail += chunk.toString();
    for (let nl = tail.indexOf("\n"); nl !== -1; nl = tail.indexOf("\n")) {
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      if (line.trim() === "") continue;
      const message = realParse(line);
      messages.push(message);
      for (const d of message.method === "thread/delta" ? message.params.deltas : []) {
        if (d.extensionKind === KIND) menu?.feed(d.payload.options);
      }
    }
    return true;
  };
  const mod = await import(`${distHost}?plug641-${process.pid}-${++imports}`);
  const bridge = mod.experimental_providerBridge;
  bridge.start({ pluginId: "provider-agy", dataDir: dataDir ?? root, tempDir: root });

  let nextId = 1;
  const send = (method, params) => {
    const id = nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    sent.push(line);
    bridge.handleLine(line);
    return id;
  };
  if (transport === "stream-json") {
    send("initialize", { protocolVersion: 2, grammarVersions: [3, 3], client: { name: "plug641", version: "1" } });
  }
  const until = async (pred, label, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return;
      await sleep(20);
    }
    for (const m of messages.slice(-10)) say(`  ${JSON.stringify(m).slice(0, 400)}`);
    throw new Error(`timeout waiting for: ${tag}: ${label}`);
  };
  const reply = (id) => messages.find((m) => m.id === id && m.method === undefined);
  const answered = async (id, label) => {
    await until(() => reply(id) !== undefined, label);
    return reply(id);
  };
  const of = (method, threadId = T) => messages.filter((m) => m.method === method && m.params?.threadId === threadId);
  const packets = () => of("thread/delta").map((m) => m.params.deltas);
  const deltas = () => packets().flat();
  const states = () => deltas().filter((d) => d.extensionKind === "provider-agy/account-state").map((d) => d.payload);
  /** Whole option lists of the state, and our option of each (or null). */
  const lists = () => deltas().filter((d) => d.extensionKind === KIND).map((d) => d.payload.options);
  const shown = () => lists().map((l) => l.find((o) => o.id === "account") ?? null);
  const boundaries = () => deltas().filter((d) => d.kind === "turn.boundary");
  const replaced = () => of("session/replaced").map((m) => m.params);
  /** The thread's story in wire order, one name per event. */
  const timeline = (from = 0) =>
    messages.slice(from).filter((m) => m.method !== undefined && m.params?.threadId === T).flatMap((m) =>
      m.method === "thread/delta" ? m.params.deltas.map((d) => d.extensionKind ?? d.kind) : [m.method]);

  /** A request's options; `pick` overrides what bb's own memory would add. */
  const options = ({ pick, sessionOptions = {}, ...extra } = {}) => {
    const field = pick !== undefined ? pick : menu?.field();
    const selections = { ...sessionOptions, ...(field === undefined ? {} : { account: field }) };
    return {
      model: "fake-model",
      permissionMode: "full",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
      ...(Object.keys(selections).length > 0 ? { sessionOptions: selections } : {}),
      ...extra,
    };
  };
  const pickSent = [];
  const request = (method, params) => {
    pickSent.push(params.options.sessionOptions?.account);
    return send(method, params);
  };
  const pid = () => of("thread/identity").at(-1)?.params.providerThreadId;
  const start = (extra) =>
    answered(request("thread/start", { threadId: T, cwd: ws, options: options(extra), instructionMode: "append" }), "thread/start");
  const resume = (providerThreadId, extra) =>
    answered(request("thread/resume", { threadId: T, cwd: ws, providerThreadId, options: options(extra), instructionMode: "append" }), "thread/resume");
  let creqs = 40;
  const turnParams = (text, extra) => {
    const alphabet = "23456789abcdefghijkmnpqrstuvwxyz";
    const n = creqs++;
    return {
      threadId: T,
      providerThreadId: pid() ?? "fake-old-1",
      clientRequestId: `creq_aaaaaaaa${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`,
      input: [text === "/compact" ? { type: "text", text, mentions: [COMPACT_MENTION] } : { type: "text", text }],
      options: options(extra),
    };
  };
  const turn = (text, extra) => request("turn/start", turnParams(text, extra));
  /** Send a turn, wait for `count` more boundaries and for what follows. */
  const runTurn = async (text, extra = {}, count = 1) => {
    const before = boundaries().length;
    turn(text, extra);
    await until(() => boundaries().length >= before + count, `turn ${text.slice(0, 30)}`);
    await sleep(60);
    return boundaries().slice(before);
  };
  const transcript = () => {
    try {
      return readFileSync(transcriptPath, "utf8").trim().split("\n").filter(Boolean).map((l) => realParse(l));
    } catch {
      return [];
    }
  };
  const spawns = () => transcript().filter((e) => e.method === "initialize" || e.spawn === true).map((e) => e.home);
  const prompts = () =>
    transcript()
      .filter((e) => e.method === "session/prompt" || e.prompt !== undefined)
      .map((e) => ({ home: e.home, text: e.prompt ?? e.params.prompt.map((p) => p.text ?? "").join("") }));
  const setControl = (patch) => writeJson(controlPath, { ...readJson(controlPath), ...patch });
  const setLedger = (value) => {
    writeJson(join(root, "accounts-state.json"), value);
    if (existsSync(join(root, "accounts-overlay.json"))) unlinkSync(join(root, "accounts-overlay.json"));
  };
  const record = () => readJson(join(root, FILE))?.threads?.[T] ?? null;
  const rpc = (method, input) => mod.default.handlers[method](input, { experimental_paths: { dataDir: root } });
  const execs = () => (existsSync(execsPath) ? readFileSync(execsPath, "utf8").split("\n").length - 1 : 0);
  const models = async () => (await answered(send("model/list", {}), "model/list")).result.models;

  const close = async ({ foreign = false } = {}) => {
    try {
      // Not onClose(): the SDK's ACP bridge ends the process with it.
      if (of("thread/identity").length > 0) {
        const id = send("thread/stop", { threadId: T, providerThreadId: pid(), intent: "interrupt", activeTurnId: "turn-1" });
        // A late answer would land among the next bridge's messages, under
        // the same id: a scenario may open several in one process.
        await until(() => reply(id) !== undefined, "thread/stop");
      }
    } catch (error) {
      check(`${tag}/stops`, false, String(error));
    }
    await sleep(80);
    process.stdout.write = write;
    JSON.parse = realParse;
    const mine = shown().filter((o) => o !== null && !foreign);
    check(`${tag}/options-are-well-formed`, mine.every(wellFormed), mine.find((o) => !wellFormed(o)));
    check(`${tag}/one-delta-per-notification`, packets().every((p) => p.length === 1 || !p.some((d) => d.extensionKind === KIND)));
    const story = timeline();
    const early = story.findIndex((what, i) => {
      if (what !== KIND) return false;
      const identity = story.lastIndexOf("thread/identity", i);
      return identity === -1 || (transport === "stream-json" && !story.slice(identity, i).includes("session.reset"));
    });
    check(`${tag}/never-before-the-session`, early === -1, story.slice(0, early + 1));
    const { experimental_createBridgeDeltaEventCollector } = await import("@get-bb/plugin-sdk/provider-bridge/testing");
    const collector = experimental_createBridgeDeltaEventCollector("agy");
    let error = null;
    try {
      for (const m of of("thread/delta")) collector.assembleMessage(m);
    } catch (e) {
      error = String(e);
    }
    check(`${tag}/sdk-collector-accepts`, error === null, error ?? "");
    const leaked = inner.filter((m) => m.params.options.sessionOptions !== undefined && Object.hasOwn(m.params.options.sessionOptions, "account"));
    check(`${tag}/sdk-bridge-never-sees-the-pick`, leaked.length === 0, leaked.map((m) => m.method));
  };
  return {
    root, ws, messages, inner, send, until, reply, answered, of, packets, deltas, states, lists, shown, boundaries, replaced,
    timeline, options, pickSent, pid, start, resume, turnParams, turn, runTurn, transcript, spawns, prompts, setControl,
    setLedger, record, rpc, execs, models, close, release: () => writeFileSync(join(root, "release.flag"), ""),
  };
}

const failOnce = (transport, label) =>
  transport === "acp" ? { startFailByLabel: { [label]: ["generic"] } } : { dieBeforeInit: { [label]: ["boom before init"] } };
const quotaOn = (transport, label) =>
  transport === "acp" ? { promptFailByLabel: { [label]: ["quota"] } } : { promptFail: { [label]: ["quota"] } };
/** Turns a limited prompt takes: stream-json closes it and re-runs a new one. */
const RERUN = { acp: 1, "stream-json": 2 };
const ids = (option) => option.values.map((v) => v.id);
/**
 * What the option says about `pick`: its value, and whether it is listed. The
 * SDK's bridge declares its options after the identity, and ours goes out
 * again with them — the same words twice are one.
 */
const story = (h, from = 0, pick = "a2") =>
  h.shown().slice(from).map((o) => [o?.value, o !== null && ids(o).includes(pick)]).filter((e, i, all) => i === 0 || !same(e, all[i - 1]));
/** A refused `a2`: named once with itself listed, then `auto` without it. */
const REFUSED = [["a2", true], ["auto", false]];

// ---------------------------------------------------------------------------
// W1. Nothing outside
// ---------------------------------------------------------------------------

scenario("W1", async () => {
  const files = Object.fromEntries(["app.tsx", "src/AgyAccountStatus.tsx", "dist/app.js"].map((f) => [f, source(`./${f}`)]));
  const GONE = ["composer.customize", "account-pill", "experimental_threadContextSegment", "agy-account-segment", "experimental_threadContextCardRow", "agy-account-card"];
  const found = Object.entries(files).flatMap(([name, body]) => GONE.filter((w) => body.includes(w)).map((w) => `${name}: ${w}`));
  check("W1.1/no-outside-slots", found.length === 0, found);
  const ui = files["src/AgyAccountStatus.tsx"];
  const parts = ["AgyAccountComposerAction", "AgyAccountCardRow", "AgyAccountSegment", "AgyAccountSegmentDetails", "useAgySegmentVisible"];
  check("W1.2/components-gone", parts.every((p) => !ui.includes(p) && !files["app.tsx"].includes(p)));
  const code = ui.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
  const declared = [
    ...[...code.matchAll(/import\s*\{([^}]*)\}/gu)].flatMap((m) => m[1].split(",")).map((n) => n.trim().replace(/^type\s+/u, "").split(/\s+as\s+/u).at(-1)).filter(Boolean),
    ...[...code.matchAll(/^(?:function|const|interface|type)\s+(\w+)/gmu)].map((m) => m[1]),
  ];
  const idle = declared.filter((name) => [...code.matchAll(new RegExp(`\\b${name}\\b`, "gu"))].length < 2);
  check("W1.2/nothing-unused", declared.length > 20 && idle.length === 0, idle);
  const app = files["dist/app.js"];
  check("W1.3/what-stays", ["experimental_providerIcon", "experimental_threadInfoRow", "agy-account-info", "settingsSection", "agy-safety"].every((w) => app.includes(w)) && !app.includes("node:"));
  // The bundle takes everything it shares with bb from this global.
  const anything = new Proxy(function stub() {}, { get: (_t, key) => (key === Symbol.toPrimitive ? () => "" : anything), apply: () => anything });
  globalThis.__bbPluginRuntime = new Proxy({}, {
    get: (_t, key) => (key === "pluginSdkApp" ? new Proxy({}, { get: (_s, name) => (name === "definePluginApp" ? (setup) => setup : anything), has: () => true }) : anything),
  });
  const calls = [];
  const record = (path) => new Proxy(function slot() {}, {
    get: (_t, key) => record([...path, String(key)]),
    apply: (_t, _this, [spec]) => { calls.push([path.join("."), spec?.id ?? spec?.providerId]); },
  });
  const setup = (await import(new URL("./dist/app.js", import.meta.url).href)).default;
  setup(record([]));
  check("W1.4/three-registrations", same(calls, [["slots.experimental_providerIcon", "agy"], ["slots.experimental_threadInfoRow", "agy-account-info"], ["slots.settingsSection", "agy-safety"]]), calls);
});

// ---------------------------------------------------------------------------
// W2. model/list
// ---------------------------------------------------------------------------

const optionOf = (model) => (model.sessionOptions?.length === 1 ? model.sessionOptions[0] : null);
const byId = (models) => Object.fromEntries(models.map((m) => [m.id, optionOf(m)]));
/** Both transports' catalogs, told the same model ids. */
const listing = (transport, byLabel) => ({
  files: catalog(byLabel),
  control: { models: [...new Set(Object.values(byLabel).flat())] },
  transport,
});

for (const transport of TRANSPORTS) {
  scenario(`W2-${transport}`, async () => {
    const all = ["gemini-3-pro", "claude-opus-5"];
    {
      const h = await openBridge({ tag: `W2.1-${transport}`, ...listing(transport, { a1: all, a2: all }) });
      const models = await h.models();
      const got = models.map(optionOf);
      check(`W2.1/${transport}-one-option-each`, models.length === 2 && got.every((o) => o !== null && wellFormed(o) && o.value === "auto" && same(ids(o), ["auto", "a1", "a2"])), models);
      check(`W2.3/${transport}-one-candidate`, got.every((o) => o.label === "Аккаунт · auto → a1" && o.values[0].description === "Пул по приоритету · Gemini → a1 · Claude/3P → a1"), got);
      await h.close();
    }
    {
      const labels = ["a1", "a2", "a3", "a4", "a5"];
      const h = await openBridge({
        tag: `W2.2-${transport}`,
        labels,
        ledger: { accounts: { a1: entry("a1"), a2: entry("a2", cooledGroup("3p", 2 * HOUR)), a3: entry("a3", parked()), a4: entry("a4", { priority: 0 }), a5: entry("a5", { install: "missing" }) } },
        ...listing(transport, { a1: ["gemini-3-pro"], a2: all, a3: all, a4: all, a5: all }),
      });
      const models = await h.models();
      const got = byId(models);
      check(`W2.2/${transport}-who-is-listed`, same(ids(got["gemini-3-pro"]), ["auto", "a1", "a2"]) && same(ids(got["claude-opus-5"]), ["auto", "a2"]), got);
      const cooling = got["claude-opus-5"].values[1].description;
      check(`W2.2/${transport}-cooled-with-its-reset`, /^a2 · Gemini: свободен · Claude\/3P: сброс (?:1ч 59м|2ч 0м)$/u.test(cooling), cooling);
      // W2.4: bb shows the first model's texts whatever model is chosen.
      const texts = new Set(models.map((m) => JSON.stringify([optionOf(m).label, optionOf(m).values[0]])));
      check(`W2.3/${transport}-two-candidates`, texts.size === 1 && got["gemini-3-pro"].label === "Аккаунт" && got["gemini-3-pro"].values[0].description === "Пул по приоритету · Gemini → a1 · Claude/3P → a2", [...texts]);
      check(`W2.4/${transport}-texts-hold-for-any-model`, texts.size === 1 && !models.some((m) => optionOf(m).label.includes("→")), [...texts]);
      await h.close();
    }
    {
      const h = await openBridge({
        tag: `W2.4-${transport}`,
        ...listing(transport, { a1: ["gemini-3-pro", "claude-opus-5"], a2: ["gemini-3-pro", "gemini-3-flash", "claude-opus-5"] }),
      });
      const got = Object.values(byId(await h.models()));
      check(`W2.4/${transport}-split-group-is-left-out`, got.length === 3 && got.every((o) => o.label === "Аккаунт" && o.values[0].description === "Пул по приоритету · Claude/3P → a1"), got);
      await h.close();
    }
    {
      const h = await openBridge({ tag: `W2.3-none-${transport}`, ledger: pool({ a1: parked(), a2: parked() }), ...listing(transport, { a1: all, a2: all }) });
      const got = (await h.models()).map(optionOf);
      check(`W2.3/${transport}-no-candidate`, got.length > 0 && got.every((o) => o.label === "Аккаунт" && same(o.values, [{ id: "auto", label: "auto", description: "Пул по приоритету" }])), got);
      await h.close();
    }
  });

  scenario(`W2.5-${transport}`, async () => {
    const none = (models) => models.length > 0 && models.every((m) => !("sessionOptions" in m));
    const cases = {
      relay: { labels: [], env: { AGY_CLIPROXY: "1", AGY_CLIPROXY_URL: "http://127.0.0.1:9", AGY_CLIPROXY_API_KEY: "relay-test-key" } },
      "empty-pool": { labels: [] },
      "accounts-off": { env: { AGY_ACCOUNTS: "0", AGY_CLIPROXY: "0" } },
    };
    for (const [name, opts] of Object.entries(cases)) {
      const h = await openBridge({ tag: `W2.5-${transport}-${name}`, transport, ...opts });
      const models = await h.models();
      check(`W2.5/${transport}-${name}`, none(models), models);
      await h.close();
      delete process.env.AGY_ACCOUNTS;
    }
    // Relative paths of a bridge without a directory must not land in the repo.
    process.chdir(trackedMkdtemp(join(tmpdir(), "agy-plug641-cwd-")));
    const h = await openBridge({ tag: `W2.5-${transport}-no-dir`, transport, dataDir: "" });
    const models = await h.models();
    check(`W2.5/${transport}-no-data-dir`, none(models), models);
    await h.close();
  });

  scenario(`W2.6-${transport}`, async () => {
    const all = ["gemini-3-pro", "claude-opus-5"];
    const h = await openBridge({ tag: `W2.6-${transport}`, ...listing(transport, { a1: all, a2: all }) });
    await h.models();
    // Pins of the old format: any reader but a read-only one moves them out.
    h.setLedger({ ...pool({ a1: cooled(2 * HOUR) }), conversations: { "conv-legacy": "a1" } });
    if (existsSync(join(h.root, "conversations-state.json"))) unlinkSync(join(h.root, "conversations-state.json"));
    const snapshot = () =>
      Object.fromEntries(readdirSync(h.root).filter((n) => n.endsWith(".json") && n !== "control.json").sort().map((n) => [n, [statSync(join(h.root, n)).ino, readFileSync(join(h.root, n), "utf8")]]));
    const before = snapshot();
    const runs = h.execs();
    const got = (await h.models()).map(optionOf);
    check(`W2.6/${transport}-fresh-option`, got.every((o) => o.label === "Аккаунт · auto → a2" && o.values.find((v) => v.id === "a1").description.includes("сброс")), got);
    check(`W2.6/${transport}-no-children`, h.execs() === runs, [runs, h.execs()]);
    check(`W2.6/${transport}-not-one-write`, same(snapshot(), before), Object.keys(snapshot()));
    const cached = readdirSync(h.root).filter((n) => n.endsWith(".json") && readFileSync(join(h.root, n), "utf8").includes("sessionOptions"));
    check(`W2.6/${transport}-not-cached`, cached.length === 0, cached);
    await h.close();
  });
}

scenario("W2.7", async () => {
  // Nobody can say what models there are: one honest default is served.
  const h = await openBridge({ tag: "W2.7", control: { exitOnInit: true, modelsFailByLabel: { a1: true, a2: true }, modelsOut: "\n" }, env: { AGY_PATH: "/bin/false" } });
  const models = await h.models();
  check("W2.7/fallback-has-the-option", same(models.map((m) => m.id), ["gemini-3.8-flash"]) && wellFormed(optionOf(models[0])), models);
  await h.close();
  for (const transport of TRANSPORTS) {
    const b = await openBridge({ tag: `W2.7-broken-${transport}`, ledger: "{broken", ...listing(transport, { a1: ["gemini-3-pro"], a2: ["gemini-3-pro"] }) });
    const got = await b.models();
    check(`W2.7/${transport}-broken-ledger`, got.length === 1 && wellFormed(optionOf(got[0])), got);
    await b.close();
  }
});

// ---------------------------------------------------------------------------
// W3. The thread's state
// ---------------------------------------------------------------------------

scenario("W3-pure", async () => {
  const now = 1_000_000;
  const rows = [poolRow("a1"), poolRow("a2"), poolRow("a3")];
  const build = (patch = {}, accounts = rows, extra = {}) => threadAccountOption({ state: stateOf(patch), accounts, nowMs: now, refused: null, ...extra });
  const moved = { accountLabel: "a2", previousAccountLabel: "a1", switchReason: "quota", switchedAtMs: 1 };
  const table = {
    waiting: [{ status: "waiting-preserve", waitUntilAtMs: now + 3 * MIN + 12_000, resetAtMs: now + 9 * HOUR }, "Аккаунт · a1 (ждёт сброса 3м 12с)"],
    parked: [{ ...moved, status: "parked" }, "Аккаунт · a2 (припаркован)"],
    cooling: [{ ...moved, status: "cooling", resetAtMs: now + 72 * MIN }, "Аккаунт · a2 (сброс 1ч 12м)"],
    deferred: [{ status: "deferred", resetAtMs: now + 72 * MIN }, "Аккаунт · a1 (сброс 1ч 12м)"],
    "moved-with-reset": [{ ...moved, previousResetAtMs: now + 72 * MIN }, "Аккаунт · a2 (← a1 · сброс 1ч 12м)"],
    moved: [moved, "Аккаунт · a2 (← a1)"],
    "moved-without-a-reason": [{ ...moved, switchReason: null }, "Аккаунт · a2 (← a1)"],
    active: [{}, "Аккаунт · a1"],
    "past-wait": [{ status: "waiting-preserve", waitUntilAtMs: now - 1 }, "Аккаунт · a1"],
    "past-cooling": [{ status: "cooling", resetAtMs: now }, "Аккаунт · a1"],
    "past-deferred": [{ ...moved, status: "deferred", resetAtMs: now - 5 }, "Аккаунт · a2 (← a1)"],
    "past-old-reset": [{ ...moved, previousResetAtMs: now - 5 }, "Аккаунт · a2 (← a1)"],
  };
  for (const [name, [patch, expected]] of Object.entries(table)) {
    const got = build(patch);
    check(`W3.2/${name}`, got.label === expected && wellFormed(got), `${got.label} !== ${expected}`);
  }
  const twins = build({ accountLabel: "alpha@example.com", previousAccountLabel: "alpha@example.org" }, [poolRow("alpha@example.com"), poolRow("alpha@example.org")]);
  const shortOf = (id) => twins.values.find((v) => v.id === id).label;
  check("W3.2/title-and-list-agree", twins.label === `Аккаунт · ${shortOf("alpha@example.com")} (← ${shortOf("alpha@example.org")})` && wellFormed(twins), twins);

  const cool = (label) => poolRow(label, { status: "cooling", geminiCooldownUntilMs: now + HOUR, selectedModelCooldownUntilMs: now + HOUR });
  const off = (label, status) => poolRow(label, { status });
  const plain = build({}, [poolRow("a1"), poolRow("a2"), cool("a3"), off("a4", "parked"), off("a5", "disabled"), off("a6", "unavailable"), off("a7", "unsupported")]);
  check("W3.3/free-only", same(ids(plain), ["auto", "a1", "a2"]) && plain.value === "auto" && plain.values[0].description === "Пул по приоритету", plain);
  const both = build({ preferredAccountLabel: "a2" }, [cool("a1"), cool("a2"), cool("a3")]);
  check("W3.3/current-and-picked-stay", same(ids(both), ["auto", "a1", "a2"]) && both.value === "a2" && both.values[1].description === "a1 · Gemini: сброс 1ч 0м · Claude/3P: свободен", both);
  for (const status of ["parked", "disabled", "unavailable"]) {
    const dead = build({ preferredAccountLabel: "a1" }, [off("a1", status), poolRow("a2")]);
    check(`W3.3/${status}-current-is-not-listed`, same(ids(dead), ["auto", "a2"]) && dead.value === "auto", dead);
  }
  check("W3.3/order", same(ids(build({}, [poolRow("b", { priority: 7 }), poolRow("a", { priority: 7 }), poolRow("c", { priority: 9 })])), ["auto", "c", "a", "b"]));
  const ghost = build({}, rows, { refused: "ghost", acknowledge: true });
  check("W5/unknown-pick-is-named-once", ghost.value === "ghost" && ids(ghost).includes("ghost") && wellFormed(ghost) && !ids(build({}, rows, { refused: "ghost" })).includes("ghost"), ghost);
  const own = build({}, rows, { refused: "a1" });
  check("W5/refused-current-leaves-the-list", !ids(own).includes("a1") && own.label === build({}, rows, { refused: "a1", acknowledge: true }).label, own);

  const sets = {
    "same-local-part": ["alpha@example.com", "alpha@example.org"],
    "same-18-letters": ["alpha.beta.gamma.delta@example.com", "alpha.beta.gamma.delta@example.org"],
    "thirty-letters": [`${"x".repeat(30)}@example.com`, "a1"],
    "tail-is-taken": ["alpha.beta.gamma.delta@example.com", "alpha.beta.gamma.delta@example.org", "alpha.beta.gamm~1"],
    "named-auto": ["auto", "auto@example.com", "a1"],
    "numbered-crowd": Array.from({ length: 12 }, (_, i) => `alpha.beta.gamma.delta@example.com.${i}`),
  };
  for (const [name, labels] of Object.entries(sets)) {
    const got = shortAccountLabels(labels);
    const names = [...got.values()];
    const back = shortAccountLabels([...labels].reverse());
    check(`W3.4/${name}`, got.size === labels.length && new Set([...names, "auto"]).size === labels.length + 1 && names.every((n) => n !== "" && [...n].length <= 18) && labels.every((l) => got.get(l) === back.get(l)), [...got]);
  }
  check("W3.4/plain-short-form", shortAccountLabels(["alpha@example.com", "a1"]).get("alpha@example.com") === "alpha");
  check("W3.4/account-called-auto-is-not-listed", same(ids(build({}, [poolRow("auto"), poolRow("a1")])), ["auto", "a1"]));

  const { menuPickOf, withoutMenuPick } = contract;
  check("W4.11/no-pick", [undefined, null, {}, { sessionOptions: null }, { sessionOptions: [] }, ...[5, "", false, null, {}].map((account) => ({ sessionOptions: { account } }))].every((o) => menuPickOf(o) === null) && menuPickOf({ sessionOptions: { account: "a2" } }) === "a2");
  const others = { model: "m", sessionOptions: { mode: "plan" } };
  check("W4.9/strip", same(withoutMenuPick({ model: "m", sessionOptions: { account: "a2" } }), { model: "m" }) && same(withoutMenuPick({ model: "m", sessionOptions: { account: 5, mode: "plan" } }), others) && withoutMenuPick(others) === others);
});

for (const transport of TRANSPORTS) {
  scenario(`W3.1-${transport}`, async () => {
    const h = await openBridge({ tag: `W3.1-${transport}`, transport });
    await h.start();
    await h.until(() => h.shown().length > 0, "first option");
    const line = h.timeline();
    const at = line.indexOf(KIND);
    check(`W3.1/${transport}-order`, at > line.indexOf("thread/identity") && line[at - 1] === "provider-agy/account-state" && (transport === "acp" || line.slice(0, at).includes("session.reset")), line);
    const first = h.shown()[0];
    check(`W3.1/${transport}-option`, first.value === "auto" && first.label === "Аккаунт · a1" && same(ids(first), ["auto", "a1", "a2"]), first);
    await h.close();
  });

  scenario(`W3.2-${transport}`, async () => {
    {
      const h = await openBridge({ tag: `W3.2-${transport}-moved`, transport });
      await h.start();
      await h.runTurn("first");
      h.setControl(quotaOn(transport, "a1"));
      await h.runTurn("second", {}, RERUN[transport]);
      const o = h.shown().at(-1);
      check(`W3.2/${transport}-moved`, /^Аккаунт · a2 \(← a1 · сброс 2ч (?:29|30)м\)$/u.test(o.label) && o.value === "auto" && same(ids(o), ["auto", "a2"]), o);
      await h.close();
    }
    {
      const h = await openBridge({ tag: `W3.2-${transport}-waiting`, transport, ledger: pool({ a2: cooled(9 * HOUR) }) });
      await h.start();
      await h.runTurn("first");
      h.setControl({ quotaMsg: "Quota exhausted; retry later. Resets in 5m0s.", ...quotaOn(transport, "a1") });
      h.turn("second");
      await h.until(() => h.shown().at(-1)?.label.includes("ждёт"), "waiting");
      check(`W3.2/${transport}-waiting`, /^Аккаунт · a1 \(ждёт сброса [45]м \d\dс\)$/u.test(h.shown().at(-1).label), h.shown().at(-1));
      await h.close();
    }
    {
      const h = await openBridge({ tag: `W3.2-${transport}-cooling`, transport, ledger: pool({ a2: cooled(9 * HOUR) }) });
      await h.start();
      h.setControl(quotaOn(transport, "a1"));
      await h.runTurn("first");
      await h.until(() => h.shown().at(-1)?.label.includes("сброс"), "cooling");
      const o = h.shown().at(-1);
      check(`W3.2/${transport}-cooling`, /^Аккаунт · a1 \(сброс 2ч (?:29|30)м\)$/u.test(o.label) && same(ids(o), ["auto", "a1"]), o);
      await h.close();
    }
  });

  scenario(`W3.5-${transport}`, async () => {
    // a3 is open for this model and shows the countdown of its other group.
    const labels = ["a1", "a2", "a3"];
    const ledger = (ms) => pool({ a3: { cooldownUntilMs: ms, quotaCooldowns: { "3p": ms } } }, labels);
    const until = Date.now() + 40 * MIN;
    const h = await openBridge({ tag: `W3.5-${transport}`, transport, labels, ledger: ledger(until) });
    await h.start();
    await h.runTurn("first");
    const count = h.shown().length;
    const text = h.shown().at(-1).values.at(-1).description;
    await sleep(1_200);
    await h.runTurn("second");
    check(`W3.5/${transport}-ticking-is-no-news`, h.shown().length === count && /сброс \d\dм \d\dс/u.test(text), [count, h.shown().length, text]);
    h.setLedger(ledger(until + 5 * MIN));
    await h.runTurn("third");
    check(`W3.5/${transport}-a-new-deadline-is`, h.shown().length === count + 1 && h.states().length <= 2, [count, h.shown().length]);
    await h.close();
  });
}

scenario("W3.6", async () => {
  const h = await openBridge({ tag: "W3.6", ledger: pool({ a2: cooled(4 * HOUR) }) });
  await h.start();
  h.setControl(quotaOn("acp", "a1"));
  await h.runTurn("first");
  await h.until(() => h.shown().at(-1)?.label.includes("сброс"), "cooling");
  const packets = h.packets().map((p) => p.map((d) => d.extensionKind ?? d.kind));
  const at = packets.findIndex((p) => p[0] === "provider.rateLimits" && p.length > 1);
  check("W3.6/packet-then-state-then-option", same(packets.slice(at, at + 3), [["provider.rateLimits", "provider.error", "turn.boundary"], ["provider-agy/account-state"], [KIND]]), packets.slice(at));
  await h.close();
});

scenario("W3.7", async () => {
  const h = await openBridge({ tag: "W3.7", transport: "stream-json", labels: ["a1"] });
  await h.start();
  await h.runTurn("first [[die]]");
  await sleep(200);
  h.setLedger(pool({ a1: cooledGroup("3p", 2 * HOUR) }, ["a1"]));
  h.setControl({ initDelayMs: 300 });
  const mark = h.messages.length;
  h.turn("second");
  await h.until(() => h.spawns().length === 2, "new process");
  // News for the menu while the new process has not said a word yet.
  h.turn("third", { pick: "a1" });
  await h.until(() => h.boundaries().length === 3, "both turns");
  const after = h.timeline(mark);
  check("W3.7/silent-until-reset", h.spawns().length === 2 && h.shown().at(-1).value === "a1" && after.includes("session.reset") && after.indexOf(KIND) > after.indexOf("session.reset"), after);
  await h.close();
});

const modeOf = (list) => list.find((o) => o.id === "mode");

scenario("W3.8", async () => {
  const h = await openBridge({ tag: "W3.8", control: { accountOption: true } });
  await h.start();
  await h.runTurn("first");
  const last = h.lists().at(-1);
  check("W3.8/merged", same(last.map((o) => o.id), ["mode", "account"]) && last[1].category === "account" && last[1].label === "Аккаунт · a1", h.lists());
  const mode = modeOf(last);
  const other = mode.values.find((v) => v.id !== mode.value).id;
  const count = h.lists().length;
  await h.runTurn("second", { sessionOptions: { mode: other } });
  check("W3.8/inner-change-comes-through", h.lists().length > count && modeOf(h.lists().at(-1)).value === other, h.lists().slice(count));
  check("W3.8/ours-is-always-there", h.lists().every((l) => l.filter((o) => o.id === "account").length === 1 && l.at(-1).category === "account"), h.lists());
  await h.close();
});

scenario("W3.9", async () => {
  const h = await openBridge({ tag: "W3.9" });
  await h.start();
  await h.runTurn("first");
  check("W3.9/mode-before", modeOf(h.lists().at(-1)) !== undefined, h.lists());
  h.setControl({ omitModes: true });
  const count = h.lists().length;
  await h.runTurn("second", { pick: "a2" });
  check("W3.9/no-old-mode-on-a2", h.lists().length > count && h.lists().slice(count).every((l) => modeOf(l) === undefined) && h.shown().at(-1).value === "a2", h.lists().slice(count));
  await h.close();
});

scenario("W3.10", async () => {
  const relay = { AGY_CLIPROXY: "1", AGY_CLIPROXY_URL: "http://127.0.0.1:9", AGY_CLIPROXY_API_KEY: "relay-test-key" };
  for (const [name, env] of [["direct", {}], ["relay", relay]]) {
    const h = await openBridge({ tag: `W3.10-${name}`, labels: [], env, control: { accountOption: true } });
    await h.start();
    await h.runTurn("first", { pick: "a2" });
    const s = h.states().at(-1);
    check(`W3.10/${name}-inner-untouched`, s.mode === name && h.lists().length === 1 && same(h.lists()[0].map((o) => [o.id, o.category]), [["account", "other"], ["mode", "mode"]]), [s, h.lists()]);
    check(`W3.10/${name}-pick-means-nothing`, h.states().every((x) => x.preferredAccountLabel === null), h.states());
    await h.close({ foreign: true });
  }
  for (const transport of TRANSPORTS) {
    const h = await openBridge({ tag: `W3.10-off-${transport}`, transport });
    await h.start();
    await h.runTurn("first");
    const count = h.lists().length;
    process.env.AGY_ACCOUNTS = "0";
    await h.runTurn("second");
    await h.runTurn("third");
    delete process.env.AGY_ACCOUNTS;
    const after = h.lists().slice(count);
    check(`W3.10/${transport}-pool-off-takes-it-back`, count > 0 && after.length === 1 && same(after[0].map((o) => o.id), transport === "acp" ? ["mode"] : []), after);
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// W4. A pick from the menu
// ---------------------------------------------------------------------------

const HISTORY = `BEGIN ${"слово ".repeat(700)}END-OF-MESSAGE`;

for (const transport of TRANSPORTS) {
  scenario(`W4.1-${transport}`, async () => {
    const h = await openBridge({ tag: `W4.1-${transport}`, transport });
    await h.start({ pick: "a2" });
    await h.runTurn("first");
    const s = h.states().at(-1);
    check(`W4.1/${transport}-starts-on-the-pick`, same(h.spawns(), ["a2"]) && s.accountLabel === "a2" && s.preferredAccountLabel === "a2" && s.previousAccountLabel === null && h.replaced().length === 0, [h.spawns(), s]);
    check(`W4.1/${transport}-value`, h.shown().every((o) => o.value === "a2") && h.shown()[0].label === "Аккаунт · a2", h.shown());
    const other = await h.answered(h.send("thread/start", { threadId: "thr_other", cwd: h.ws, options: h.options(), instructionMode: "append" }), "second thread");
    await h.until(() => h.spawns().length === 2, "second start");
    check(`W4.1/${transport}-only-its-own-thread`, other.error === undefined && h.spawns()[1] === "a1", h.spawns());
    h.send("thread/stop", { threadId: "thr_other", providerThreadId: other.result.providerThreadId, intent: "interrupt", activeTurnId: "turn-1" });
    await h.close();
  });

  scenario(`W4.2-${transport}`, async () => {
    const h = await openBridge({ tag: `W4.2-${transport}`, transport });
    await h.start();
    await h.runTurn("first");
    await h.runTurn(HISTORY, { pick: "a2" });
    const moved = h.prompts().slice(1);
    check(`W4.2/${transport}-one-start-whole-goal`, same(h.spawns(), ["a1", "a2"]) && moved.length === 1 && moved[0].home === "a2" && moved[0].text.includes(HANDOFF) && moved[0].text.includes(HISTORY), [h.spawns(), moved.length]);
    const s = h.states().at(-1);
    check(`W4.2/${transport}-one-replacement`, h.replaced().length === 1 && h.replaced()[0].contextLost === true && s.accountLabel === "a2" && s.switchReason === "manual", [h.replaced(), s]);
    const o = h.shown().at(-1);
    check(`W4.2/${transport}-option`, o.value === "a2" && o.label === "Аккаунт · a2 (← a1)", o);

    // W4.4: the account it is on is pinned in place.
    const count = h.shown().length;
    await h.runTurn("second", {});
    await h.runTurn("third", { pick: "auto" });
    // W4.3
    const auto = h.states().at(-1);
    check(`W4.3/${transport}-stays`, auto.accountLabel === "a2" && h.spawns().length === 2 && h.replaced().length === 1, auto);
    check(`W4.3/${transport}-newer-stamp`, auto.preferredAccountLabel === null && auto.preferredAccountUpdatedAtMs > s.preferredAccountUpdatedAtMs && h.record().preferredAccountLabel === null && h.record().preferredAccountUpdatedAtMs === auto.preferredAccountUpdatedAtMs, [auto, h.record()]);
    const since = h.shown().slice(count);
    check(`W4.3/${transport}-exactly-one-delta`, since.length === 1 && since[0].value === "auto" && since[0].values[0].id === "auto" && ids(since[0]).includes("a2"), since);
    await h.runTurn("fourth", { pick: "a2" });
    check(`W4.4/${transport}-pinned-in-place`, h.spawns().length === 2 && h.replaced().length === 1 && h.shown().at(-1).value === "a2" && h.prompts().at(-1).text.endsWith("fourth"), h.shown().at(-1));
    await h.close();
  });

  scenario(`W4.5-${transport}`, async () => {
    for (const [name, text] of [["keepalive", "[orchestrator:keepalive] ping"], ["compact", "/compact"]]) {
      for (const mode of ["each", "batch"]) {
        const menu = menuModel(mode);
        const h = await openBridge({ tag: `W4.5-${transport}-${name}-${mode}`, transport, menu });
        await h.start();
        await h.runTurn("first");
        menu.select("a2");
        const count = h.shown().length;
        await h.runTurn(text);
        check(`W4.5/${transport}-${name}-${mode}-waits`, same(h.spawns(), ["a1"]) && h.states().at(-1).accountLabel === "a1" && same(h.shown().slice(count).map((o) => o.value), ["a2"]) && h.record().preferredAccountLabel === "a2", h.shown().slice(count));
        await h.runTurn("ordinary");
        check(`W4.5/${transport}-${name}-${mode}-moves-next`, same(h.pickSent, [undefined, undefined, "a2", undefined]) && same(h.spawns(), ["a1", "a2"]) && h.prompts().at(-1).text.includes(HANDOFF) && h.shown().at(-1).value === "a2", [h.pickSent, h.spawns()]);
        await h.close();
      }
    }
  });
}

scenario("W4.6", async () => {
  {
    const h = await openBridge({ tag: "W4.6-acp", files: OWNED("a1", "fake-old-1") });
    await h.resume("fake-old-1", { pick: "a2" });
    check("W4.6/acp-resumes-on-the-pick", same(h.spawns(), ["a2"]) && h.shown().at(-1).value === "a2", [h.spawns(), h.shown()]);
    // The turn was put together before bb saw the outcome: same pick again.
    await h.runTurn("after resume", { pick: "a2" });
    check("W4.6/acp-first-turn-has-the-handoff", h.prompts().length === 1 && h.prompts()[0].home === "a2" && h.prompts()[0].text.includes(HANDOFF) && h.replaced().length === 1 && h.spawns().length === 1, h.prompts());
    await h.close();
  }
  {
    const h = await openBridge({ tag: "W4.6-stream", transport: "stream-json", files: OWNED("a1", "conv-old") });
    await h.resume("conv-old", { pick: "a2" });
    check("W4.6/stream-resumes-on-the-owner", same(h.spawns(), ["a1"]) && h.states().at(-1).accountLabel === "a1" && h.shown().at(-1).value === "a2", h.shown());
    await h.runTurn("after resume", { pick: "a2" });
    check("W4.6/stream-first-turn-moves", same(h.spawns(), ["a1", "a2"]) && h.prompts()[0].home === "a2" && h.prompts()[0].text.includes(HANDOFF), h.prompts());
    await h.close();
  }
});

scenario("W4.7", async () => {
  const labels = ["a1", "a2", "a3"];
  const h = await openBridge({ tag: "W4.7", labels });
  await h.start();
  h.turn("one [[hold]]");
  await h.until(() => h.prompts().length === 1, "held");
  h.turn("two", { pick: "a2" });
  h.turn("three", { pick: "a3" });
  await sleep(100);
  check("W4.7/told-while-queued", same(h.shown().slice(-2).map((o) => o.value), ["a2", "a3"]), h.shown().map((o) => o.value));
  h.release();
  await h.until(() => h.boundaries().length === 3, "all turns");
  await sleep(100);
  await h.runTurn("four");
  check("W4.7/both-go-to-a3", same(h.prompts().map((p) => p.home), ["a1", "a3", "a3", "a3"]) && same(h.spawns(), ["a1", "a3"]) && h.replaced().length === 1, [h.prompts().map((p) => p.home), h.spawns()]);
  check("W4.7/a3-stays-picked", h.shown().at(-1).value === "a3" && h.states().at(-1).preferredAccountLabel === "a3", h.shown().at(-1));
  await h.close();
});

/** A newer pick made while the older one is still being carried out. */
scenario("W4.7-under-way", async () => {
  for (const transport of TRANSPORTS) {
    const labels = ["a1", "a2", "a3"];
    const h = await openBridge({ tag: `W4.7-under-way-${transport}`, transport, labels });
    await h.start();
    await h.runTurn("one");
    h.setControl(transport === "acp" ? { startDelayMsByLabel: { a2: 700 } } : { initDelayMs: 700 });
    h.turn("two", { pick: "a2" });
    await h.until(() => h.spawns().length === 2, "moving to a2");
    h.turn("three", { pick: "a3" });
    await h.until(() => h.boundaries().length === 3, "all turns");
    await sleep(100);
    await h.runTurn("four");
    check(`W4.7/${transport}-newer-pick-survives-the-move`, h.prompts().at(-1).home === "a3" && h.states().at(-1).preferredAccountLabel === "a3" && h.shown().at(-1).value === "a3", [h.prompts().map((p) => p.home), h.shown().at(-1)]);
    await h.close();
  }
});

scenario("W4.8", async () => {
  // A bridge restarted under a live thread: the first it hears is a turn.
  const files = { ...OWNED("a1", "fake-old-1") };
  const h = await openBridge({ tag: "W4.8", files });
  writeJson(join(h.root, "threads-state.json"), { threads: { [T]: { cwd: h.ws, providerThreadId: "fake-old-1", atMs: Date.now() } } });
  await h.runTurn("rebuilt", { pick: "a2" });
  check("W4.8/applied-once", h.spawns().filter((l) => l === "a2").length === 1 && h.prompts().length === 1 && h.prompts()[0].home === "a2" && h.prompts()[0].text.includes("rebuilt") && h.shown().at(-1).value === "a2", [h.spawns(), h.prompts()]);
  await h.runTurn("next");
  check("W4.8/nothing-left-over", h.spawns().filter((l) => l === "a2").length === 1 && h.states().at(-1).accountLabel === "a2", h.spawns());
  await h.close();
});

scenario("W4.9", async () => {
  const seen = (h, from) => h.inner.slice(from).map((m) => [m.method, m.params.options.sessionOptions]);
  const h = await openBridge({ tag: "W4.9" });
  await h.start({ pick: "a1", sessionOptions: { mode: "default" } });
  await h.runTurn("first", { pick: "a1", sessionOptions: { mode: "default" } });
  h.turn("held [[hold]]", { pick: "a1" });
  await h.until(() => h.prompts().length === 2, "held");
  const { input, clientRequestId, ...rest } = h.turnParams("steer", { pick: "a1", sessionOptions: { mode: "default" } });
  h.send("turn/steer", { ...rest, input, clientRequestId, expectedTurnId: "turn-1" });
  h.release();
  await sleep(600);
  const first = seen(h, 0);
  check("W4.9/start-turn-steer", ["thread/start", "turn/start", "turn/steer"].every((m) => first.some(([method, o]) => method === m && same(o, { mode: "default" }))), first);
  check("W4.9/nothing-left-is-no-object", first.some(([method, o]) => method === "turn/start" && o === undefined) && !first.some(([, o]) => o !== undefined && Object.keys(o).length === 0), first);
  const from = h.inner.length;
  await h.runTurn("move", { pick: "a2", sessionOptions: { mode: "default" } });
  const rotation = seen(h, from);
  check("W4.9/rotation", rotation.some(([m, o]) => m === "thread/start" && same(o, { mode: "default" })) && h.spawns().at(-1) === "a2", rotation);
  await h.close();
  const r = await openBridge({ tag: "W4.9-resume", files: OWNED("a1", "fake-old-1") });
  await r.resume("fake-old-1", { pick: "a1", sessionOptions: { mode: "default" } });
  check("W4.9/resume", seen(r, 0).some(([m, o]) => m === "thread/resume" && same(o, { mode: "default" })), seen(r, 0));
  await r.close();
});

scenario("W4.10", async () => {
  for (const transport of TRANSPORTS) {
    const h = await openBridge({ tag: `W4.10-${transport}`, transport });
    await h.start();
    const from = h.inner.length;
    const id = h.send("thread/fork", { threadId: "thr_fork", cwd: h.ws, sourceProviderThreadId: h.pid(), options: h.options({ pick: "a2", sessionOptions: { mode: "default" } }) });
    await sleep(150);
    if (transport === "acp") {
      const fork = h.inner.slice(from).find((m) => m.method === "thread/fork");
      check("W4.10/acp-only-strips", same(fork?.params.options.sessionOptions, { mode: "default" }), h.inner.slice(from));
    } else {
      check("W4.10/stream-method-not-found", h.reply(id)?.error?.code === -32601, h.reply(id));
    }
    await h.close();
  }
});

scenario("W4.11", async () => {
  for (const transport of TRANSPORTS) {
    const h = await openBridge({ tag: `W4.11-${transport}`, transport });
    const started = await h.start({ pick: 5 });
    await h.runTurn("first", { pick: "" });
    await h.runTurn("second", { pick: 7 });
    check(`W4.11/${transport}`, started.error === undefined && h.boundaries().every((b) => b.status === "completed") && same(h.spawns(), ["a1"]) && h.states().every((s) => s.preferredAccountLabel === null && s.preferredAccountUpdatedAtMs === null) && h.shown().every((o) => o.value === "auto"), [started, h.states()]);
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// W5. bb lets go of the pick
// ---------------------------------------------------------------------------

for (const mode of ["each", "batch"]) {
  scenario(`W5.1-${mode}`, async () => {
    for (const transport of TRANSPORTS) {
      const labels = ["a1", "a2", "a3"];
      const menu = menuModel(mode);
      const h = await openBridge({ tag: `W5.1-${transport}-${mode}`, transport, labels, menu });
      await h.start();
      await h.runTurn("first");
      menu.select("a2");
      await h.runTurn("move");
      await h.runTurn("on a2");
      check(`W5.1/${transport}-${mode}-settled-by-its-value`, same(h.pickSent, [undefined, undefined, "a2", undefined]) && h.shown().at(-1).value === "a2", h.pickSent);
      h.setLedger(pool({ a1: cooled(5 * HOUR) }, labels));
      h.setControl(quotaOn(transport, "a2"));
      await h.runTurn("limit", {}, RERUN[transport]);
      const s = h.states().at(-1);
      check(`W5.1/${transport}-${mode}-moved-on`, s.accountLabel === "a3" && s.preferredAccountLabel === null && h.shown().at(-1).value === "auto", [s, h.shown().at(-1)]);
      // a2 is open again: nothing may pull the thread back.
      h.setLedger(pool({}, labels));
      for (let i = 0; i < 3; i += 1) await h.runTurn(`later ${i}`);
      check(`W5.1/${transport}-${mode}-never-back`, h.states().at(-1).accountLabel === "a3" && same(h.spawns(), ["a1", "a2", "a3"]) && h.pickSent.slice(3).every((p) => p === undefined) && h.shown().at(-1).value === "auto", [h.spawns(), h.pickSent]);
      await h.close();
    }
  });
}

const REFUSALS = {
  cooled: { ledger: () => pool({ a2: cooled(2 * HOUR) }) },
  parked: { ledger: () => pool({ a2: parked() }) },
  model: { files: () => catalog({ a1: ["fake-model"], a2: ["other"] }), acpOnly: true },
  unknown: { pick: "ghost" },
};

for (const transport of TRANSPORTS) {
  for (const mode of ["each", "batch", "value"]) {
    // W5.6 is `value`: a server that looks at nothing but the value.
    scenario(`W5.2-${transport}-${mode}`, async () => {
      const id = `${mode === "value" ? "W5.6" : transport === "acp" ? "W5.2" : "W5.4"}/${transport}-${mode}`;
      for (const [name, spec] of Object.entries(REFUSALS)) {
        if (spec.acpOnly && transport !== "acp") continue;
        const pick = spec.pick ?? "a2";
        const expected = [[pick, true], ["auto", false]];
        const opts = { transport, ledger: spec.ledger?.() ?? pool(), files: spec.files?.() ?? {} };
        {
          const menu = menuModel(mode);
          menu.select(pick);
          const h = await openBridge({ tag: `${id}-${name}-start`.replace("/", "-"), menu, ...opts });
          await h.start();
          await h.until(() => h.shown().length >= 2, "both deltas");
          check(`${id}-${name}-start`, same(story(h, 0, pick), expected) && h.states().at(-1).accountLabel === "a1" && h.shown()[0].label === h.shown()[1].label, h.shown());
          await h.runTurn("next");
          check(`${id}-${name}-start-let-go`, same(h.pickSent, [pick, undefined]) && same(h.spawns(), ["a1"]) && h.shown().at(-1).value === "auto", h.pickSent);
          await h.close();
        }
        {
          const menu = menuModel(mode);
          const h = await openBridge({ tag: `${id}-${name}-turn`.replace("/", "-"), menu, ...opts });
          await h.start();
          await h.runTurn("first");
          const count = h.shown().length;
          const mark = h.messages.length;
          // The menu of a moment ago still offered it.
          await h.runTurn("picked", { pick });
          menu.select(pick);
          menu.feed(h.lists().at(-2));
          menu.feed(h.lists().at(-1));
          check(`${id}-${name}-turn`, same(story(h, count, pick), expected) && same(h.spawns(), ["a1"]) && h.replaced().length === 0, h.shown().slice(count));
          const line = h.timeline(mark);
          check(`${id}-${name}-turn-told-before-it-runs`, line.lastIndexOf(KIND) < line.indexOf("turn.open"), line);
          await h.runTurn("next");
          check(`${id}-${name}-turn-let-go`, h.pickSent.at(-1) === undefined && h.states().at(-1).accountLabel === "a1", h.pickSent);
          await h.close();
        }
      }
    });
  }

  scenario(`W5.3-${transport}`, async () => {
    for (const mode of ["each", "batch"]) {
      const id = `${transport === "acp" ? "W5.3" : "W5.4"}/${transport}-${mode}`;
      const menu = menuModel(mode);
      const h = await openBridge({ tag: `${id}-turn`.replace("/", "-"), transport, menu });
      await h.start();
      await h.runTurn("first");
      menu.select("a2");
      h.setControl(failOnce(transport, "a2"));
      const count = h.shown().length;
      await h.runTurn("move");
      // Stream-json closes the turn and tells with the next child's session.
      await h.runTurn("next");
      await h.runTurn("after");
      const s = h.states().at(-1);
      check(`${id}-dead-pick-on-a-turn`, same(story(h, count).slice(0, 2), REFUSED) && s.accountLabel === "a1" && s.preferredAccountLabel === null, [h.shown().slice(count), s]);
      check(`${id}-dead-pick-is-tried-once`, h.spawns().filter((l) => l === "a2").length === 1 && h.pickSent.at(-1) === undefined && h.boundaries().at(-1).status === "completed", [h.spawns(), h.pickSent]);
      await h.close();
    }
  });
}

scenario("W5.3-resume", async () => {
  for (const mode of ["each", "batch"]) {
    const menu = menuModel(mode);
    menu.select("a2");
    const h = await openBridge({ tag: `W5.3-resume-${mode}`, menu, files: OWNED("a1", "fake-old-1"), control: failOnce("acp", "a2") });
    await h.resume("fake-old-1");
    await h.until(() => h.shown().length >= 2, "both deltas");
    check(`W5.3/${mode}-told-after-the-resume`, same(story(h), REFUSED), h.shown());
    // The turn was put together before bb saw that: the same pick again.
    await h.runTurn("after resume", { pick: "a2" });
    const s = h.states().at(-1);
    check(`W5.3/${mode}-conversation-survives`, h.pid() === "fake-old-1" && s.accountLabel === "a1" && h.replaced().length === 0 && !h.prompts()[0].text.includes(HANDOFF) && h.spawns().filter((l) => l === "a2").length <= 1, [h.pid(), h.spawns(), s]);
    await h.runTurn("next");
    check(`W5.3/${mode}-let-go`, h.pickSent.at(-1) === undefined && h.states().at(-1).accountLabel === "a1", h.pickSent);
    await h.close();
  }
});

scenario("W5.4-quota", async () => {
  // a2 dies of its quota before `init`: the retry goes on without it.
  const h = await openBridge({ tag: "W5.4-quota", transport: "stream-json", control: { dieBeforeInit: { a2: ["quota"] } } });
  await h.start();
  await h.runTurn("first");
  const count = h.shown().length;
  h.turn("move", { pick: "a2" });
  await h.until(() => h.boundaries().filter((b) => b.status === "completed").length === 2, "re-run");
  await sleep(100);
  check("W5.4/quota-before-init", same(story(h, count).slice(0, 2), REFUSED) && h.spawns().filter((l) => l === "a2").length === 1 && h.states().at(-1).accountLabel === "a1", [h.shown().slice(count), h.spawns()]);
  await h.close();
});

for (const transport of TRANSPORTS) {
  scenario(`W5.5-${transport}`, async () => {
    const h = await openBridge({ tag: `W5.5-${transport}`, transport, control: failOnce(transport, "a2") });
    await h.start();
    await h.runTurn("first");
    const told = [];
    for (let i = 0; i < 6; i += 1) {
      const count = h.shown().length;
      await h.runTurn(`stubborn ${i}`, { pick: "a2" });
      told.push(story(h, count));
    }
    // On stream-json the dead child leaves no session to tell it in.
    const heard = transport === "acp" ? told : told.slice(1);
    check(`W5.5/${transport}-one-attempt`, h.spawns().filter((l) => l === "a2").length === 1 && h.states().at(-1).accountLabel === "a1", h.spawns());
    check(`W5.5/${transport}-told-every-time`, heard.every((t) => same(t, REFUSED)), told);
    // W5.7: a request without the field proves bb has let go.
    await h.runTurn("without");
    if (transport === "acp") h.setLedger(pool());
    await h.runTurn("without again");
    check(`W5.7/${transport}-listed-again`, ids(h.shown().at(-1)).includes("a2") && h.shown().at(-1).value === "auto", h.shown().at(-1));
    await h.runTurn("new wish", { pick: "a2" });
    check(`W5.7/${transport}-new-pick-is-new`, h.states().at(-1).accountLabel === "a2" && h.shown().at(-1).value === "a2" && h.prompts().at(-1).home === "a2", h.states().at(-1));
    await h.close();
  });
}

scenario("W5.8", async () => {
  const h = await openBridge({ tag: "W5.8", control: { startDelayMsByLabel: { a2: 700 }, ...failOnce("acp", "a2") } });
  await h.start();
  await h.runTurn("first");
  const count = h.shown().length;
  const mark = h.messages.length;
  h.turn("move", { pick: "a2" });
  await h.until(() => h.spawns().includes("a2"), "a2 is starting");
  await sleep(300);
  check("W5.8/silent-until-the-outcome", h.shown().length === count, h.shown().slice(count));
  await h.until(() => h.boundaries().length === 2, "ran elsewhere");
  await sleep(60);
  const line = h.timeline(mark);
  check("W5.8/told-with-the-new-session", same(story(h, count).slice(0, 2), REFUSED) && line.indexOf(KIND) > line.indexOf("thread/identity"), line);
  await h.close();
});

// ---------------------------------------------------------------------------
// W6. dist/server.js
// ---------------------------------------------------------------------------

scenario("W6", async () => {
  const names = ["pendingNewThreadByProject", "newThreadSelections", "thread.created", "NEW_THREAD_CHOICE_TTL_MS", "no-project"];
  const left = ["server.ts", "src/account-status-contract.ts"].flatMap((f) => names.filter((n) => source(`./${f}`).includes(n)).map((n) => `${f}: ${n}`));
  check("W6.1/source", left.length === 0, left);
  const events = [];
  const calls = [];
  const noop = () => {};
  let provider;
  let handlers;
  let accepts;
  const threads = { mine: { providerId: "agy", environment: { hostId: "h1" } }, codex: { providerId: "codex", environment: { hostId: "h1" } } };
  await (await import(new URL("./dist/server.js", import.meta.url).href)).default({
    settings: { define: noop },
    agents: { configure: noop },
    providers: { register: (p) => { provider = p; } },
    log: { warn: noop, info: noop, error: noop, debug: noop },
    hosts: {
      experimental_client: () => ({
        call: async (method, input, options) => {
          calls.push({ method, input, options });
          return method === "accountStatus"
            ? { ...contract.emptyHostAccountStatus(1), poolConfigured: true, accounts: [poolRow("a1"), poolRow("a2")] }
            : { ok: true, reason: null, preferredAccountLabel: input.accountLabel ?? null, preferredAccountUpdatedAtMs: 777 };
        },
      }),
    },
    rpc: { register: (c, h) => { accepts = c; handlers = h; }, experimental_invalidate: noop },
    events: { on: (name) => events.push(name) },
    onDispose: noop,
    sdk: {
      threads: { get: async ({ threadId }) => { if (threads[threadId] === undefined) throw new Error("gone"); return threads[threadId]; }, defaultExecutionOptions: async () => ({ model: "gemini-3-pro" }) },
      environments: { get: async () => ({ hostId: "h2" }) },
      hosts: { list: async () => [{ id: "h1", type: "persistent", status: "connected" }] },
    },
  });
  check("W6.1/no-creation-hook", same(events.sort(), ["thread.active", "thread.failed", "thread.idle", "turn.failed"]), events);
  const context = { experimental_signal: new AbortController().signal, experimental_caller: { kind: "client" } };
  const place = { hostId: null, environmentId: null };
  const options = (threadId) => provider.deriveProviderOptions({ threadId, projectId: "p1", model: "m", permissionMode: "full", settings: {} });
  check("W6.3/new-thread-carries-nothing", !Object.keys(options("fresh")).some((k) => k.startsWith("preferredAccount")), options("fresh"));
  const picked = await handlers.selectAccount({ threadId: "mine", ...place, accountLabel: "a2" }, context);
  check("W6.2/select", picked.ok && calls.at(-1).options.hostId === "h1" && options("mine").preferredAccountLabel === "a2" && options("mine").preferredAccountUpdatedAtMs === 777, [picked, options("mine")]);
  const status = await handlers.accountStatus({ threadId: "mine", model: null, ...place }, context);
  check("W6.2/status", status.isAgyThread && status.hostAvailable && status.preferredAccountLabel === "a2" && calls.at(-1).input.model === "gemini-3-pro", status);
  await handlers.skipPreserveWait({ threadId: "mine" }, context);
  check("W6.2/skip", calls.at(-1).method === "skipPreserveWait" && options("mine").preferredAccountLabel === null, options("mine"));
  check("W6.2/foreign", (await handlers.selectAccount({ threadId: "codex", ...place, accountLabel: "a2" }, context)).reason === "not-agy");
  const input = accepts.selectAccount.input;
  check("W6.2/thread-is-required", !input.safeParse({ threadId: null, ...place, accountLabel: "a2" }).success && input.safeParse({ threadId: "mine", ...place, accountLabel: null }).success);
});

// ---------------------------------------------------------------------------
// W7. The Info tab and the menu
// ---------------------------------------------------------------------------

scenario("W7", async () => {
  for (const transport of TRANSPORTS) {
    const labels = ["a1", "a2", "a3"];
    const pick = (h, accountLabel) => h.rpc("selectAccount", { threadId: T, accountLabel });
    const h = await openBridge({ tag: `W7-${transport}`, transport, labels });
    await h.start();
    await h.runTurn("first");
    await pick(h, "a2");
    await h.runTurn("second");
    check(`W7.1/${transport}-info-pick-is-shown`, h.states().at(-1).accountLabel === "a2" && h.shown().at(-1).value === "a2", h.shown().at(-1));
    await h.close();

    const w = await openBridge({ tag: `W7.2-${transport}`, transport, labels });
    await w.start();
    await w.runTurn("first");
    await pick(w, "a3");
    await w.runTurn("second", { pick: "a2" });
    check(`W7.2/${transport}-the-menu-wins`, w.states().at(-1).accountLabel === "a2" && same(w.spawns(), ["a1", "a2"]) && w.shown().at(-1).value === "a2", w.spawns());
    await pick(w, "a3");
    await w.runTurn("third", { pick: "a2" });
    await w.runTurn("fourth", { pick: "a2" });
    check(`W7.2/${transport}-a-repeat-does-not`, w.states().at(-1).accountLabel === "a3" && same(w.spawns(), ["a1", "a2", "a3"]) && w.shown().at(-1).value === "a3", [w.spawns(), w.shown().at(-1)]);
    await w.close();
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const worker = process.env.PLUG641_SCENARIO;
if (worker !== undefined) {
  try {
    await scenarios.find((s) => s.id === worker).run();
  } catch (error) {
    check(`${worker}/completed`, false, String(error?.stack ?? error).slice(0, 600));
  }
  process.stderr.write(`#RESULT ${JSON.stringify(checks)}\n`);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}

const only = process.env.PLUG641_ONLY?.split(",").map((s) => s.trim());
const chosen = scenarios.filter(({ id }) => only === undefined || only.some((o) => id === o || id.startsWith(`${o}.`) || id.startsWith(`${o}-`)));
const jobs = Number(process.env.PLUG641_JOBS) || Math.min(4, Math.max(2, availableParallelism()));
const startedAt = Date.now();
const results = [];
const queue = [...chosen];
async function runNext() {
  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
    const { id } = item;
    const t0 = Date.now();
    const { code, text } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        env: { ...process.env, PLUG641_SCENARIO: id },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let out = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { out += chunk; });
      const timer = setTimeout(() => child.kill("SIGTERM"), 150_000);
      child.on("close", (exit) => { clearTimeout(timer); resolve({ code: exit, text: out }); });
    });
    const line = text.split("\n").find((l) => l.startsWith("#RESULT "));
    const list = line === undefined ? [[`${id}/exited-with-a-result`, false]] : JSON.parse(line.slice(8));
    if (code !== 0 && list.every(([, ok]) => ok)) list.push([`${id}/exit-code`, false]);
    results.push(...list);
    say(`--- ${id} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${text.split("\n").filter((l) => /^(pass|FAIL| {2}\{|\S*Error)/u.test(l)).join("\n")}`);
  }
}
await Promise.all(Array.from({ length: jobs }, runNext));
const failed = results.filter(([, ok]) => !ok);
say(`\nPLUG-641 harness: ${results.length - failed.length}/${results.length} passed in ${((Date.now() - startedAt) / 1000).toFixed(0)}s (${chosen.length} scenarios, ${jobs} at once)`);
for (const [name] of failed) say(`  - FAILED ${name}`);
process.exit(failed.length > 0 || results.length === 0 ? 1 : 0);

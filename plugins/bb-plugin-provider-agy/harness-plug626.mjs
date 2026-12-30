/**
 * Acceptance harness for PLUG-626 (provider-agy account visibility, spec
 * provider-agy-acp §13, docs/specs/acceptance/PLUG-626.md, V1–V10):
 *   V1   live account state: extension.state deltas + thread-accounts-state.json
 *   V2   bridge restart, chains and no self-switch
 *   V3   `session/replaced` text on both transports
 *   V4   host RPC accountStatus: right directory, reads only, leaks nothing
 *   V6   pill/merge/format functions and dist/server.js on a fake `bb`
 *   V7   manual pick in an existing thread, host RPC writers
 *   V8   limits on the picked account
 *   V9   pick for a new thread
 *   V10  "don't wait"
 *
 * Strictly offline, synthetic labels only. Every scenario runs in a process
 * of its own (env, stdout and module state are process-wide), a few at once.
 * Usage: node harness-plug626.mjs   (or PLUG626_ONLY=V1.3,V7 node …;
 * PLUG626_JOBS=<n> changes how many run at once)
 */
import { spawn } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000;
const FILE = "thread-accounts-state.json";
const T = "thr_demo";

const scenarios = [];
const scenario = (id, run) => scenarios.push({ id, run });

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok)]);
  say(`${ok ? "pass" : "FAIL"} ${name}${!ok && detail !== "" ? ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));

async function waitFor(pred, timeoutMs, label, recent = () => []) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(20);
  }
  for (const m of recent().slice(-12)) say(`  ${JSON.stringify(m).slice(0, 400)}`);
  throw new Error(`timeout waiting for: ${label}`);
}

const contract = await import(
  new URL("./src/account-status-contract.ts", import.meta.url).href
);
const { agyAccountStateSchema } = contract;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** a1 is always the pool's first choice, a2 the second, a3 the third. */
const PRIORITY = { a1: 30, a2: 20, a3: 10 };
const entry = (label, patch = {}) => ({
  cooldownUntilMs: 0,
  lastUsedMs: 0,
  lastError: null,
  priority: PRIORITY[label] ?? 5,
  ...patch,
});
const pool = (patches = {}, labels = ["a1", "a2"]) => ({
  accounts: Object.fromEntries(
    labels.map((l) => [l, entry(l, patches[l] ?? {})]),
  ),
});
const cooled = (ms) => ({
  cooldownUntilMs: Date.now() + ms,
  lastError: "Quota exhausted; retry later.",
});
const PERMANENT = 8_640_000_000_000_000;
const parked = (reason) => ({
  cooldownUntilMs: PERMANENT,
  parkedReason: reason,
  ineligibleAtMs: Date.now(),
  lastError: reason,
});
const INELIGIBLE_TEXT =
  "Your current account is not eligible for Antigravity, because it is not currently available in your location.";
const VERIFY_TEXT =
  "This account is not eligible for Antigravity. Verify your account to continue.";
const ineligible = () => ({
  cooldownUntilMs: Date.now() + 2 * HOUR,
  ineligibleAtMs: Date.now(),
  lastError: INELIGIBLE_TEXT,
});
const catalog = (byLabel, atMs = Date.now()) => ({
  accounts: Object.fromEntries(
    Object.entries(byLabel).map(([label, families]) => [
      label,
      {
        raw: families.map((id) => ({ id, displayName: id })),
        families,
        unsupported: {},
        atMs,
      },
    ]),
  ),
});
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

function makePool(dir, labels) {
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  }
}

/**
 * agy's stream-json dialect, scripted through the control file:
 * `dieBeforeInit` / `promptFail` hold per-label lists consumed one entry per
 * use ("quota", "ineligible", or a literal error text).
 */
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
if (argv.includes("models")) { process.stdout.write("fake-model\tFake Model\n"); process.exit(0); }
const text = (spec) => spec === "quota" ? (control().quotaMsg ?? process.env.AGY_FAKE_QUOTA_MSG)
  : spec === "ineligible" ? ${JSON.stringify(INELIGIBLE_TEXT)} : spec;
const resumed = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : null;
log({ spawn: true, resumed, at: Date.now() });
const early = take("dieBeforeInit");
if (early !== null) { process.stderr.write("error: " + text(early) + "\n"); await sleep(30); process.exit(1); }
const conversation = resumed ?? "conv-" + label + "-" + process.pid;
await sleep(control().initDelayMs ?? 0);
out({ event: "init", conversation_id: conversation, init: { model: "fake-model", cwd: process.cwd(), tools: [], permission_mode: "always-proceed" } });
const usage = { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 };
let step = 0;
const queue = []; let busy = false;
async function run(content) {
  log({ prompt: content });
  const scope = { conversation_id: conversation };
  const fail = async (error) => {
    out({ event: "result", result: { ...scope, status: "ERROR", response: "", num_turns: 1, error, usage } });
    await sleep(60); process.exit(1);
  };
  const c = control();
  if (content.trim() === "/compact" && c.compactMode === "fail") return fail("API error (attempt 1): INTERNAL (code 500): Internal error encountered.");
  const spec = content.startsWith("[compaction-handoff]") ? take("seedFail") : content.startsWith("[compaction-fallback]") ? take("summaryFail") : take("promptFail");
  if (spec !== null) return fail(text(spec));
  if (content.includes("[[hold]]")) {
    out({ event: "step_update", step_update: { ...scope, step_index: step, state: "ACTIVE", step_type: "agent_response", text_delta: "held " } });
    for (let i = 0; i < 1500 && !existsSync(process.env.AGY_FAKE_RELEASE); i += 1) await sleep(20);
  }
  const reply = c.reply?.[label] ?? "answer from " + label;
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

/** What makes the SDK's ACP bridge run its own compaction. */
const COMPACT_MENTION = {
  start: 0,
  end: 8,
  resource: { kind: "command", trigger: "/", name: "compact", source: "command", origin: "builtin", label: "/compact", argumentHint: null },
};

const distHost = new URL("./dist/host.js", import.meta.url).href;
let imports = 0;
const importHost = () => import(`${distHost}?plug626-${process.pid}-${++imports}`);

/** Words that name nobody; §13.8 bans them from `reason`. */
const ANONYMOUS = /this account|the session's account|another account|free sibling/u;
const ABSOLUTE_PATH = /(?:^|[\s"'(])\/[\w.-]+\//u;

async function openBridge(opts = {}) {
  const {
    tag,
    transport = "acp",
    labels = ["a1", "a2"],
    ledger = pool({}, labels),
    control = {},
    env = {},
    files = {},
    root = trackedMkdtemp(join(tmpdir(), "agy-plug626-")),
    restarted = false,
  } = opts;
  const ws = join(root, "ws");
  const transcriptPath = join(root, "transcript.ndjson");
  const controlPath = join(root, "control.json");
  if (!restarted) {
    mkdirSync(ws, { recursive: true });
    makePool(root, labels);
    writeJson(controlPath, control);
    writeJson(join(root, "accounts-state.json"), ledger);
    for (const [name, value] of Object.entries(files)) writeJson(join(root, name), value);
  }
  let script = fileURLToPath(new URL("./fake-agy-acp.mjs", import.meta.url));
  if (transport === "stream-json") {
    script = join(root, "fake-stream.mjs");
    writeFileSync(script, STREAM_FAKE);
  }
  const shim = join(root, "agy-bin");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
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

  const messages = [];
  const write = process.stdout.write.bind(process.stdout);
  let tail = "";
  process.stdout.write = (chunk) => {
    tail += chunk.toString();
    for (let nl = tail.indexOf("\n"); nl !== -1; nl = tail.indexOf("\n")) {
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      if (line.trim() !== "") messages.push(JSON.parse(line));
    }
    return true;
  };
  const mod = await importHost();
  const bridge = mod.experimental_providerBridge;
  bridge.start({ pluginId: "provider-agy", dataDir: root, tempDir: root });

  let nextId = 1;
  const send = (method, params) => {
    const id = nextId++;
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  if (transport === "stream-json") {
    send("initialize", { protocolVersion: 2, grammarVersions: [3, 3], client: { name: "plug626", version: "1" } });
  }
  const until = (pred, label, ms = 15_000) => waitFor(pred, ms, `${tag}: ${label}`, () => messages);
  const reply = (id) => messages.find((m) => m.id === id && m.method === undefined);
  const answered = async (id, label) => {
    await until(() => reply(id) !== undefined, label);
    return reply(id);
  };
  const of = (method, threadId) =>
    messages.filter((m) => m.method === method && m.params?.threadId === threadId);
  const packets = (threadId = T) => of("thread/delta", threadId).map((m) => m.params.deltas);
  const deltas = (threadId = T, kind = null) =>
    packets(threadId).flat().filter((d) => kind === null || d.kind === kind);
  // The SDK's own bridge sends `bb/session-options` through the same delta.
  const ours = (d) => d.kind === "extension.state" && d.extensionKind !== "bb/session-options";
  const states = (threadId = T) => deltas(threadId).filter(ours).map((d) => d.payload);
  const boundaries = (threadId = T) => deltas(threadId, "turn.boundary");
  const replaced = (threadId = T) => of("session/replaced", threadId).map((m) => m.params);
  /** Everything said about the thread, in wire order, one name per event. */
  const timeline = (threadId = T) =>
    messages
      .filter((m) => m.method !== undefined && m.params?.threadId === threadId)
      .flatMap((m) =>
        m.method === "thread/delta"
          ? m.params.deltas
              .filter((d) => d.kind !== "extension.state" || ours(d))
              .map((d) => ({ what: d.kind, value: d.payload ?? d }))
          : [{ what: m.method, value: m.params }],
      );
  const options = (extra = {}) => ({
    model: "fake-model",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
    ...extra,
  });
  const pid = (threadId) => of("thread/identity", threadId).at(-1)?.params.providerThreadId;
  const start = (threadId = T, extra = {}) =>
    answered(send("thread/start", { threadId, cwd: ws, options: options(extra), instructionMode: "append" }), "thread/start");
  const resume = (providerThreadId, threadId = T, extra = {}) =>
    answered(send("thread/resume", { threadId, cwd: ws, providerThreadId, options: options(extra), instructionMode: "append" }), "thread/resume");
  let creqs = 0;
  const turn = (text, threadId = T, extra = {}) => {
    const alphabet = "23456789abcdefghijkmnpqrstuvwxyz";
    creqs += 1;
    const n = creqs + 40;
    return send("turn/start", {
      threadId,
      providerThreadId: pid(threadId) ?? reply(1)?.result?.providerThreadId ?? "conv",
      clientRequestId: `creq_aaaaaaaa${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`,
      input: [text === "/compact" ? { type: "text", text, mentions: [COMPACT_MENTION] } : { type: "text", text }],
      options: options(extra),
    });
  };
  /** Send a turn and wait until `count` more boundaries (default 1) are out. */
  const runTurn = async (text, threadId = T, { count = 1, extra = {}, ms = 15_000 } = {}) => {
    const before = boundaries(threadId).length;
    turn(text, threadId, extra);
    await until(() => boundaries(threadId).length >= before + count, `turn ${text.slice(0, 30)}`, ms);
    await sleep(60);
    return boundaries(threadId).slice(before);
  };
  const transcript = () => {
    try {
      return readFileSync(transcriptPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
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
  const account = (label) => readJson(join(root, "accounts-state.json"))?.accounts?.[label];
  const record = (threadId = T) => readJson(join(root, FILE))?.threads?.[threadId] ?? null;
  const rpc = (method, input) => mod.default.handlers[method](input, { experimental_paths: { dataDir: root } });
  const close = async ({ keepCheck = true } = {}) => {
    try {
      // Not onClose(): the SDK's ACP bridge ends the process with it.
      for (const threadId of new Set(messages.map((m) => m.params?.threadId).filter(Boolean))) {
        send("thread/stop", { threadId, providerThreadId: pid(threadId) ?? "x", intent: "interrupt", activeTurnId: "turn-1" });
      }
    } catch {}
    await sleep(80);
    process.stdout.write = write;
    if (!keepCheck) return;
    const all = messages.filter((m) => m.method === "session/replaced").map((m) => m.params.reason);
    const bad = all.filter((r) => ANONYMOUS.test(r) || ABSOLUTE_PATH.test(r));
    check(`${tag}/V3.5-reasons-name-both-accounts`, bad.length === 0, bad);
    const payloads = messages.filter((m) => m.method === "thread/delta").flatMap((m) => m.params.deltas).filter(ours);
    check(
      `${tag}/deltas-match-schema`,
      payloads.every((d) => d.extensionKind === "provider-agy/account-state" && agyAccountStateSchema.safeParse(d.payload).success && Object.keys(d.payload).length === 14),
      payloads.find((d) => !agyAccountStateSchema.safeParse(d.payload).success),
    );
    const loops = payloads.filter((d) => d.payload.previousAccountLabel !== null && d.payload.previousAccountLabel === d.payload.accountLabel);
    check(`${tag}/no-self-switch`, loops.length === 0, loops);
  };
  return {
    root, ws, mod, bridge, messages, send, until, reply, answered, packets, deltas, states, boundaries, replaced,
    timeline, pid, start, resume, turn, runTurn, transcript, spawns, prompts, setControl, setLedger, account, record,
    rpc, close, release: () => writeFileSync(join(root, "release.flag"), ""), of,
  };
}

const noSwitch = (s) =>
  s.previousAccountLabel === null && s.previousResetAtMs === null && s.switchReason === null && s.switchedAtMs === null;
const TURN_TAIL = "so the conversation context does not carry over";
const COMPACT_TEXT =
  "agy could not compact this conversation; the thread continues on a fresh conversation that starts from the agent's own summary of the old one";
const resets = (ms) => ` (resets at ${new Date(ms).toISOString()})`;

// ---------------------------------------------------------------------------
// V1. Live state
// ---------------------------------------------------------------------------

scenario("V1.1", async () => {
  const h = await openBridge({ tag: "V1.1" });
  await h.start();
  await h.until(() => h.states().length > 0, "first state");
  const line = h.timeline().map((e) => e.what);
  check("V1.1/after-identity", line.indexOf("extension.state") > line.indexOf("thread/identity") && line.indexOf("thread/identity") !== -1, line);
  const s = h.states()[0];
  check("V1.1/active-on-a1", s.mode === "pool" && s.accountLabel === "a1" && s.status === "active" && noSwitch(s) && s.model === "fake-model", s);
  check("V1.1/same-record-on-disk", same(h.record(), s), h.record());
  await h.close();
});

scenario("V1.2", async () => {
  const h = await openBridge({ tag: "V1.2" });
  await h.start();
  await h.runTurn("first");
  h.setControl({ quotaMsg: "Quota exhausted; retry later. Resets in 1s.", promptFailByLabel: { a1: ["quota"] } });
  const before = Date.now();
  h.turn("second");
  await h.until(() => h.states().at(-1)?.status === "waiting-preserve", "waiting");
  const s = h.states().at(-1);
  check("V1.2/deadline-is-a-time", s.accountLabel === "a1" && s.waitUntilAtMs > before + 1_000 && s.waitUntilAtMs < before + 60_000 && noSwitch(s), s);
  await h.until(() => h.boundaries().length === 2, "replayed");
  await sleep(80);
  const end = h.states().at(-1);
  check("V1.2/active-again", end.status === "active" && end.waitUntilAtMs === null && end.accountLabel === "a1" && noSwitch(end) && h.replaced().length === 0, end);
  await h.close();
});

for (const transport of ["acp", "stream-json"]) {
  const id = transport === "acp" ? "V1.3" : "V1.9";
  scenario(id, async () => {
    const h = await openBridge({ tag: id, transport });
    await h.start();
    await h.runTurn("first");
    check(`${id}/start`, h.states()[0].accountLabel === "a1" && noSwitch(h.states()[0]), h.states());
    h.setControl(transport === "acp" ? { promptFailByLabel: { a1: ["quota"] } } : { promptFail: { a1: ["quota"] } });
    await h.runTurn("second", T, { count: transport === "acp" ? 1 : 2 });
    const s = h.states().at(-1);
    check(`${id}/moved`, s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === "quota" && s.switchedAtMs > 0 && s.status === "active", s);
    check(`${id}/old-reset-from-ledger`, s.previousResetAtMs === h.account("a1").cooldownUntilMs && s.previousResetAtMs > Date.now(), [s.previousResetAtMs, h.account("a1")]);
    const line = h.timeline();
    const identity = line.findLastIndex((e) => e.what === "thread/identity");
    check(`${id}/no-a2-before-its-identity`, !line.slice(0, identity).some((e) => e.what === "extension.state" && e.value.accountLabel === "a2"));
    if (transport === "stream-json") {
      const order = line.map((e) => e.what);
      const ok = order.every((what, i) => {
        if (what !== "extension.state") return true;
        const id0 = order.lastIndexOf("thread/identity", i);
        return id0 !== -1 && order.slice(id0, i).includes("session.reset");
      });
      check("V1.9/state-only-after-session-reset", ok, order);
    }
    // V1.4: the history outlives successful turns, and an unchanged state is silent.
    await h.runTurn("third");
    const count = h.states().length;
    await h.runTurn("fourth");
    const last = h.states().at(-1);
    check(`${id}/V1.4-history-kept`, last.previousAccountLabel === "a1" && last.switchReason === "quota" && last.switchedAtMs === s.switchedAtMs && h.record().previousAccountLabel === "a1", last);
    check(`${id}/V1.4-no-repeat`, h.states().length === count, [count, h.states().length]);
    await h.close();
  });
}

scenario("V1.5", async () => {
  const h = await openBridge({ tag: "V1.5", ledger: pool({ a2: cooled(4 * HOUR) }) });
  await h.start();
  h.setControl({ promptFailByLabel: { a1: ["quota"] } });
  await h.runTurn("first");
  await h.until(() => h.states().at(-1)?.status === "cooling", "cooling");
  const s = h.states().at(-1);
  check("V1.5/cooling", s.accountLabel === "a1" && s.resetAtMs > Date.now() && noSwitch(s), s);
  const packet = h.packets().findIndex((p) => p[0]?.kind === "provider.rateLimits" && p[0].rateLimits.status === "blocked");
  check("V1.5/packet-unchanged", same(h.packets()[packet]?.map((d) => d.kind), ["provider.rateLimits", "provider.error", "turn.boundary"]), h.packets()[packet]);
  check("V1.5/state-is-its-own-notification", same(h.packets()[packet + 1]?.map((d) => d.kind), ["extension.state"]), h.packets()[packet + 1]);
  await h.close();
});

scenario("V1.6", async () => {
  const h = await openBridge({ tag: "V1.6", ledger: pool({ a1: cooled(2 * HOUR), a2: cooled(3 * HOUR) }) });
  await h.start();
  const line = h.timeline().map((e) => e.what);
  check("V1.6/deferred-after-temporary-id", h.pid(T).startsWith("agy-deferred-") && line.indexOf("extension.state") > line.indexOf("thread/identity"), line);
  check("V1.6/deferred-on-a1", h.states()[0].accountLabel === "a1" && h.states()[0].status === "deferred" && h.states()[0].resetAtMs > Date.now(), h.states()[0]);
  h.setLedger(pool({ a1: cooled(2 * HOUR) }));
  await h.runTurn("original request");
  const s = h.states().at(-1);
  check("V1.6/moved", s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === "quota" && s.status === "active", s);
  check("V1.6/no-replacement", h.replaced().length === 0 && same(h.spawns(), ["a2"]) && h.prompts()[0].text.endsWith("original request"), h.prompts());
  await h.close();
});

scenario("V1.7", async () => {
  const h = await openBridge({ tag: "V1.7" });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", summaryMode: "quota" });
  h.turn("/compact");
  await h.until(() => h.states().at(-1)?.accountLabel === "a2", "compaction on a2");
  const s = h.states().at(-1);
  check("V1.7/compaction-switch", s.previousAccountLabel === "a1" && s.switchReason === "quota", s);
  await h.close();
});

scenario("V1.8", async () => {
  const threads = Object.fromEntries(
    Array.from({ length: 2_001 }, (_, i) => [`thr_old_${i}`, stateOf({ updatedAtMs: 1_000 + i })]),
  );
  const h = await openBridge({ tag: "V1.8", files: { [FILE]: { threads } } });
  await h.start();
  await h.until(() => h.record() !== null, "record");
  const kept = readJson(join(h.root, FILE)).threads;
  check("V1.8/bounded", Object.keys(kept).length === 2_000 && kept.thr_old_0 === undefined && kept.thr_old_1 === undefined && kept.thr_old_2 !== undefined, Object.keys(kept).length);
  h.send("thread/discard", { threadId: T });
  await sleep(100);
  check("V1.8/discard-forgets", h.record() === null && readJson(join(h.root, FILE)).threads.thr_old_5 !== undefined);
  await h.close();
});

scenario("V1.10", async () => {
  const h = await openBridge({ tag: "V1.10", transport: "stream-json", labels: ["a1"] });
  await h.start();
  await h.runTurn("first [[die]]");
  await sleep(200);
  h.setLedger(pool({ a1: cooled(2 * HOUR) }, ["a1"]));
  h.setControl({ initDelayMs: 300 });
  const mark = h.messages.length;
  await h.runTurn("second");
  const after = h.messages.slice(mark).filter((m) => m.params?.threadId === T)
    .flatMap((m) => (m.method === "thread/delta" ? m.params.deltas.map((d) => d.kind) : [m.method]));
  const reset = after.indexOf("session.reset");
  check("V1.10/silent-until-reset", h.spawns().length === 2 && reset > 0 && !after.slice(0, reset).includes("extension.state"), after);
  check("V1.10/state-right-after-reset", after[reset + 1] === "extension.state", after);
  const { experimental_createBridgeDeltaEventCollector } = await import("@get-bb/plugin-sdk/provider-bridge/testing");
  const collector = experimental_createBridgeDeltaEventCollector("agy");
  let error = null;
  const events = [];
  try {
    for (const m of h.of("thread/delta", T)) events.push(...collector.assembleMessage(m));
  } catch (e) {
    error = String(e);
  }
  const shown = events.filter((e) => e.type === "thread/extensionState/updated");
  check("V1.10/sdk-collector-accepts", error === null && shown.length === h.states().length && shown.length > 0, error ?? events.map((e) => e.type));
  await h.close();
});

scenario("V1.11", async () => {
  const h = await openBridge({ tag: "V1.11", transport: "stream-json" });
  await h.start();
  const answer = await h.answered(h.send("thread/discard", { threadId: T }), "discard");
  check("V1.11/method-not-found", answer.error?.code === -32601 && h.record() !== null, answer);
  await h.close();
});

// ---------------------------------------------------------------------------
// V2. Restart and chains
// ---------------------------------------------------------------------------

scenario("V2.1", async () => {
  const h = await openBridge({ tag: "V2.1" });
  await h.start();
  h.setControl({ promptFailByLabel: { a1: ["quota"] } });
  await h.runTurn("first");
  const before = h.states().at(-1);
  const conversation = h.pid(T);
  await h.close();
  const again = await openBridge({ tag: "V2.1b", root: h.root, restarted: true });
  await again.resume(conversation);
  await again.until(() => again.states().length > 0, "state after restart");
  const s = again.states()[0];
  check("V2.1/history-survives-restart", s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === before.switchReason && s.switchedAtMs === before.switchedAtMs && s.previousResetAtMs === before.previousResetAtMs, s);
  await again.close();
});

const OWNED = (owner, conversation = "fake-old-1") => ({
  "conversations-state.json": { conversations: { [conversation]: owner } },
});

scenario("V2.2", async () => {
  const h = await openBridge({
    tag: "V2.2",
    files: { ...OWNED("a2"), [FILE]: { threads: { [T]: stateOf({ accountLabel: "a3", previousAccountLabel: "a1", switchReason: "quota", switchedAtMs: 5 }) } } },
  });
  await h.resume("fake-old-1");
  await h.until(() => h.states().length > 0, "state");
  check("V2.2/foreign-history-dropped", h.states()[0].accountLabel === "a2" && noSwitch(h.states()[0]), h.states()[0]);
  await h.close();
});

scenario("V2.3", async () => {
  const h = await openBridge({ tag: "V2.3", control: { startDelayMsByLabel: { a2: 7_000 }, startFailByLabel: { a2: ["generic"] } } });
  await h.start();
  h.setControl({ quotaMsg: "Quota exhausted; retry later. Resets in 1s.", promptFailByLabel: { a1: ["quota"] } });
  await h.runTurn("first");
  check("V2.3/back-on-a1", same(h.spawns(), ["a1", "a2", "a1"]) && h.states().every(noSwitch) && h.states().at(-1).accountLabel === "a1" && noSwitch(h.record()), h.states().at(-1));
  check("V2.3/text", h.replaced().length === 1 && h.replaced()[0].reason === `the quota window closed on a1; the turn is being re-run on a fresh conversation, ${TURN_TAIL}`, h.replaced());
  await h.close();
});

scenario("V2.4", async () => {
  const labels = ["a1", "a2", "a3"];
  const h = await openBridge({ tag: "V2.4", labels, control: { startFailByLabel: { a2: ["generic"] } } });
  await h.start();
  h.setControl({ promptFailByLabel: { a1: ["quota"] } });
  await h.runTurn("first");
  const s = h.states().at(-1);
  check("V2.4/one-move", s.accountLabel === "a3" && s.previousAccountLabel === "a1" && s.switchReason === "quota" && !h.states().some((x) => x.accountLabel === "a2" || x.previousAccountLabel === "a2"), h.states());
  check("V2.4/text", h.replaced().length === 1 && h.replaced()[0].reason.startsWith("Account switched a1 → a3: the quota window closed on a1"), h.replaced());
  await h.close();
});

scenario("V2.5", async () => {
  const h = await openBridge({ tag: "V2.5", ledger: pool({ a1: cooled(2 * HOUR), a2: cooled(3 * HOUR) }), files: OWNED("a1") });
  await h.resume("fake-old-1");
  check("V2.5/deferred", h.states()[0]?.status === "deferred" && h.states()[0].accountLabel === "a1", h.states());
  h.setLedger(pool({ a1: cooled(2 * HOUR) }));
  h.setControl({ startFailByLabel: { a2: ["generic"] } });
  await h.runTurn("first");
  const s = h.states().at(-1);
  check("V2.5/owner-kept", s.accountLabel === "a1" && noSwitch(s) && !h.states().some((x) => x.accountLabel === "a2") && h.boundaries().at(-1).status === "failed", h.states());
  await h.close();
});

scenario("V2.6", async () => {
  for (const [name, fail] of [["model", { error: 'Unknown model ID: "fake-model"' }], ["parked", "validation"]]) {
    const h = await openBridge({
      tag: `V2.6-${name}`,
      files: { "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["fake-model"] }) },
      control: { startFailByLabel: { a1: [fail] } },
    });
    await h.start();
    await h.until(() => h.states().length > 0, "state");
    check(`V2.6/${name}-start-is-not-a-switch`, h.states()[0].accountLabel === "a2" && h.states().every(noSwitch) && h.replaced().length === 0, h.states());
    await h.close();
    const r = await openBridge({
      tag: `V2.6-${name}-resume`,
      files: { ...OWNED("a1"), "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["fake-model"] }) },
      // The SDK answers a failed load with a new session on the same account.
      control: { loadFailByLabel: { a1: [fail] }, startFailByLabel: { a1: [fail] } },
    });
    await r.resume("fake-old-1");
    // The SDK announces a resumed conversation before it is loaded.
    await r.until(() => r.states().at(-1)?.accountLabel === "a2", "moved");
    const s = r.states().at(-1);
    check(`V2.6/${name}-resume-is-a-switch`, s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === (name === "model" ? "model" : "validation-required"), s);
    await r.close();
  }
});

// ---------------------------------------------------------------------------
// V3. `session/replaced`
// ---------------------------------------------------------------------------

/** cause → how a1 refuses a prompt, how it looks on resume, and the words. */
const CAUSES = {
  quota: { prompt: "quota", owner: () => cooled(2 * HOUR), text: "the quota window closed on a1", reset: true },
  "validation-required": { mode: "validation", owner: () => parked("validation-required"), text: "a1 needs Google account verification" },
  "tos-disabled": { mode: "tos-disabled", owner: () => parked("tos-disabled"), text: "a1 was disabled by Google (Terms of Service)" },
  ineligible: { prompt: { code: 403, error: INELIGIBLE_TEXT }, owner: ineligible, text: "a1 failed Google's Antigravity eligibility check", reset: true },
  "auth-dead": { mode: "auth-dead", owner: () => ({ ...ineligible(), parkedReason: "auth-dead", lastError: "Authentication required" }), text: "a1 lost its Google sign-in (auth_required)" },
  model: { mode: "unknown-model", owner: () => ({}), text: "a1 does not offer the selected model" },
};
const MODELS = () => ({ "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["fake-model"] }) });

for (const [cause, spec] of Object.entries(CAUSES)) {
  scenario(`V3.1-${cause}`, async () => {
    const h = await openBridge({ tag: `V3.1-${cause}`, files: MODELS() });
    await h.start();
    h.setControl(spec.mode ? { modeByLabel: { a1: spec.mode } } : { promptFailByLabel: { a1: [spec.prompt] } });
    await h.runTurn("first");
    const s = h.states().at(-1);
    const expected = `Account switched a1 → a2: ${spec.text}${spec.reset ? resets(s.previousResetAtMs) : ""}; the turn is being re-run on a2, ${TURN_TAIL}`;
    check(`V3.1/${cause}`, h.replaced().length === 1 && h.replaced()[0].reason === expected && h.replaced()[0].contextLost === true, h.replaced());
    check(`V3.4/${cause}`, s.switchReason === cause && (s.previousResetAtMs !== null) === (spec.reset === true) && (!spec.reset || s.previousResetAtMs === h.account("a1").cooldownUntilMs), s);
    await h.close();
  });
}

scenario("V3.1-verify", async () => {
  for (const [name, error] of [
    ["link", "Eligibility check failed: this account is not eligible for Antigravity. Verify your account. https://accounts.google.com/v3/signin/continue?fake=1"],
    ["to-continue", VERIFY_TEXT],
  ]) {
  const h = await openBridge({ tag: `V3.1-verify-${name}` });
  await h.start();
  h.setControl({ promptFailByLabel: { a1: [{ code: 403, error }] } });
  await h.runTurn("first");
  check(`V3.1/verify-${name}-both-facts`, h.replaced()[0]?.reason === `Account switched a1 → a2: a1 failed Google's Antigravity eligibility check and needs Google account verification; the turn is being re-run on a2, ${TURN_TAIL}` && h.states().at(-1).switchReason === "validation-required" && h.states().at(-1).previousResetAtMs === null, h.replaced());
  await h.close();
  }
});

scenario("V3.2", async () => {
  const cases = { ...CAUSES, install: { owner: () => ({ install: "missing" }), text: "a1 cannot run on this host (its install is unavailable)" } };
  for (const [cause, spec] of Object.entries(cases)) {
    const h = await openBridge({
      tag: `V3.2-${cause}`,
      ledger: pool({ a1: spec.owner() }),
      files: { ...OWNED("a1"), "accounts-models.json": catalog({ a1: cause === "model" ? ["other-model"] : ["fake-model"], a2: ["fake-model"] }) },
    });
    await h.resume("fake-old-1");
    await h.until(() => h.states().length > 0, "state");
    const s = h.states()[0];
    const expected = `Account switched a1 → a2: ${spec.text}${spec.reset ? resets(s.previousResetAtMs) : ""}; resumed conversation fake-old-1 continues on a2, ${TURN_TAIL}`;
    check(`V3.2/${cause}`, h.replaced().length === 1 && h.replaced()[0].reason === expected && s.switchReason === cause, [h.replaced(), s]);
    await h.close();
  }
});

scenario("V3.3", async () => {
  for (const [cause, text] of [["quota", "the quota window closed on a1"], ["ineligible", "a1 failed Google's Antigravity eligibility check"]]) {
    const h = await openBridge({ tag: `V3.3-${cause}`, transport: "stream-json" });
    await h.start();
    await h.runTurn("first");
    h.setControl({ promptFail: { a1: [cause] } });
    await h.runTurn("second", T, { count: 2 });
    const s = h.states().at(-1);
    check(`V3.3/${cause}-turn`, h.replaced().length === 1 && h.replaced()[0].reason === `Account switched a1 → a2: ${text}${resets(s.previousResetAtMs)}; the turn is being re-run on a2, ${TURN_TAIL}` && s.switchReason === cause, [h.replaced(), s]);
    await h.close();
  }
  for (const [name, owner, text, reset] of [
    ["parked", parked("validation-required"), "a1 needs Google account verification", false],
    ["cooled", cooled(2 * HOUR), "the quota window closed on a1", true],
  ]) {
    const h = await openBridge({ tag: `V3.3-${name}`, transport: "stream-json", ledger: pool({ a1: owner }), files: OWNED("a1", "conv-old") });
    await h.resume("conv-old");
    const s = h.states()[0];
    check(`V3.3/${name}-resume`, h.replaced().length === 1 && h.replaced()[0].reason === `Account switched a1 → a2: ${text}${reset ? resets(s.previousResetAtMs) : ""}; resumed conversation conv-old continues on a2, ${TURN_TAIL}`, h.replaced());
    await h.close();
  }
  const h = await openBridge({ tag: "V3.3-gone", transport: "stream-json" });
  await h.start();
  await h.runTurn("first [[die]]");
  await sleep(200);
  h.setLedger(pool({ a1: cooled(2 * HOUR) }));
  await h.runTurn("second");
  const s = h.states().at(-1);
  check("V3.3/process-gone", h.replaced().at(-1).reason === `Account switched a1 → a2: the quota window closed on a1${resets(s.previousResetAtMs)}; the turn is being re-run on a2, ${TURN_TAIL}` && h.prompts().at(-1).text.startsWith("[quota-rotation-handoff]"), h.replaced());
  await h.close();
});

scenario("V3.6", async () => {
  const h = await openBridge({ tag: "V3.6" });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", seedMode: "err-500" });
  h.turn("/compact");
  await h.until(() => h.replaced().length === 2, "second seed");
  await sleep(300);
  check("V3.6/plain-text-twice", h.replaced().length === 2 && h.replaced().every((r) => r.reason === COMPACT_TEXT && r.contextLost === true) && h.states().every(noSwitch), h.replaced());
  await h.close();
});

scenario("V3.7", async () => {
  for (const [name, fail, text, reset] of [
    ["quota", "quota", "the quota window closed on a1", true],
    ["parked", "validation", "a1 needs Google account verification", false],
  ]) {
    const h = await openBridge({ tag: `V3.7-${name}` });
    await h.start();
    await h.runTurn("first");
    h.setControl({ compactMode: "fail", startFailByLabel: { a1: [fail] } });
    h.turn("/compact");
    await h.until(() => h.states().at(-1)?.accountLabel === "a2", "on a2");
    await sleep(300);
    const s = h.states().at(-1);
    check(`V3.7/${name}-one-notice`, h.replaced().length === 1 && h.replaced()[0].contextLost === true && h.replaced()[0].reason === `Account switched a1 → a2: ${text}${reset ? resets(s.previousResetAtMs) : ""}; ${COMPACT_TEXT}`, h.replaced());
    const line = h.timeline();
    const at = line.findIndex((e) => e.what === "session/replaced");
    const next = line.slice(at).find((e) => e.what === "thread/identity");
    check(`V3.7/${name}-names-the-new-conversation`, h.replaced()[0].providerThreadId?.endsWith("-a2") && next?.value.providerThreadId === h.replaced()[0].providerThreadId, h.replaced());
    await h.close();
  }
});

scenario("V3.8", async () => {
  const h = await openBridge({ tag: "V3.8", labels: ["a1", "a2", "a3"] });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", summaryMode: "quota", startFailByLabel: { a2: ["validation"] } });
  h.turn("/compact");
  await h.until(() => h.states().at(-1)?.accountLabel === "a3", "on a3");
  await sleep(300);
  const s = h.states().at(-1);
  check("V3.8/one-notice-a1-a3", h.replaced().length === 1 && h.replaced()[0].reason === `Account switched a1 → a3: the quota window closed on a1${resets(s.previousResetAtMs)}; ${COMPACT_TEXT}`, h.replaced());
  check("V3.8/state", s.previousAccountLabel === "a1" && s.switchReason === "quota", s);
  await h.close();
});

scenario("V3.9", async () => {
  const h = await openBridge({ tag: "V3.9" });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", summaryMode: "quota", seedMode: "err-500" });
  h.turn("/compact");
  await h.until(() => h.replaced().length === 2, "second seed");
  await sleep(300);
  check("V3.9/prefix-only-once", h.replaced().length === 2 && h.replaced()[0].reason.startsWith("Account switched a1 → a2: ") && h.replaced()[1].reason === COMPACT_TEXT, h.replaced());
  await h.close();
});

scenario("V3.10", async () => {
  const h = await openBridge({ tag: "V3.10" });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", summaryMode: "quota", startFailByLabel: { a2: ["validation"] } });
  h.turn("/compact");
  await h.until(() => h.deltas(T, "provider.error").length > 0 && h.account("a2").parkedReason !== undefined, "honest error");
  await sleep(300);
  check("V3.10/no-false-notice", !h.replaced().some((r) => r.reason.includes("Account switched")), h.replaced());
  check("V3.10/still-a1", h.states().at(-1).accountLabel === "a1" && noSwitch(h.states().at(-1)), h.states().at(-1));
  await h.close();
});

const RESTORE_C = (owner, state, to) =>
  `the compaction fallback could not open a fresh conversation and the old conversation's account ${owner} ${state}; the thread continues on a fresh conversation on ${to}`;
const RESTORE_D =
  "the compaction fallback could not open a fresh conversation; the thread goes back to its previous, uncompacted conversation";
const SEED_B =
  "the compaction fallback's fresh conversation is being opened again after an account refusal; it starts from the agent's summary of the old one";
const COMPACT_500 = "API error (attempt 1): INTERNAL (code 500): seed failed";

async function streamCompact(tag, { control, labels = ["a1", "a2"], beforeRestore = null }) {
  const h = await openBridge({ tag, transport: "stream-json", labels });
  await h.start();
  await h.runTurn("first");
  h.setControl({ compactMode: "fail", ...control });
  h.turn("/compact");
  if (beforeRestore !== null) await beforeRestore(h);
  return h;
}

scenario("V3.11-b", async () => {
  const h = await streamCompact("V3.11-b", { control: { seedFail: { a1: ["quota"] } } });
  await h.until(() => h.states().at(-1)?.accountLabel === "a2", "seed on a2");
  const s = h.states().at(-1);
  check("V3.11/b-seed-after-refusal", h.replaced().at(-1).reason === `Account switched a1 → a2: the quota window closed on a1${resets(s.previousResetAtMs)}; ${SEED_B}` && h.replaced().at(-1).contextLost === true, h.replaced().map((r) => r.reason));
  await h.close();
});

for (const [name, patch, words, cause, reset] of [
  ["parked", () => parked("tos-disabled"), ["a1 was disabled by Google (Terms of Service)", "is parked"], "tos-disabled", false],
  ["cooled", () => cooled(2 * HOUR), ["the quota window closed on a1", "is in quota cooldown"], "quota", true],
  ["install", () => ({ install: "missing" }), ["a1 cannot run on this host (its install is unavailable)", "cannot run on this host"], "install", false],
]) {
  scenario(`V3.11-c-${name}`, async () => {
    const h = await streamCompact(`V3.11-c-${name}`, {
      control: { seedFail: { a1: [COMPACT_500, COMPACT_500] } },
      beforeRestore: async (x) => {
        // Both seeds are out; the owner goes bad before the bridge goes back.
        await x.until(() => x.prompts().filter((p) => p.text.startsWith("[compaction-handoff]")).length === 1, "first seed");
        x.setLedger(pool({ a1: patch() }));
      },
    });
    await h.until(() => h.states().at(-1)?.accountLabel === "a2", "restored on a2", 40_000);
    const s = h.states().at(-1);
    const last = h.replaced().at(-1);
    check(`V3.11/c-${name}`, last.reason === `Account switched a1 → a2: ${words[0]}${reset ? resets(s.previousResetAtMs) : ""}; ${RESTORE_C("a1", words[1], "a2")}` && last.contextLost === true && s.switchReason === cause, [last, s]);
    await h.close();
  });
}

scenario("V3.11-d", async () => {
  const h = await streamCompact("V3.11-d", {
    control: { seedFail: { a1: ["quota"], a2: [COMPACT_500, COMPACT_500] } },
    beforeRestore: async (x) => {
      await x.until(() => x.states().at(-1)?.accountLabel === "a2", "seed on a2");
      x.setLedger(pool());
    },
  });
  await h.until(() => h.states().at(-1)?.accountLabel === "a1", "home to a1", 40_000);
  const s = h.states().at(-1);
  const last = h.replaced().at(-1);
  check("V3.11/d-home", last.reason === `Account switched a2 → a1: ${RESTORE_D}` && last.contextLost === false, last);
  check("V3.11/d-null-reason-is-a-switch", s.switchReason === null && s.previousAccountLabel === "a2" && s.switchedAtMs > 0, s);
  await h.close();
});

scenario("V3.12", async () => {
  const h = await streamCompact("V3.12", {
    control: { seedFail: { a1: ["quota"], a2: [COMPACT_500, COMPACT_500] } },
    beforeRestore: async (x) => {
      await x.until(() => x.states().at(-1)?.accountLabel === "a2", "seed on a2");
      x.setLedger(pool({ a1: parked("tos-disabled") }));
    },
  });
  await h.until(() => h.replaced().at(-1)?.reason.includes("could not open a fresh conversation"), "restore", 40_000);
  await h.until(() => h.of("thread/identity", T).length >= 4, "restored identity");
  await sleep(100);
  const s = h.states().at(-1);
  check("V3.12/no-prefix-on-the-same-account", h.replaced().at(-1).reason === RESTORE_C("a1", "is parked", "a2"), h.replaced().at(-1));
  check("V3.12/no-new-switch", s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === "quota", s);
  await h.close();
});

scenario("V3.13", async () => {
  const h = await openBridge({ tag: "V3.13", transport: "stream-json", labels: ["a1", "a2", "a3"] });
  await h.start();
  await h.runTurn("first");
  h.setControl({ promptFail: { a1: ["quota"] }, dieBeforeInit: { a2: ["quota"] } });
  h.turn("second");
  await h.until(() => h.states().at(-1)?.accountLabel === "a3", "on a3");
  const s = h.states().at(-1);
  check("V3.13/two-notices", h.replaced().length === 2 && h.replaced()[0].reason.startsWith("Account switched a1 → a2: ") && h.replaced()[1].reason.startsWith("Account switched a1 → a3: the quota window closed on a1"), h.replaced().map((r) => r.reason));
  check("V3.13/one-switch", s.previousAccountLabel === "a1" && s.switchReason === "quota" && !h.states().some((x) => x.accountLabel === "a2"), s);
  await h.close();
});

// ---------------------------------------------------------------------------
// V4. Host RPC: accountStatus
// ---------------------------------------------------------------------------

/** A `bridge-data` directory next to `host-data`, and a caller for it. */
async function hostFixture({ labels = ["a1", "a2"], ledger = pool({}, labels), files = {} } = {}) {
  const base = trackedMkdtemp(join(tmpdir(), "agy-plug626-host-"));
  const dir = join(base, "bridge-data");
  mkdirSync(join(base, "host-data"));
  makePool(dir, labels);
  writeJson(join(dir, "accounts-state.json"), ledger);
  for (const [name, value] of Object.entries(files)) writeJson(join(dir, name), value);
  delete process.env.AGY_BRIDGE_DATA_DIR;
  process.env.AGY_PATH = "/nonexistent/agy";
  const mod = await importHost();
  const call = (method, input, dataDir = join(base, "host-data")) =>
    mod.default.handlers[method](input, { experimental_paths: { dataDir } });
  const status = (threadId = null, model = null, dataDir = undefined) =>
    call("accountStatus", { threadId, model }, dataDir);
  return { base, dir, mod, call, status, record: (id = T) => readJson(join(dir, FILE))?.threads?.[id] ?? null };
}

const snapshot = (dir) => {
  const out = {};
  for (const name of readdirSync(dir, { recursive: true }).sort()) {
    const path = join(dir, name);
    const stat = statSync(path);
    out[name] = stat.isDirectory() ? "dir" : [stat.mtimeMs, stat.ino, readFileSync(path, "utf8")];
  }
  return out;
};
const childCount = () => {
  try {
    return readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(" ").filter(Boolean).length;
  } catch {
    return 0;
  }
};

scenario("V4", async () => {
  {
    const f = await hostFixture();
    const bySibling = f.status();
    const direct = f.status(null, null, f.dir);
    process.env.AGY_BRIDGE_DATA_DIR = ` ${f.dir} `;
    const byEnv = f.status(null, null, "/nonexistent/host-data");
    delete process.env.AGY_BRIDGE_DATA_DIR;
    check("V4.1/three-ways-to-the-data", [bySibling, direct, byEnv].every((s) => s.poolConfigured && s.accounts.length === 2), [bySibling, direct, byEnv]);
    check("V4.11/exports", typeof f.mod.default.handlers.accountStatus === "function" && f.mod.default.experimental_apiVersion === 1 && f.mod.experimental_providerBridge !== undefined && typeof f.mod.contextRecoveryHint === "function" && typeof f.mod.HANDOFF_FILES_HINT === "string");
  }
  {
    const base = trackedMkdtemp(join(tmpdir(), "agy-plug626-empty-"));
    mkdirSync(join(base, "host-data"));
    const mod = await importHost();
    const s = mod.default.handlers.accountStatus({ threadId: T, model: null }, { experimental_paths: { dataDir: join(base, "host-data") } });
    const w = await mod.default.handlers.selectAccount({ threadId: T, accountLabel: "a1" }, { experimental_paths: { dataDir: join(base, "host-data") } });
    check("V4.2/no-data-dir", s.poolConfigured === false && same(s.accounts, []) && w.reason === "pool-off" && !existsSync(join(base, "bridge-data")), [s, w]);
  }
  const threadsFile = (conversation, atMs = 1_000) => ({ "threads-state.json": { threads: { [T]: { cwd: "/w", providerThreadId: conversation, atMs } } } });
  {
    const f = await hostFixture({ files: { ...threadsFile("conv-1"), ...OWNED("a2", "conv-1") } });
    const s = f.status(T);
    check("V4.3/thread-older-than-the-file", s.pinnedAccountLabel === "a2" && s.threadState === null && s.pinnedUpdatedAtMs === 1_000 && s.nextCandidateLabel === "a1" && s.predictedAccountLabel === null, s);
  }
  {
    const only = await hostFixture({ files: { [FILE]: { threads: { [T]: { ...stateOf({ accountLabel: "a2" }), skipWaitRequestedAtMs: 7 } } } } });
    const s = only.status(T);
    check("V4.4/record-alone", s.pinnedAccountLabel === "a2" && s.threadState?.accountLabel === "a2" && !JSON.stringify(s).includes("skipWait"), s);
    for (const [name, recordAt, expected] of [["newer-record", 5_000, "a2"], ["newer-thread", 500, "a1"], ["tie", 1_000, "a2"]]) {
      const f = await hostFixture({ files: { ...threadsFile("conv-1"), ...OWNED("a1", "conv-1"), [FILE]: { threads: { [T]: stateOf({ accountLabel: "a2", updatedAtMs: recordAt }) } } } });
      const r = f.status(T);
      check(`V4.4/${name}`, r.pinnedAccountLabel === expected && (r.threadState !== null) === (expected === "a2"), r);
    }
  }
  {
    const until = Date.now() + 2 * HOUR;
    const f = await hostFixture({ ledger: pool({ a1: { cooldownUntilMs: until, quotaCooldowns: { "3p": until } } }) });
    const gemini = f.status(null, "gemini-3-pro-high");
    const claude = f.status(null, "claude-sonnet-high");
    check("V4.5/prediction-by-group", gemini.predictedAccountLabel === "a1" && claude.predictedAccountLabel === "a2", [gemini.predictedAccountLabel, claude.predictedAccountLabel]);
    const a1 = claude.accounts.find((a) => a.label === "a1");
    check("V4.5/per-group-clocks", a1.geminiCooldownUntilMs === null && a1.threePartyCooldownUntilMs === until && a1.selectedModelCooldownUntilMs === until && claude.resolvedModel === "claude-sonnet", [a1, claude.resolvedModel]);
  }
  {
    const labels = ["p0", "park", "inst", "nomodel", "cool", "free"];
    const f = await hostFixture({
      labels,
      ledger: { accounts: { p0: entry("p0", { priority: 0, ...parked("tos-disabled") }), park: entry("park", parked("/srv/demo")), inst: entry("inst", { install: "missing" }), nomodel: entry("nomodel"), cool: entry("cool", cooled(HOUR)), free: entry("free") } },
      files: { "accounts-models.json": catalog({ nomodel: ["other"], free: ["fake-model"], cool: ["fake-model"] }) },
    });
    const s = f.status(null, "fake-model");
    const got = Object.fromEntries(s.accounts.map((a) => [a.label, a.status]));
    check("V4.6/statuses", same(labels.map((l) => got[l]), ["disabled", "parked", "unavailable", "unsupported", "cooling", "free"]), got);
    check("V4.6/parked-has-no-reset", s.accounts.find((a) => a.label === "park").geminiCooldownUntilMs === null);
  }
  {
    const files = { [FILE]: { threads: { [T]: stateOf() } } };
    const free = (await hostFixture({ files })).status(T);
    const soon = Date.now() + HOUR;
    const busy = (await hostFixture({ files, ledger: pool({ a1: cooled(3 * HOUR), a2: { cooldownUntilMs: soon } }) })).status(T);
    check("V4.7/next-candidate", free.nextCandidateLabel === "a2" && busy.nextCandidateLabel === null && busy.earliestPoolResetAtMs === soon, [free.nextCandidateLabel, busy]);
  }
  {
    const secrets = { token: "ya29.SECRET-TOKEN", proxy: "http://user:SECRET-PASS@proxy.example:1080", error: "see https://accounts.google.com/SECRET-LINK at /srv/secret/log" };
    const until = Date.now() + HOUR;
    const f = await hostFixture({
      ledger: {
        accounts: pool({ a1: { parkedReason: "/srv/demo", lastError: secrets.error, install: "main" }, a2: { cooldownUntilMs: until, install: "/srv/bad name" } }).accounts,
        conversations: { "conv-legacy": "a2" },
      },
      files: { "agy-installs.json": { default: "main", installs: { main: { bin: process.execPath, env: { DEMO_SECRET: "SECRET-ENV" } } } }, [FILE]: { threads: { [T]: stateOf() } } },
    });
    writeFileSync(join(f.dir, "accounts", "a1", "proxy"), secrets.proxy);
    writeFileSync(join(f.dir, "accounts", "a1", ".gemini", "antigravity-cli", "antigravity-oauth-token"), secrets.token);
    const before = snapshot(f.dir);
    let s;
    for (let i = 0; i < 20; i += 1) {
      s = f.status(i % 2 === 0 ? T : null, "gemini-3-pro");
    }
    check("V4.8/not-one-write", same(before, snapshot(f.dir)) && !existsSync(join(f.dir, "conversations-state.json")) && childCount() === 0);
    const text = JSON.stringify([s, f.status(T)]);
    check("V4.9/no-secrets", !/SECRET|proxy|\/srv|conv-legacy/u.test(text) && !text.includes(f.base) && !text.includes(process.execPath) && s.accounts[0].parkedReason === "other" && s.accounts[0].install === "main" && s.accounts[1].install === null, text);
  }
  {
    const labels = Array.from({ length: 10 }, (_, i) => `a${i + 1}`);
    const threads = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`thr_${i}`, stateOf()]));
    const plain = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`thr_${i}`, { cwd: "/w", providerThreadId: `conv-${i}`, atMs: i }]));
    const conversations = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`conv-${i}`, "a1"]));
    const f = await hostFixture({ labels, ledger: pool({}, labels), files: { [FILE]: { threads }, "threads-state.json": { threads: plain }, "conversations-state.json": { conversations } } });
    f.status("thr_1", "gemini-3-pro");
    // CPU time, not wall time: the call is synchronous, and on a busy machine
    // the clock would measure the neighbours.
    const times = [];
    for (let i = 0; i < 100; i += 1) {
      const t0 = process.cpuUsage();
      f.status(`thr_${i}`, "gemini-3-pro");
      const used = process.cpuUsage(t0);
      times.push((used.user + used.system) / 1_000);
    }
    times.sort((a, b) => a - b);
    check("V4.10/under-5ms", times[50] < 5, `median ${times[50].toFixed(2)} ms of CPU`);
    say(`  V4.10 median ${times[50].toFixed(2)} ms of CPU`);
  }
});

// ---------------------------------------------------------------------------
// V6. What is shown, and the server
// ---------------------------------------------------------------------------

const poolRow = (label, patch = {}) => ({
  label, priority: 10, install: null, parkedReason: null, geminiCooldownUntilMs: null, threePartyCooldownUntilMs: null,
  selectedModelCooldownUntilMs: null, modelSupport: "supports", lastUsedMs: null, status: "free", ...patch,
});
const rpcStatus = (patch = {}) => ({
  ...contract.emptyHostAccountStatus(1_000), poolConfigured: true, isAgyThread: true, hostAvailable: true,
  accounts: [poolRow("a1"), poolRow("a2")], ...patch,
});

scenario("V6-ui", async () => {
  const { accountPillView, mergeAccountStatus, shortAccountLabel, shortAccountPair, formatCountdown } = contract;
  const now = 1_000_000;
  const min = 60_000;
  const wait = 15 * min;
  const pill = (live, rpc, options = {}) => accountPillView(mergeAccountStatus(live, rpc, options), now, wait)?.text ?? null;
  const at = (patch) => stateOf({ updatedAtMs: 2_000, ...patch });
  const picked = (label) => ({ preferredAccountLabel: label, preferredAccountUpdatedAtMs: 5 });
  const cool = (label, ms) => poolRow(label, { status: "cooling", selectedModelCooldownUntilMs: now + ms });
  const row = (name, got, expected) => check(`V6.1/${name}`, got === expected, `${got} !== ${expected}`);
  row("no-pool", pill(null, rpcStatus({ poolConfigured: false, accounts: [] })), null);
  row("no-answer-yet", pill(null, null), null);
  row("host-down", pill(null, { ...rpcStatus({ poolConfigured: false, accounts: [] }), hostAvailable: false }), "● хост недоступен");
  const fresh = { isNewThread: true };
  row("new-none", pill(null, rpcStatus({ predictedAccountLabel: null }), fresh), "⛔ нет аккаунта");
  const accounts = [cool("a1", 42 * min + 10_000), poolRow("a2")];
  row("new-cooled-auto", pill(null, rpcStatus({ predictedAccountLabel: "a1", accounts }), fresh), "⏳ Авто → a1 · сброс 42м 10с");
  row("new-cooled-picked", pill(null, rpcStatus({ predictedAccountLabel: "a2", accounts, ...picked("a1") }), fresh), "⏳ 📌 a1 · сброс 42м 10с");
  const five = [poolRow("a1"), poolRow("a2"), poolRow("a3"), cool("a4", min), cool("a5", min), poolRow("a6", { status: "parked", parkedReason: "other" })];
  row("new-free-auto", pill(null, rpcStatus({ predictedAccountLabel: "a1", accounts: five }), fresh), "● Авто → a1 · 3/5");
  row("new-free-picked", pill(null, rpcStatus({ predictedAccountLabel: "a2", accounts: five, ...picked("a1") }), fresh), "📌 a1");
  row("new-dead-pick", pill(null, rpcStatus({ predictedAccountLabel: "a1", accounts: five, ...picked("a6") }), fresh), "● Авто → a1 · 3/5");
  row("picked-not-moved", pill(at(picked("a2")), rpcStatus()), "📌 a1 → a2");
  const waiting = { status: "waiting-preserve", waitUntilAtMs: now + 3 * min + 12_000, resetAtMs: now + 3 * min };
  row("waiting-auto", pill(at(waiting), rpcStatus({ nextCandidateLabel: "a2" })), "⏳ a1 · сброс 3м 12с");
  row("waiting-picked", pill(at({ ...waiting, ...picked("a1") }), rpcStatus({ nextCandidateLabel: "a2" })), "⏳ 📌 a1 · сброс 3м 12с");
  const long = { status: "cooling", resetAtMs: now + 72 * min };
  row("rotation-ahead", pill(at(long), rpcStatus({ nextCandidateLabel: "a2" })), "↻ a1 → a2 · сброс 1ч 12м");
  row("rotation-ahead-picked", pill(at({ ...long, ...picked("a1") }), rpcStatus({ nextCandidateLabel: "a2" })), "↻ a1 → a2 · сброс 1ч 12м");
  row("rotation-no-reset", pill(at({ status: "parked" }), rpcStatus({ nextCandidateLabel: "a2" })), "↻ a1 → a2");
  row("rotation-model", pill(at({}), rpcStatus({ nextCandidateLabel: "a2", accounts: [poolRow("a1", { status: "unsupported" }), poolRow("a2")] })), "↻ a1 → a2");
  row("short-window-is-waited-out", pill(at({ status: "cooling", resetAtMs: now + wait }), rpcStatus({ nextCandidateLabel: "a2" })), "⏳ a1 · сброс 15м 00с");
  row("parked", pill(at({ status: "parked" }), rpcStatus()), "⛔ a1");
  row("cooling", pill(at(long), rpcStatus()), "⏳ a1 · сброс 1ч 12м");
  row("cooling-picked", pill(at({ ...long, ...picked("a1") }), rpcStatus()), "⏳ 📌 a1 · сброс 1ч 12м");
  row("deferred", pill(at({ ...long, status: "deferred" }), rpcStatus()), "⏳ a1 · сброс 1ч 12м");
  const moved = { accountLabel: "a2", previousAccountLabel: "a1", switchReason: "quota", switchedAtMs: 3 };
  row("cooling-after-switch", pill(at({ ...moved, ...long }), rpcStatus()), "⏳ a1 → a2 · сброс 1ч 12м");
  row("switched", pill(at(moved), rpcStatus()), "● a1 → a2");
  row("switched-picked", pill(at({ ...moved, ...picked("a2") }), rpcStatus()), "📌 a1 → a2");
  row("plain", pill(at({}), rpcStatus()), "● Авто: a1");
  row("plain-picked", pill(at(picked("a1")), rpcStatus()), "📌 a1");
  row("dead-pick", pill(at(picked("gone")), rpcStatus()), "● Авто: a1");
  const title = (live) => accountPillView(mergeAccountStatus(live, rpcStatus()), now, wait).title;
  check("V6.1/title-tells-before-from-after", title(at(picked("a2"))).includes("перейдёт на a2 со следующим сообщением") && title(at({ ...moved, ...picked("a2") })).includes("переехал с a1 на a2"));

  const m = (live, rpc) => mergeAccountStatus(live, rpc);
  check("V6.2/live-newer", m(at({ accountLabel: "a2", updatedAtMs: 9 }), rpcStatus({ pinnedAccountLabel: "a1", pinnedUpdatedAtMs: 8 })).accountLabel === "a2");
  const sameLabel = m(at({ updatedAtMs: 5 }), rpcStatus({ pinnedAccountLabel: "a1", pinnedUpdatedAtMs: 8, threadState: at({ status: "parked", updatedAtMs: 8 }) }));
  check("V6.2/rpc-newer-same-label", sameLabel.accountLabel === "a1" && sameLabel.status === "parked", sameLabel);
  const other = m(at({ ...moved, accountLabel: "a1", previousAccountLabel: "a3", updatedAtMs: 5 }), rpcStatus({ pinnedAccountLabel: "a2", pinnedUpdatedAtMs: 8, accounts: [poolRow("a1"), cool("a2", min)] }));
  check("V6.2/rpc-newer-other-label", other.accountLabel === "a2" && other.switched === null && other.status === "cooling", other);
  check("V6.2/expired-reads-active", pill(at({ status: "cooling", resetAtMs: now - 1 }), rpcStatus()) === "● Авто: a1");
  const nullReason = pill(at({ previousAccountLabel: "a2", switchReason: null, switchedAtMs: 3 }), rpcStatus());
  check("V6.2/switch-without-a-reason", nullReason === "● a2 → a1", nullReason);
  const newerPick = m(at({ ...picked("a1"), updatedAtMs: 99 }), rpcStatus({ pinnedAccountLabel: "a1", pinnedUpdatedAtMs: 1, preferredAccountLabel: "a2", preferredAccountUpdatedAtMs: 6 }));
  check("V6.2/pick-by-its-own-stamp", newerPick.preferredAccountLabel === "a2", newerPick);

  const long30 = shortAccountLabel(`${"x".repeat(30)}@example.com`);
  check("V6.3/short-label", shortAccountLabel("alpha@example.com") === "alpha" && [...long30].length === 18 && long30.endsWith("…"), long30);
  const pair = shortAccountPair("alpha@example.com", "alpha@example.org");
  check("V6.3/no-twin-labels", pair[0] !== pair[1] && pair.every((l) => [...l].length <= 28), pair);
  check("V6.3/countdown", same([45_000, 12 * min + 5_000, 192 * min, 52 * 60 * min].map(formatCountdown), ["45с", "12м 05с", "3ч 12м", "2д 4ч"]), [45_000, 12 * min + 5_000, 192 * min, 52 * 60 * min].map(formatCountdown));
  const app = readFileSync(new URL("./dist/app.js", import.meta.url), "utf8");
  check("V6.6/browser-bundle", !/node:(?:fs|path|os)/u.test(app) && app.includes("agy-account"));
});

/** dist/server.js on a `bb` that only records. */
async function openServer({ threads = {}, hosts = [{ id: "h1", type: "persistent", status: "connected" }], model = () => ({ model: "gemini-3-pro" }), hostCall = null } = {}) {
  const calls = { host: [], get: [], model: [], invalidate: [], warn: [], hostsList: 0 };
  const events = {};
  const dispose = [];
  let provider = null;
  let handlers = null;
  const bb = {
    settings: { define() {} },
    agents: { configure() {} },
    providers: { register: (p) => { provider = p; } },
    log: { warn: (m) => calls.warn.push(m), info() {}, error() {}, debug() {} },
    hosts: {
      experimental_client: () => ({
        call: async (method, input, options) => {
          calls.host.push({ method, input, options });
          if (hostCall !== null) return hostCall(method, input, options);
          if (method === "accountStatus") return { ...contract.emptyHostAccountStatus(1), poolConfigured: true, accounts: [poolRow("a1"), poolRow("a2"), poolRow("a3"), poolRow("off", { status: "disabled" }), poolRow("park", { status: "parked" }), poolRow("inst", { status: "unavailable" })], predictedAccountLabel: "a1" };
          return { ok: true, reason: null, preferredAccountLabel: input.accountLabel ?? null, preferredAccountUpdatedAtMs: 777 };
        },
      }),
    },
    rpc: { register: (_c, h) => { handlers = h; }, experimental_invalidate: (tags) => calls.invalidate.push(tags) },
    events: { on: (name, fn) => { (events[name] ??= []).push(fn); } },
    onDispose: (fn) => dispose.push(fn),
    sdk: {
      threads: {
        get: async (args) => {
          calls.get.push(args);
          const t = threads[args.threadId];
          if (t === undefined) throw new Error("not found");
          return t;
        },
        defaultExecutionOptions: async (args) => { calls.model.push(args); return model(); },
      },
      environments: { get: async ({ environmentId }) => ({ hostId: `host-of-${environmentId}` }) },
      hosts: { list: async () => { calls.hostsList += 1; return hosts; } },
    },
  };
  const mod = await import(`${new URL("./dist/server.js", import.meta.url).href}?v=${++imports}`);
  await mod.default(bb);
  const controller = new AbortController();
  const rpc = (method, input) => handlers[method](input, { experimental_signal: controller.signal, experimental_caller: { kind: "client" } });
  const query = (patch = {}) => ({ threadId: null, projectId: null, model: null, hostId: null, environmentId: null, ...patch });
  return {
    calls, provider, controller,
    status: (patch) => rpc("accountStatus", query(patch)),
    select: (accountLabel, patch) => { const { model: _m, ...rest } = query(patch); return rpc("selectAccount", { ...rest, accountLabel }); },
    skip: (threadId) => rpc("skipPreserveWait", { threadId }),
    emit: (name, payload) => { for (const fn of events[name] ?? []) fn(payload); },
    options: (threadId) => provider.deriveProviderOptions({ threadId, projectId: "p1", model: "m", permissionMode: "full", settings: {} }),
    dispose: () => { for (const fn of dispose) fn(); },
  };
}
const agy = (hostId = "h1") => ({ providerId: "agy", environment: { hostId } });
const created = (id, patch = {}) => ({
  thread: { id, projectId: "p1", providerId: "agy", parentThreadId: null, originKind: null, originPluginId: null, visibility: "visible", createdAt: Date.now() + 1, ...patch },
});

scenario("V6-server", async () => {
  {
    const s = await openServer({ threads: { codex: { providerId: "codex", environment: { hostId: "h1" } }, mine: agy() } });
    const foreign = await s.status({ threadId: "codex" });
    const missing = await s.status({ threadId: "nope" });
    check("V6.4/foreign-thread", !foreign.isAgyThread && !foreign.hostAvailable && !missing.isAgyThread && s.calls.host.length === 0 && s.calls.model.length === 0, [foreign, s.calls]);
    const mine = await s.status({ threadId: "mine" });
    check("V6.7/next-turn-model", mine.isAgyThread && mine.hostAvailable && s.calls.host[0].input.model === "gemini-3-pro" && s.calls.get.every((g) => g.include === "environment"), s.calls.host);
    check("V6.7/signal-passed", s.calls.host[0].options.signal === s.controller.signal && s.calls.host[0].options.timeoutMs === 5_000 && s.calls.get[0].signal === s.controller.signal);
    await s.status({ threadId: "mine", model: "claude-x" });
    check("V6.7/given-model-wins", s.calls.host[1].input.model === "claude-x" && s.calls.model.length === 1, s.calls.model);
  }
  {
    const s = await openServer({ threads: { mine: agy() }, model: () => { throw new Error("boom"); } });
    await s.status({ threadId: "mine" });
    check("V6.7/model-failure-is-null", s.calls.host[0].input.model === null);
  }
  {
    const s = await openServer({ threads: { mine: agy("offline") }, hosts: [{ id: "other", type: "persistent", status: "connected" }], hostCall: () => { throw new Error("offline at /srv/secret for a1"); } });
    const r = await s.status({ threadId: "mine" });
    check("V6.4/known-host-is-never-swapped", r.isAgyThread && !r.hostAvailable && s.calls.host.every((c) => c.options.hostId === "offline") && s.calls.hostsList === 0, [r, s.calls.host]);
    check("V6.4/warning-names-no-path", s.calls.warn.length === 1 && !/srv|a1/u.test(s.calls.warn[0]), s.calls.warn);
    s.controller.abort();
    await s.status({ threadId: "mine" });
    check("V6.7/abort-is-not-journaled", s.calls.warn.length === 1, s.calls.warn);
  }
  {
    const s = await openServer({ hosts: [{ id: "tmp", type: "ephemeral", status: "connected" }, { id: "down", type: "persistent", status: "disconnected" }, { id: "good", type: "persistent", status: "connected" }] });
    await s.status();
    await s.status({ environmentId: "e1" });
    await s.status({ hostId: "h9" });
    check("V6.4/host-order", same(s.calls.host.map((c) => c.options.hostId), ["good", "host-of-e1", "h9"]), s.calls.host.map((c) => c.options.hostId));
  }
  {
    const s = await openServer();
    for (let i = 0; i < 10; i += 1) {
      s.emit(i % 2 === 0 ? "turn.failed" : "thread.active", { threadId: "x", thread: { providerId: "agy" } });
      await sleep(30);
    }
    await sleep(450);
    check("V6.5/throttled", s.calls.invalidate.length === 2 && s.calls.invalidate.every((t) => same(t, ["agy:account-status"])), s.calls.invalidate);
    s.emit("thread.active", { thread: { providerId: "codex" } });
    const before = s.calls.invalidate.length;
    s.emit("turn.failed", { threadId: "x" });
    s.emit("turn.failed", { threadId: "x" });
    s.dispose();
    const atDispose = s.calls.invalidate.length;
    s.emit("turn.failed", { threadId: "x" });
    await sleep(450);
    check("V6.5/dispose", atDispose - before <= 1 && s.calls.invalidate.length === atDispose, [before, atDispose, s.calls.invalidate.length]);
  }
  {
    const s = await openServer();
    const kinds = s.provider.extensionKinds;
    check("V1/server-declares-the-kind", kinds?.["account-state"]?.state?.["~standard"] !== undefined && kinds["account-state"].state["~standard"].validate(stateOf()).issues === undefined);
  }
});

// ---------------------------------------------------------------------------
// V9. The pick for a new thread
// ---------------------------------------------------------------------------

const PICK = { projectId: "p1", hostId: "h1" };
const pickOf = (options) => options.preferredAccountLabel;

scenario("V9-server", async () => {
  {
    const s = await openServer();
    const r = await s.select("a2", PICK);
    check("V9.1/accepted", r.ok && r.preferredAccountLabel === "a2" && r.preferredAccountUpdatedAtMs > 0, r);
    const shown = await s.status({ projectId: "p1", hostId: "h1" });
    const elsewhere = await s.status({ projectId: "p1", hostId: "h2" });
    check("V9.1/shown-in-the-composer", shown.preferredAccountLabel === "a2" && elsewhere.preferredAccountLabel === null, [shown, elsewhere]);
    s.emit("thread.created", created("t1"));
    check("V9.1/first-thread-gets-it", pickOf(s.options("t1")) === "a2" && s.options("t1").preferredAccountUpdatedAtMs === r.preferredAccountUpdatedAtMs, s.options("t1"));
    s.emit("thread.created", created("t2"));
    check("V9.1/second-does-not", !("preferredAccountLabel" in s.options("t2")) && !("preferredAccountUpdatedAtMs" in s.options("t2")), s.options("t2"));
  }
  {
    const s = await openServer();
    await s.select("a2", PICK);
    const strangers = {
      child: { parentThreadId: "p" }, orchestrator: { originPluginId: "orchestrator" }, advisor: { originPluginId: "advisor" }, handoff: { originPluginId: "handoff" },
      sidechat: { originPluginId: "side-chat" }, fork: { originKind: "fork" }, hidden: { visibility: "hidden" }, codex: { providerId: "codex" }, elsewhere: { projectId: "p2" }, older: { createdAt: 5 },
    };
    for (const [id, patch] of Object.entries(strangers)) s.emit("thread.created", created(id, patch));
    const took = Object.keys(strangers).filter((id) => "preferredAccountLabel" in s.options(id));
    check("V9.2/background-threads-take-nothing", took.length === 0, took);
    s.emit("thread.created", created("mine"));
    check("V9.2/the-users-thread-does", pickOf(s.options("mine")) === "a2");
  }
  {
    const s = await openServer();
    await s.select("a2", PICK);
    check("V9.3/old-thread-takes-nothing", !("preferredAccountLabel" in s.options("old")));
    s.emit("thread.created", created("t1"));
    await s.select("a3", PICK);
    s.emit("thread.created", created("t2"));
    check("V9.4/bound-at-creation", pickOf(s.options("t1")) === "a2" && pickOf(s.options("t2")) === "a3", [s.options("t1"), s.options("t2")]);
  }
  {
    const s = await openServer();
    await s.select("a2", PICK);
    const early = s.options("t1");
    s.emit("thread.created", created("t1"));
    check("V9.6/late-event-binds-the-next-turn", !("preferredAccountLabel" in early) && pickOf(s.options("t1")) === "a2");
  }
  {
    const s = await openServer();
    await s.select("a2", PICK);
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60_000;
    s.emit("thread.created", created("late"));
    Date.now = realNow;
    check("V9.5/expires", !("preferredAccountLabel" in s.options("late")));
    await s.select("a2", PICK);
    const cleared = await s.select(null, PICK);
    s.emit("thread.created", created("auto"));
    check("V9.5/auto-clears", cleared.ok && !("preferredAccountLabel" in s.options("auto")), cleared);
    check("V9.5/no-project", (await s.select("a2", { hostId: "h1" })).reason === "no-project");
    const refusals = {};
    for (const label of ["gone", "off", "park", "inst"]) refusals[label] = (await s.select(label, PICK)).reason;
    check("V9.5/refusals", same(refusals, { gone: "unknown-account", off: "disabled", park: "parked", inst: "install-unavailable" }), refusals);
    const down = await openServer({ hostCall: () => { throw new Error("down"); } });
    check("V9.5/host-down", (await down.select("a2", PICK)).reason === "host-unavailable");
  }
  {
    const s = await openServer({ threads: { mine: agy(), codex: { providerId: "codex", environment: { hostId: "h1" } } } });
    const r = await s.select("a2", { threadId: "mine" });
    check("V7/server-thread-pick", r.ok && same(s.options("mine").preferredAccountUpdatedAtMs, 777) && pickOf(s.options("mine")) === "a2" && s.calls.invalidate.length === 1, [r, s.options("mine")]);
    check("V7/server-not-agy", (await s.select("a2", { threadId: "codex" })).reason === "not-agy" && (await s.skip("codex")).reason === "not-agy");
    await s.skip("mine");
    check("V10/server-skip", s.calls.host.at(-1).method === "skipPreserveWait" && pickOf(s.options("mine")) === null, s.calls.host.at(-1));
  }
});

scenario("V9.7", async () => {
  const labels = ["a1", "a2"];
  for (const transport of ["acp", "stream-json"]) {
    const cases = {
      free: [{}, "a2"], cooled: [{ a2: cooled(HOUR) }, "a1"], parked: [{ a2: parked("tos-disabled") }, "a1"], unknown: [{}, "a1", "ghost"],
      ...(transport === "acp" ? { model: [{}, "a1", "a2", { "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["other"] }) }] } : {}),
    };
    for (const [name, [patch, expected, label = "a2", files = {}]] of Object.entries(cases)) {
      const h = await openBridge({ tag: `V9.7-${transport}-${name}`, transport, labels, ledger: pool(patch), files });
      const stamp = Date.now() - 500;
      await h.start(T, { providerOptions: { preferredAccountLabel: label, preferredAccountUpdatedAtMs: stamp } });
      await h.until(() => h.states().length > 0, "state");
      const s = h.states().at(-1);
      const kept = expected === label;
      check(`V9.7/${transport}-${name}`, s.accountLabel === expected && h.states().every(noSwitch) && h.replaced().length === 0 && s.preferredAccountLabel === (kept ? label : null) && (kept ? s.preferredAccountUpdatedAtMs === stamp : s.preferredAccountUpdatedAtMs > stamp), s);
      await h.close();
    }
  }
});

// ---------------------------------------------------------------------------
// V7. The pick in an existing thread
// ---------------------------------------------------------------------------

const MANUAL_REASON =
  "Account switched a1 → a2: switched manually in composer; the turn continues on a2 with a summary handoff of the previous conversation";
const HANDOFF = "[quota-rotation-handoff]";

for (const transport of ["acp", "stream-json"]) {
  const id = transport === "acp" ? "V7.1" : "V7.9";
  scenario(id, async () => {
    const h = await openBridge({ tag: id, transport, control: transport === "acp" ? { replyChunksByLabel: { a1: { chunks: ["LAST-AGENT-TEXT"] } } } : { reply: { a1: "LAST-AGENT-TEXT" } } });
    await h.start();
    await h.runTurn("first");
    const picked = await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
    await sleep(150);
    check(`${id}/nothing-moves-yet`, picked.ok && same(h.spawns(), ["a1"]) && h.states().at(-1).accountLabel === "a1", [picked, h.spawns()]);
    const long = `BEGIN ${"слово ".repeat(700)}END-OF-MESSAGE`;
    await h.runTurn(long);
    const turns = h.prompts().slice(1);
    check(`${id}/one-start-one-turn`, same(h.spawns(), ["a1", "a2"]) && turns.length === 1 && turns[0].home === "a2", [h.spawns(), turns.length]);
    check(`${id}/handoff`, turns[0].text.includes(HANDOFF) && turns[0].text.includes(long) && turns[0].text.includes("LAST-AGENT-TEXT") && turns[0].text.includes("CONTEXT RECOVERY"), turns[0].text.slice(0, 300));
    check(`${id}/V7.2-notice`, h.replaced().length === 1 && h.replaced()[0].reason === MANUAL_REASON && h.replaced()[0].contextLost === true, h.replaced());
    const s = h.states().at(-1);
    check(`${id}/V7.2-state`, s.accountLabel === "a2" && s.switchReason === "manual" && s.previousAccountLabel === "a1" && s.preferredAccountLabel === "a2", s);
    await h.runTurn("second");
    check(`${id}/V7.3-no-second-move`, h.prompts().at(-1).text.endsWith("second") && !h.prompts().at(-1).text.includes(HANDOFF) && h.spawns().length === 2 && h.replaced().length === 1);
    await h.rpc("selectAccount", { threadId: T, accountLabel: null });
    await h.runTurn("third");
    check(`${id}/V7.4-auto-stays`, h.states().at(-1).accountLabel === "a2" && h.states().at(-1).preferredAccountLabel === null && h.replaced().length === 1 && h.spawns().length === 2, h.states().at(-1));
    if (transport === "stream-json") {
      check("V7.9/no-threads-state", !existsSync(join(h.root, "threads-state.json")));
    }
    await h.close();
  });
}

const pickRecord = (label, patch = {}) => ({
  [FILE]: { threads: { [T]: stateOf({ preferredAccountLabel: label, preferredAccountUpdatedAtMs: Date.now() - 500, ...patch }) } },
});

scenario("V7.5", async () => {
  const h = await openBridge({ tag: "V7.5", files: { ...OWNED("a1"), ...pickRecord("a2") } });
  await h.resume("fake-old-1");
  await h.runTurn("after resume");
  check("V7.5/resumed-on-a2", same(h.spawns(), ["a2"]) && h.prompts()[0].text.includes(HANDOFF) && h.replaced()[0].reason === "Account switched a1 → a2: switched manually in composer; resumed conversation fake-old-1 continues on a2 with a summary handoff of the previous conversation", h.replaced());
  await h.close();
  const f = await openBridge({ tag: "V7.5-fail", files: { ...OWNED("a1"), ...pickRecord("a2") }, control: { startFailByLabel: { a2: ["generic"] } } });
  await f.resume("fake-old-1");
  await f.runTurn("after resume");
  const s = f.states().at(-1);
  check("V7.5/owner-resumed", f.pid(T) === "fake-old-1" && s.accountLabel === "a1" && s.preferredAccountLabel === null && noSwitch(s) && f.replaced().length === 0 && !f.prompts()[0].text.includes(HANDOFF), [s, f.replaced()]);
  await f.close();
});

scenario("V7.6", async () => {
  for (const transport of ["acp", "stream-json"]) {
    for (const text of ["[orchestrator:keepalive] ping", "/compact"]) {
      const name = `${transport}-${text === "/compact" ? "compact" : "keepalive"}`;
      const h = await openBridge({ tag: `V7.6-${name}`, transport });
      await h.start();
      await h.runTurn("first");
      await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
      await h.runTurn(text);
      check(`V7.6/${name}-stays`, h.states().at(-1).accountLabel === "a1" && same(h.spawns(), ["a1"]) && h.record().preferredAccountLabel === "a2", h.states().at(-1));
      await h.runTurn("ordinary");
      check(`V7.6/${name}-next-turn-moves`, h.states().at(-1).accountLabel === "a2" && h.states().at(-1).switchReason === "manual", h.states().at(-1));
      await h.close();
    }
  }
});

scenario("V7.7", async () => {
  for (const transport of ["acp", "stream-json"]) {
    const h = await openBridge({ tag: `V7.7-${transport}`, transport });
    await h.start();
    h.turn("one [[hold]]");
    await h.until(() => h.prompts().length === 1, "held");
    await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
    h.turn("two");
    await sleep(100);
    h.release();
    await h.until(() => h.boundaries().length === 2, "both turns");
    const second = h.prompts()[1];
    if (transport === "acp") {
      check("V7.7/acp-queued-turn-moves", second.home === "a2" && second.text.includes(HANDOFF), second);
    } else {
      await h.runTurn("three");
      check("V7.7/stream-queued-turn-stays", second.home === "a1" && h.prompts()[2].home === "a2" && h.prompts()[2].text.includes(HANDOFF), h.prompts().map((p) => p.home));
    }
    await h.close();
  }
});

scenario("V7.8", async () => {
  const labels = ["a1", "a2", "a3"];
  const open = async (name, control, ledger, transport = "acp") => {
    const h = await openBridge({ tag: `V7.8-${name}`, labels, transport });
    await h.start();
    await h.runTurn("first");
    h.setLedger(ledger);
    h.setControl(control);
    await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
    return h;
  };
  const busy = (extra = {}) => pool({ ...extra }, labels);
  {
    // a1 cools meanwhile, so the pool's own choice is a3.
    const h = await open("a3", { startFailByLabel: { a2: ["generic"] } }, busy({ a1: cooled(2 * HOUR) }));
    await h.runTurn("move");
    const s = h.states().at(-1);
    check("V7.8/fallback-to-a3", s.accountLabel === "a3" && s.previousAccountLabel === "a1" && s.switchReason === "manual-fallback" && s.preferredAccountLabel === null, s);
    check("V7.8/fallback-text", h.replaced().length === 1 && h.replaced()[0].reason.startsWith("Account switched a1 → a3: the account a2 selected in composer could not start") && h.replaced()[0].reason.endsWith(`the turn is being re-run on a3, ${TURN_TAIL}`), h.replaced());
    await h.close();
  }
  {
    const h = await open("a1", { startFailByLabel: { a2: ["generic"] } }, busy({ a3: cooled(2 * HOUR) }));
    await h.runTurn("move");
    const s = h.states().at(-1);
    check("V7.8/fallback-to-a1", s.accountLabel === "a1" && noSwitch(s) && s.preferredAccountLabel === null && h.prompts().at(-1).home === "a1" && h.prompts().at(-1).text.includes(HANDOFF), s);
    check("V7.8/fallback-to-a1-text", h.replaced().length === 1 && h.replaced()[0].reason === `the account a2 selected in composer could not start; the turn is being re-run on a fresh conversation, ${TURN_TAIL}`, h.replaced());
    await h.close();
  }
  {
    const h = await open("none", { startFailByLabel: { a2: ["generic"] } }, busy({ a1: parked("tos-disabled"), a3: parked("tos-disabled") }));
    // The turn never opened, so the refusal is the answer to its request.
    const end = await h.answered(h.turn("move"), "refusal");
    await sleep(80);
    const s = h.states().at(-1);
    check("V7.8/nobody-left", end.error?.message.includes("session/new failure") && s.preferredAccountLabel === null && h.replaced().length === 0 && noSwitch(s), [end, s]);
    await h.close();
  }
  {
    const h = await open("stream", { dieBeforeInit: { a2: ["quota"] } }, busy({ a1: cooled(2 * HOUR) }), "stream-json");
    h.turn("move");
    await h.until(() => h.states().at(-1)?.accountLabel === "a3", "on a3");
    const s = h.states().at(-1);
    check("V7.8/stream-fallback", s.previousAccountLabel === "a1" && s.switchReason === "manual-fallback" && s.preferredAccountLabel === null && h.replaced().at(-1).reason.includes("the account a2 selected in composer could not start"), [s, h.replaced()]);
    await h.close();
  }
});

scenario("V7.9-resume", async () => {
  const h = await openBridge({ tag: "V7.9-resume", transport: "stream-json", files: { ...OWNED("a1", "conv-old"), ...pickRecord("a2") } });
  await h.resume("conv-old");
  check("V7.9/resume-on-owner", same(h.spawns(), ["a1"]) && h.states().at(-1).accountLabel === "a1" && h.states().at(-1).preferredAccountLabel === "a2", h.states().at(-1));
  await h.runTurn("first");
  check("V7.9/first-turn-moves", same(h.spawns(), ["a1", "a2"]) && h.prompts()[0].text.includes(HANDOFF) && h.replaced()[0].reason === MANUAL_REASON, h.replaced());
  await h.close();
});

scenario("V7-host", async () => {
  {
    const f = await hostFixture({ ledger: { ...pool(), conversations: { "conv-legacy": "a1" } }, files: { [FILE]: { threads: { other: stateOf() } } } });
    const before = snapshot(f.dir);
    const r = await f.call("selectAccount", { threadId: T, accountLabel: "a2" });
    const k = await f.call("skipPreserveWait", { threadId: T });
    const after = snapshot(f.dir);
    const changed = Object.keys({ ...before, ...after }).filter((name) => !same(before[name], after[name]));
    check("V7.10/one-file-changes", r.ok && k.ok && same(changed, [FILE]) && childCount() === 0, changed);
    check("V7.10/record", f.record().preferredAccountLabel === "a2" && f.record().skipWaitRequestedAtMs > 0 && f.record().status === "active" && same(f.record("other").accountLabel, "a1"), f.record());
  }
  {
    const f = await hostFixture({ labels: ["a1", "p0", "park", "inst", "cool"], ledger: { accounts: { a1: entry("a1"), p0: entry("p0", { priority: 0 }), park: entry("park", parked("tos-disabled")), inst: entry("inst", { install: "missing" }), cool: entry("cool", cooled(HOUR)) } } });
    const got = {};
    for (const label of ["ghost", "p0", "park", "inst"]) got[label] = await f.call("selectAccount", { threadId: T, accountLabel: label });
    process.env.AGY_ACCOUNTS = "0";
    got.off = await f.call("selectAccount", { threadId: T, accountLabel: "a1" });
    delete process.env.AGY_ACCOUNTS;
    check("V7.11/refusals", same(Object.values(got).map((r) => [r.ok, r.reason]), [[false, "unknown-account"], [false, "disabled"], [false, "parked"], [false, "install-unavailable"], [false, "pool-off"]]) && !existsSync(join(f.dir, FILE)), got);
    check("V7.11/cooling-is-the-bridges-call", (await f.call("selectAccount", { threadId: T, accountLabel: "cool" })).ok);
  }
  {
    const f = await hostFixture({ files: { [FILE]: { threads: { [T]: stateOf() } } } });
    const path = join(f.dir, FILE);
    const old = readFileSync(path, "utf8");
    let clobbers = 1;
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      realRename(from, to);
      if (to === path && clobbers > 0) {
        clobbers -= 1;
        writeFileSync(`${path}.old`, old);
        realRename(`${path}.old`, path);
      }
    };
    syncBuiltinESMExports();
    const once = await f.call("selectAccount", { threadId: T, accountLabel: "a2" });
    check("V7.12/lost-write-is-repeated", once.ok && f.record().preferredAccountLabel === "a2", [once, f.record()]);
    clobbers = 100;
    const never = await f.call("selectAccount", { threadId: T, accountLabel: null });
    check("V7.12/gives-up", !never.ok && never.reason === "write-failed", never);
    fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  {
    const f = await hostFixture({ labels: ["a1", "a2", "a3"], ledger: pool({ a3: cooled(HOUR) }, ["a1", "a2", "a3"]), files: pickRecord("a2", { status: "waiting-preserve" }) });
    await f.call("skipPreserveWait", { threadId: T });
    check("V10/skip-keeps-a-free-pick", f.record().preferredAccountLabel === "a2", f.record());
    for (const label of ["a1", "a3"]) {
      await f.call("selectAccount", { threadId: T, accountLabel: label });
      const stamp = f.record().preferredAccountUpdatedAtMs;
      const r = await f.call("skipPreserveWait", { threadId: T });
      check(`V10/skip-drops-pick-${label}`, f.record().preferredAccountLabel === null && r.preferredAccountUpdatedAtMs > stamp, f.record());
    }
    const at = f.record().skipWaitRequestedAtMs;
    await sleep(5);
    await f.call("selectAccount", { threadId: T, accountLabel: "a3" });
    check("V10/cooled-pick-asks-nothing", f.record().skipWaitRequestedAtMs === at);
    await f.call("selectAccount", { threadId: T, accountLabel: "a2" });
    check("V10/free-pick-ends-the-wait", f.record().skipWaitRequestedAtMs > at, f.record());
  }
});

scenario("V7.13", async () => {
  const h = await openBridge({ tag: "V7.13", ledger: pool({ a1: cooled(2 * HOUR), a2: cooled(3 * HOUR) }) });
  await h.start();
  h.setLedger(pool({ a1: cooled(2 * HOUR) }));
  await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
  await h.runTurn("original request");
  await h.runTurn("next request");
  const s = h.states().at(-1);
  check("V7.13/plain-turns-on-a2", same(h.spawns(), ["a2"]) && h.prompts().length === 2 && !h.prompts().some((p) => p.text.includes(HANDOFF)) && h.replaced().length === 0, h.prompts());
  check("V7.13/state", s.accountLabel === "a2" && s.previousAccountLabel === "a1" && s.switchReason === "manual" && s.preferredAccountLabel === "a2", s);
  await h.close();
});

// ---------------------------------------------------------------------------
// V8. Limits on the picked account
// ---------------------------------------------------------------------------

const LABELS3 = ["a1", "a2", "a3"];

/** A thread that already runs on the hand-picked a2. */
async function onPick(tag, { transport = "acp", labels = LABELS3, ledger = pool({ a1: cooled(5 * HOUR) }, LABELS3), files = {} } = {}) {
  const h = await openBridge({ tag, transport, labels, ledger, files });
  const stamp = Date.now() - 500;
  const server = { providerOptions: { preferredAccountLabel: "a2", preferredAccountUpdatedAtMs: stamp } };
  await h.start(T, server);
  await h.runTurn("first", T, { extra: server });
  return { h, server, stamp };
}

scenario("V8.1", async () => {
  const cases = [
    ["acp", "quota", { promptFailByLabel: { a2: ["quota"] } }, "the quota window closed on a2", "quota"],
    ["acp", "parked", { modeByLabel: { a2: "tos-disabled" } }, "a2 was disabled by Google (Terms of Service)", "tos-disabled"],
    ["acp", "model", { modeByLabel: { a2: "unknown-model" } }, "a2 does not offer the selected model", "model"],
    ["stream-json", "quota", { promptFail: { a2: ["quota"] } }, "the quota window closed on a2", "quota"],
    ["stream-json", "parked", { promptFail: { a2: [VERIFY_TEXT] } }, "a2 failed Google's Antigravity eligibility check and needs Google account verification", "validation-required"],
  ];
  for (const [transport, name, control, text, reason] of cases) {
    const files = { "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["fake-model"], a3: ["fake-model"] }) };
    const { h, server } = await onPick(`V8.1-${transport}-${name}`, { transport, files });
    h.setControl(control);
    await h.runTurn("second", T, { count: transport === "acp" ? 1 : 2, extra: server });
    const s = h.states().at(-1);
    check(`V8.1/${transport}-${name}`, h.replaced().at(-1).reason.startsWith(`Account switched a2 → a3: ${text}`) && s.accountLabel === "a3" && s.switchReason === reason && s.preferredAccountLabel === null && h.record().preferredAccountLabel === null, [h.replaced(), s]);
    // V8.2: the server still repeats the old pick, with its old stamp.
    h.setControl({ promptFailByLabel: {}, promptFail: {}, modeByLabel: {} });
    h.setLedger(pool({ a1: cooled(5 * HOUR) }, LABELS3));
    await h.runTurn("third", T, { extra: server });
    check(`V8.2/${transport}-${name}`, h.states().at(-1).accountLabel === "a3" && h.states().at(-1).preferredAccountLabel === null && h.replaced().length === 1, h.states().at(-1));
    await h.close();
  }
});

scenario("V8.3", async () => {
  const h = await openBridge({ tag: "V8.3", labels: LABELS3, ledger: pool({ a1: cooled(5 * HOUR) }, LABELS3) });
  const server = { providerOptions: { preferredAccountLabel: "a2", preferredAccountUpdatedAtMs: Date.now() + 5 * 60_000 } };
  await h.start(T, server);
  h.setControl({ promptFailByLabel: { a2: ["quota"] } });
  await h.runTurn("first", T, { extra: server });
  h.setLedger(pool({ a1: cooled(5 * HOUR) }, LABELS3));
  await h.runTurn("second", T, { extra: server });
  const s = h.states().at(-1);
  check("V8.3/clock-ahead", s.accountLabel === "a3" && s.preferredAccountLabel === null && h.replaced().length === 1, s);
  await h.close();
});

scenario("V8.4", async () => {
  const { h } = await onPick("V8.4");
  h.setControl({ quotaMsg: "Quota exhausted; retry later. Resets in 1s.", promptFailByLabel: { a2: ["quota"] } });
  h.turn("second");
  await h.until(() => h.states().at(-1)?.status === "waiting-preserve", "waiting");
  await h.until(() => h.boundaries().length === 2, "replayed");
  const s = h.states().at(-1);
  check("V8.4/waits-on-the-pick", s.accountLabel === "a2" && s.preferredAccountLabel === "a2" && h.replaced().length === 0, s);
  await h.close();
  const busy = await onPick("V8.5", { ledger: pool({ a1: cooled(5 * HOUR), a3: cooled(5 * HOUR) }, LABELS3) });
  busy.h.setControl({ promptFailByLabel: { a2: ["quota"] } });
  const [end] = await busy.h.runTurn("second");
  const b = busy.h.states().at(-1);
  check("V8.5/refusal-keeps-the-pick", end.status === "failed" && b.accountLabel === "a2" && b.status === "cooling" && b.preferredAccountLabel === "a2", b);
  await busy.h.close();
});

scenario("V8.6", async () => {
  for (const [name, patch, files] of [
    ["cooled", cooled(HOUR), {}],
    ["parked", parked("tos-disabled"), {}],
    ["model", {}, { "accounts-models.json": catalog({ a1: ["fake-model"], a2: ["other"] }) }],
  ]) {
    const h = await openBridge({ tag: `V8.6-${name}`, files });
    await h.start();
    await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
    h.setLedger(pool({ a2: patch }));
    await h.runTurn("first");
    const s = h.states().at(-1);
    check(`V8.6/${name}`, s.accountLabel === "a1" && s.preferredAccountLabel === null && h.record().preferredAccountLabel === null && h.replaced().length === 0, s);
    await h.close();
  }
});

scenario("V8.7", async () => {
  for (const transport of ["acp", "stream-json"]) {
    const ledger = pool({ a2: { priority: 5 } }, LABELS3);
    // The handoff quotes the marker: only a1 may obey it.
    const control = { replyChunksByLabel: { a2: { chunks: ["ok"], skipHandoff: false } } };
    const h = await openBridge({ tag: `V8.7-${transport}`, transport, labels: LABELS3, ledger, control });
    await h.start();
    h.turn(transport === "acp" ? "[[hold-then-quota]]" : "one");
    if (transport === "acp") {
      await h.until(() => h.prompts().length === 1, "held");
      await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
      h.release();
      await h.until(() => h.boundaries().length === 1, "rotated");
    } else {
      await h.until(() => h.boundaries().length === 1, "first");
      h.setControl({ promptFail: { a1: ["quota"] } });
      h.turn("two", T);
      await h.rpc("selectAccount", { threadId: T, accountLabel: "a2" });
      h.turn("three", T);
      await h.until(() => h.states().at(-1)?.accountLabel === "a2", "on a2");
    }
    await sleep(100);
    const s = h.states().at(-1);
    check(`V8.7/${transport}`, s.accountLabel === "a2" && s.switchReason === "quota" && s.preferredAccountLabel === "a2", s);
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// V10. "Don't wait"
// ---------------------------------------------------------------------------

const LONG_WAIT = "Quota exhausted; retry later. Resets in 5m0s.";

/** A thread with history sitting out a five-minute window on a1. */
async function waitingOnA1(tag, { transport = "acp", labels = ["a1", "a2"], quota = LONG_WAIT, free = true } = {}) {
  const h = await openBridge({ tag, transport, labels });
  await h.start();
  await h.runTurn("first");
  // Stream-json only waits when nobody is free at the moment of the refusal.
  if (transport === "stream-json" || !free) h.setLedger(pool(Object.fromEntries(labels.slice(1).map((l) => [l, cooled(9 * HOUR)])), labels));
  h.setControl(transport === "acp" ? { quotaMsg: quota, promptFailByLabel: { a1: ["quota"] } } : { quotaMsg: quota, promptFail: { a1: ["quota"] } });
  h.turn("ORIGINAL-REQUEST");
  await h.until(() => h.states().at(-1)?.status === "waiting-preserve", "waiting");
  return h;
}
const reopen = (h, labels = ["a1", "a2"]) => {
  const ledger = readJson(join(h.root, "accounts-state.json"));
  for (const label of labels.slice(1)) ledger.accounts[label] = entry(label);
  h.setLedger(ledger);
};

for (const transport of ["acp", "stream-json"]) {
  const id = transport === "acp" ? "V10.1" : "V10.2";
  scenario(id, async () => {
    const h = await waitingOnA1(id, { transport });
    if (transport === "stream-json") reopen(h);
    const opens = h.deltas(T, "turn.open").length;
    const ends = h.boundaries().length;
    const asked = Date.now();
    check(`${id}/accepted`, (await h.rpc("skipPreserveWait", { threadId: T })).ok);
    await h.until(() => h.spawns().includes("a2"), "start on a2", 8_000);
    const took = Date.now() - asked;
    check(`${id}/within-2s`, took < 2_600, `${took} ms`);
    await h.until(() => h.boundaries().length === ends + 1, "turn done");
    await sleep(80);
    const s = h.states().at(-1);
    const last = h.prompts().at(-1);
    check(`${id}/handoff-once`, last.home === "a2" && last.text.includes(HANDOFF) && last.text.includes("ORIGINAL-REQUEST") && h.prompts().filter((p) => p.home === "a2").length === 1, last.text.slice(0, 200));
    check(`${id}/one-turn`, h.boundaries().at(-1).status === "completed" && h.deltas(T, "turn.open").length === opens + (transport === "acp" ? 0 : 1), [opens, h.deltas(T, "turn.open").length]);
    check(`${id}/reason`, s.accountLabel === "a2" && s.switchReason === "quota" && h.replaced().length === 1 && h.replaced()[0].reason === `Account switched a1 → a2: the quota window closed on a1${resets(s.previousResetAtMs)}; the turn is being re-run on a2, ${TURN_TAIL}`, h.replaced());
    await h.close();
  });
}

scenario("V10.3", async () => {
  for (const transport of ["acp", "stream-json"]) {
    const h = await waitingOnA1(`V10.3-${transport}`, { transport, labels: LABELS3 });
    if (transport === "stream-json") reopen(h, LABELS3);
    await h.rpc("selectAccount", { threadId: T, accountLabel: "a3" });
    await h.until(() => h.states().at(-1)?.accountLabel === "a3", "on a3", 8_000);
    const s = h.states().at(-1);
    check(`V10.3/${transport}`, s.switchReason === "manual" && s.preferredAccountLabel === "a3" && !h.spawns().includes("a2"), s);
    await h.close();
  }
});

scenario("V10.4", async () => {
  const h = await waitingOnA1("V10.4", { free: false });
  await h.rpc("skipPreserveWait", { threadId: T });
  await sleep(2_300);
  check("V10.4/nowhere-to-go", h.states().at(-1).status === "waiting-preserve" && h.deltas(T, "provider.error").length === 0 && same(h.spawns(), ["a1"]), h.states().at(-1));
  reopen(h);
  await h.until(() => h.spawns().includes("a2"), "a2 opened", 5_000);
  await h.until(() => h.states().at(-1)?.accountLabel === "a2", "moved");
  check("V10.4/moves-once-free", h.states().at(-1).switchReason === "quota", h.states().at(-1));
  await h.close();
});

scenario("V10.4-timeout", async () => {
  const h = await waitingOnA1("V10.4b", { free: false, quota: "Quota exhausted; retry later. Resets in 1s." });
  await h.rpc("skipPreserveWait", { threadId: T });
  await h.until(() => h.boundaries().length === 2, "ordinary replay", 15_000);
  check("V10.4/ordinary-replay-on-a1", h.boundaries().at(-1).status === "completed" && same(new Set(h.spawns()).size, 1) && h.replaced().length === 0, h.spawns());
  await h.close();
});

scenario("V10.5", async () => {
  const h = await openBridge({ tag: "V10.5", files: {} });
  await h.start();
  await h.runTurn("first");
  await h.rpc("skipPreserveWait", { threadId: T });
  await sleep(50);
  h.setControl({ quotaMsg: LONG_WAIT, promptFailByLabel: { a1: ["quota"] } });
  h.turn("second");
  await h.until(() => h.states().at(-1)?.status === "waiting-preserve", "waiting");
  await sleep(2_300);
  check("V10.5/old-request-ignored", h.states().at(-1).status === "waiting-preserve" && same(h.spawns(), ["a1"]) && h.record().skipWaitRequestedAtMs > 0, h.states().at(-1));
  await h.close();
});

scenario("V10.6", async () => {
  // A leftover interval would show up here even though it is unref'ed.
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  for (const how of ["stop", "discard", "close"]) {
    const live = new Set();
    const { setInterval: realSet, clearInterval: realClear } = globalThis;
    globalThis.setInterval = (fn, ms, ...rest) => {
      const t = realSet(fn, ms, ...rest);
      if (ms === 1_000 && /alive/u.test(String(fn))) live.add(t);
      return t;
    };
    globalThis.clearInterval = (t) => { live.delete(t); realClear(t); };
    const h = await waitingOnA1(`V10.6-${how}`);
    const armed = live.size;
    if (how === "stop") h.send("thread/stop", { threadId: T, providerThreadId: h.pid(T), intent: "interrupt", activeTurnId: "turn-1" });
    if (how === "discard") h.send("thread/discard", { threadId: T });
    if (how === "close") {
      const realExit = process.exit;
      let exited = false;
      process.exit = () => { exited = true; };
      try {
        h.bridge.onClose?.();
        await h.until(() => exited, "bridge exit", 10_000);
      } finally {
        process.exit = realExit;
      }
    }
    await sleep(50);
    check(`V10.6/${how}-clears-the-watch`, armed === 1 && live.size === 0, [armed, live.size, timers()]);
    Object.assign(globalThis, { setInterval: realSet, clearInterval: realClear });
    await h.close();
  }
});

scenario("V10.7", async () => {
  let reads = 0;
  let stats = 0;
  const { readFileSync: realRead, statSync: realStat } = fs;
  fs.readFileSync = (path, ...rest) => {
    if (String(path).endsWith(FILE)) reads += 1;
    return realRead(path, ...rest);
  };
  fs.statSync = (path, ...rest) => {
    if (String(path).endsWith(FILE)) stats += 1;
    return realStat(path, ...rest);
  };
  syncBuiltinESMExports();
  const h = await waitingOnA1("V10.7");
  await sleep(200);
  reads = 0;
  stats = 0;
  await sleep(3_300);
  check("V10.7/stat-only", reads === 0 && stats >= 2 && stats <= 5, [reads, stats]);
  fs.readFileSync = realRead;
  fs.statSync = realStat;
  syncBuiltinESMExports();
  await h.close();
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const worker = process.env.PLUG626_SCENARIO;
if (worker !== undefined) {
  const found = scenarios.find((s) => s.id === worker);
  try {
    await found.run();
  } catch (error) {
    check(`${worker}/completed`, false, String(error?.stack ?? error).slice(0, 600));
  }
  process.stderr.write(`#RESULT ${JSON.stringify(checks)}\n`);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}

const only = process.env.PLUG626_ONLY?.split(",").map((s) => s.trim());
const chosen = scenarios.filter(({ id }) => only === undefined || only.some((o) => id === o || id.startsWith(`${o}.`) || id.startsWith(`${o}-`)));
const jobs = Number(process.env.PLUG626_JOBS) || Math.min(4, Math.max(2, availableParallelism()));
const startedAt = Date.now();
const results = [];
const queue = [...chosen];
async function runNext() {
  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
    const { id } = item;
    const t0 = Date.now();
    const { code, text } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        env: { ...process.env, PLUG626_SCENARIO: id },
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
    say(`--- ${id} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${text.split("\n").filter((l) => /^(pass|FAIL| {2}V| {2}\{|\S*Error)/u.test(l)).join("\n")}`);
  }
}
await Promise.all(Array.from({ length: jobs }, runNext));
const failed = results.filter(([, ok]) => !ok);
say(`\nPLUG-626 harness: ${results.length - failed.length}/${results.length} passed in ${((Date.now() - startedAt) / 1000).toFixed(0)}s (${chosen.length} scenarios, ${jobs} at once)`);
for (const [name] of failed) say(`  - FAILED ${name}`);
process.exit(failed.length > 0 || results.length === 0 ? 1 : 0);

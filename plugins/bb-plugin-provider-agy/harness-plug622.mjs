/**
 * Acceptance harness for PLUG-622 (provider-agy Wave 2):
 *   W1   classifyError: common words (max tokens, input token limit, unexpected token, temporary dir, EBUSY, DNS) -> undefined
 *   W2   classifyError: real auth tokens, overloaded phrases, bare "usage limit reached"
 *   W3   classifyError: framed 500 with "temporary" -> internal/500, framed 503 overloaded -> overloaded
 *   W4   Single definition of classifyError/serverErrorCode/httpStatusCodeFor in src/recovery.ts + stream-json auth_required -> 401
 *   W5   Deferred thread/resume on cooled pool (turn, keepalive, steer, unknown-session restore) -> 0 spawns
 *   W6   Lazy launch on owner after cooldown expires -> 1 spawn, session/load, original prompt, no session/replaced
 *   W7   Deferred resume + sibling: (a) sibling opens -> handoff + session/replaced; (b) sibling start fails -> failOut restores owner -> next turn loads on owner
 *   W8   Deferred thread/start on cooled pool -> temp id, 0 spawns; (a) picked opens, (b) sibling opens -> 1 spawn, original prompt, real thread/identity, 2nd turn same conv
 *   W9   Temporary id agy-deferred-<uuid>: stop + resume (cooled & open), absent from conversations-state.json & threads-state.json
 *   W10  Model switch across quota groups (3p cooled -> gemini uncooled) -> immediate launch, rateLimits -> allowed
 *   W11  Races & launch errors: 2 turns + steer order; thread/stop mid-launch; quota/validation/uncategorized launch errors
 *   W12  Boundaries: short cooldown resume; deferred resume entering wait-preserve; eligibility cooldown; parked owner; expired timer without turn
 *   W13  Unified parkAccountPermanently stamp (hot turn, thread/start, queryAcpSessionModels, overlay, open breaker, location 2h)
 *   W14  queryAcpSessionModels: distinct ctl-models-<pid>-<n>.ndjson sequential & concurrent, cleanup, no 14s timers left, spawn error & early death < 2s
 *   W15  Character-by-character & space-boundary quota text refusal (Individual, Third-party, 5-hour third-party usage limit, variants, no Resets in, direct mode)
 *   W16  False-positive protection (prose, >300 chars, multiline, quote, mid-paragraph, marker + tool call)
 *
 * Strictly offline (fake-agy-acp.mjs & fake-agy.mjs), synthetic labels only (a1/a2/a3, thr_demo).
 * Never invokes real `agy`.
 * Usage: node harness-plug622.mjs   (or PLUG622_ONLY=W1,W5 node harness-plug622.mjs)
 */
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.endsWith(".ts")
    ) {
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const accountsMod = await import(new URL("./src/accounts.ts", import.meta.url).href);
const recoveryMod = await import(new URL("./src/recovery.ts", import.meta.url).href);

const {
  AGENT_QUOTA_MAX_LEN,
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
  isAgentMarkerCandidate,
  isAgentQuotaCandidate,
  isAgentQuotaMessage,
} = accountsMod;
const { classifyError, httpStatusCodeFor, serverErrorCode } = recoveryMod;

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const onlyFilter = process.env.PLUG622_ONLY
  ? new Set(process.env.PLUG622_ONLY.split(",").map((s) => s.trim()))
  : null;
const want = (id) => onlyFilter === null || onlyFilter.has(id);

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok)]);
  say(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
};

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);

let lastMessages = [];
async function waitFor(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(25);
  }
  say(`TIMEOUT ${label}; recent messages:`);
  for (const m of lastMessages.slice(-15)) {
    say(`  ${JSON.stringify(m).slice(0, 320)}`);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
const fakeStream = new URL("./fake-agy.mjs", import.meta.url).pathname;
const distHostUrl = new URL("./dist/host.js", import.meta.url).href;

function makeShim(dir, targetScript, name = "agy-bin") {
  const shimPath = join(dir, name);
  writeFileSync(
    shimPath,
    `#!/bin/sh\nexec "${process.execPath}" "${targetScript}" "$@"\n`,
  );
  chmodSync(shimPath, 0o755);
  return shimPath;
}

function makePoolHomes(dataDir, labels) {
  for (const label of labels) {
    const cli = join(dataDir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(
      join(cli, "antigravity-oauth-token"),
      '{"auth_method":"consumer"}\n',
    );
  }
}

async function createBridgeHarness(opts) {
  const {
    tag,
    transport = "acp",
    accounts = ["a1", "a2"],
    env = {},
    control = {},
    models = null,
    ledger = null,
    conversations = null,
    threads = null,
    existingRoot = null,
    customShimPath = null,
  } = opts;
  const root =
    existingRoot ?? trackedMkdtemp(join(tmpdir(), `agy-plug622-${tag}-`));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const shim =
    customShimPath ??
    makeShim(root, transport === "acp" ? fakeAcp : fakeStream);
  const transcriptPath = join(root, "transcript.ndjson");
  const controlPath = join(root, "control.json");
  const releasePath = join(root, "release.flag");
  if (!existingRoot || Object.keys(control).length > 0) {
    writeJson(controlPath, control);
  }
  if (accounts.length > 0 && !existingRoot) {
    makePoolHomes(root, accounts);
  }
  if (models !== null) {
    writeJson(join(root, "accounts-models.json"), models);
  }
  if (ledger !== null) {
    writeJson(join(root, "accounts-state.json"), ledger);
  }
  if (conversations !== null) {
    writeJson(join(root, "conversations-state.json"), conversations);
  }
  if (threads !== null) {
    writeJson(join(root, "threads-state.json"), threads);
  }

  const savedEnv = {};
  const setEnv = (k, v) => {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  setEnv("AGY_PATH", shim);
  setEnv("AGY_TRANSPORT", transport);
  setEnv("AGY_CLIPROXY", "0");
  setEnv("AGY_QUOTA_PROBE", "0");
  setEnv("AGY_FAKE_TRANSCRIPT", transcriptPath);
  setEnv("AGY_FAKE_CONTROL", controlPath);
  setEnv("AGY_FAKE_RELEASE", releasePath);
  setEnv("AGY_AUTO_RETRY_MAX", "2");
  setEnv("AGY_AUTO_RETRY_MAX_WAIT_MS", "3300000");
  setEnv("AGY_PRESERVE_CONTEXT_MAX_WAIT_MS", "900000");
  setEnv("AGY_FAKE_QUOTA_MSG", "Quota exhausted; retry later. Resets in 2h30m.");
  for (const [k, v] of Object.entries(env)) setEnv(k, v);

  const messages = [];
  lastMessages = messages;
  const originalWrite = process.stdout.write.bind(process.stdout);
  let stdoutTail = "";
  process.stdout.write = (chunk) => {
    stdoutTail += typeof chunk === "string" ? chunk : chunk.toString();
    for (;;) {
      const nl = stdoutTail.indexOf("\n");
      if (nl === -1) break;
      const line = stdoutTail.slice(0, nl);
      stdoutTail = stdoutTail.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
    return true;
  };

  const mod = await import(
    `${distHostUrl}?plug622-${tag}-${Date.now()}-${Math.random()}`
  );
  const bridge = mod.experimental_providerBridge;
  bridge.start?.({
    pluginId: "provider-agy",
    dataDir: root,
    tempDir: root,
  });

  let nextId = 1;
  let nextCreq = 1;
  const id = () => nextId++;
  const creqAlphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  const creq = (prefix = "aa") => {
    const n = nextCreq++;
    const a = creqAlphabet[Math.floor(n / 31) % 31];
    const b = creqAlphabet[n % 31];
    const p = prefix
      .replace(/[^23456789abcdefghjkmnpqrstuvwxyz]/gu, "a")
      .slice(0, 2)
      .padEnd(2, "a");
    return `creq_${p}${a}${b}aaaaaa`;
  };
  const send = (obj) => bridge.handleLine(JSON.stringify(obj));

  const setControl = (patch) => {
    const cur = readJson(controlPath) ?? {};
    Object.assign(cur, patch);
    writeJson(controlPath, cur);
  };
  const writeLedger = (value) => {
    writeJson(join(root, "accounts-state.json"), value);
    try {
      unlinkSync(join(root, "accounts-overlay.json"));
    } catch {}
  };
  const readLedger = () => readJson(join(root, "accounts-state.json"));
  const readOverlay = () => readJson(join(root, "accounts-overlay.json"));
  const readConversations = () => readJson(join(root, "conversations-state.json"));
  const readThreads = () => readJson(join(root, "threads-state.json"));
  const transcript = () => {
    try {
      return readFileSync(transcriptPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const initSpawns = () => transcript().filter((e) => e.method === "initialize");
  const replies = (reqId) => messages.filter((m) => m.id === reqId);
  const deltaPackets = (threadId) =>
    messages
      .filter(
        (m) => m.method === "thread/delta" && m.params?.threadId === threadId,
      )
      .map((m) => m.params.deltas ?? []);
  const deltas = (threadId) => deltaPackets(threadId).flat();
  const boundaries = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "turn.boundary");
  const perrors = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "provider.error");
  const rateLimits = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "provider.rateLimits");
  const warnings = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "provider.warning");
  const accepted = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "input.accepted");
  const textDeltas = (threadId) =>
    deltas(threadId).filter(
      (d) => d.kind === "item.textDelta" && d.channel === "agentMessage",
    );
  const identities = (threadId) =>
    messages.filter(
      (m) => m.method === "thread/identity" && m.params?.threadId === threadId,
    );
  const replaced = (threadId) =>
    messages.filter(
      (m) => m.method === "session/replaced" && m.params?.threadId === threadId,
    );

  const pol = {
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  const latestProviderId = new Map();
  const trackProviderId = (threadId, pid) => {
    if (typeof pid === "string" && pid.length > 0) {
      latestProviderId.set(threadId, pid);
    }
  };
  const providerIdOf = (threadId) => {
    const idMsgs = identities(threadId);
    if (idMsgs.length > 0) {
      const last = idMsgs.at(-1)?.params?.providerThreadId;
      if (typeof last === "string" && last.length > 0) return last;
    }
    return latestProviderId.get(threadId) ?? threadId;
  };
  const startThread = async (threadId, extraOpts = {}) => {
    const rid = id();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "thread/start",
      params: {
        threadId,
        cwd: ws,
        options: { model: "fake-model", ...pol, ...extraOpts },
        instructionMode: "append",
      },
    });
    await waitFor(
      () => replies(rid).length === 1,
      15_000,
      `${tag}:${threadId}:start`,
    );
    const reply = replies(rid)[0];
    trackProviderId(threadId, reply?.result?.providerThreadId);
    return reply;
  };
  const resumeThread = async (threadId, providerThreadId, extraOpts = {}) => {
    const rid = id();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "thread/resume",
      params: {
        threadId,
        cwd: ws,
        providerThreadId,
        options: { model: "fake-model", ...pol, ...extraOpts },
        instructionMode: "append",
      },
    });
    await waitFor(
      () => replies(rid).length === 1,
      15_000,
      `${tag}:${threadId}:resume`,
    );
    const reply = replies(rid)[0];
    trackProviderId(threadId, reply?.result?.providerThreadId ?? providerThreadId);
    return reply;
  };
  const sendTurn = (threadId, text, extraOpts = {}, explicitCreq = null) => {
    const rid = id();
    const c = explicitCreq ?? creq("tu");
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId: providerIdOf(threadId),
        clientRequestId: c,
        input: [{ type: "text", text }],
        options: { model: "fake-model", ...pol, ...extraOpts },
      },
    });
    return { rid, creq: c };
  };
  const sendSteer = (threadId, text, extraOpts = {}, explicitCreq = null) => {
    const rid = id();
    const c = explicitCreq ?? creq("st");
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/steer",
      params: {
        threadId,
        providerThreadId: providerIdOf(threadId),
        clientRequestId: c,
        input: [{ type: "text", text }],
        options: { model: "fake-model", ...pol, ...extraOpts },
      },
    });
    return { rid, creq: c };
  };
  const stopThread = async (threadId) => {
    const rid = id();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "thread/stop",
      params: {
        threadId,
        providerThreadId: providerIdOf(threadId),
        intent: "interrupt",
        activeTurnId: "turn-1",
      },
    });
    await waitFor(
      () => replies(rid).length === 1,
      10_000,
      `${tag}:${threadId}:stop`,
    );
    return replies(rid)[0];
  };
  const close = async () => {
    try {
      bridge.stop?.();
    } catch {}
    await sleep(150);
    process.stdout.write = originalWrite;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  return {
    root,
    ws,
    shim,
    transcriptPath,
    controlPath,
    bridge,
    messages,
    id,
    creq,
    send,
    setControl,
    writeLedger,
    readLedger,
    readOverlay,
    readConversations,
    readThreads,
    transcript,
    initSpawns,
    replies,
    deltaPackets,
    deltas,
    boundaries,
    perrors,
    rateLimits,
    warnings,
    accepted,
    textDeltas,
    identities,
    replaced,
    startThread,
    resumeThread,
    sendTurn,
    sendSteer,
    stopThread,
    close,
  };
}

function isQuotaPacketP19(pkt) {
  if (!Array.isArray(pkt) || pkt.length < 4) return false;
  const rlIdx = pkt.findIndex(
    (d) =>
      d.kind === "provider.rateLimits" &&
      d.rateLimits?.status === "blocked" &&
      typeof d.rateLimits?.windows?.[0]?.resetsAtMs === "number" &&
      d.rateLimits.windows[0].resetsAtMs > Date.now() - 60_000,
  );
  const openIdx = pkt.findIndex((d) => d.kind === "turn.open");
  const errIdx = pkt.findIndex(
    (d) =>
      d.kind === "provider.error" &&
      d.settlesTurn === false &&
      d.errorInfo?.category === "rate-limit" &&
      d.errorInfo?.httpStatusCode === 429,
  );
  const bndIdx = pkt.findIndex(
    (d) => d.kind === "turn.boundary" && d.status === "failed",
  );
  return rlIdx === 0 && openIdx > rlIdx && errIdx > openIdx && bndIdx > errIdx;
}

const TWO_H = 2 * 60 * 60 * 1_000;
const defaultModels = (labels, list = [{ id: "fake-model", displayName: "Fake Model" }]) => {
  const accounts = {};
  const atMs = Date.now();
  for (const l of labels) {
    accounts[l] = { models: list, atMs, unsupported: {} };
  }
  return { accounts };
};

// ============================================================================
// W1 — Common words must NOT classify as unauthorized or overloaded
// ============================================================================
if (want("W1")) {
  const w1Cases = [
    "max tokens exceeded",
    "input token limit exceeded",
    "input token count (1200000) exceeds the maximum",
    "Unexpected token < in JSON at position 0",
    "mkdir temporary directory failed",
    "EBUSY: resource busy or locked",
    "temporary failure in name resolution",
  ];
  for (const msg of w1Cases) {
    const a = classifyError(msg, { toolError: false });
    const b = classifyError(msg, { toolError: true });
    check(
      `W1/common-word:${msg.slice(0, 32)}`,
      a === undefined && b === undefined,
      `normal=${String(a)} tool=${String(b)}`,
    );
  }
}

// ============================================================================
// W2 — Real auth token phrases, overloaded phrases, usage limit reached
// ============================================================================
if (want("W2")) {
  const authCases = [
    "invalid token",
    "expired token",
    "missing token",
    "access token",
    "refresh token",
    "oauth token",
    "auth token",
    "authentication token",
    "bearer token",
    "token expired",
    "Token has been expired or revoked",
    "auth_required",
  ];
  for (const msg of authCases) {
    const cat = classifyError(msg);
    check(
      `W2/auth:${msg}`,
      cat === "unauthorized" && httpStatusCodeFor(cat, msg) === 401,
      `cat=${String(cat)}`,
    );
  }
  const overloadedCases = [
    "temporarily unavailable",
    "temporarily overloaded",
    "server is busy",
    "service is currently busy",
    "model is busy",
  ];
  for (const msg of overloadedCases) {
    const cat = classifyError(msg);
    check(
      `W2/overloaded:${msg}`,
      cat === "overloaded" && httpStatusCodeFor(cat, msg) === 503,
      `cat=${String(cat)}`,
    );
  }
  const ulr = classifyError("⚠ 5-hour third-party usage limit reached.");
  check(
    "W2/rate-limit:usage-limit-reached-no-reset",
    ulr === "rate-limit" && httpStatusCodeFor(ulr) === 429,
    `cat=${String(ulr)}`,
  );
}

// ============================================================================
// W3 — Framed 500 with "temporary" vs framed 503 overloaded
// ============================================================================
if (want("W3")) {
  const m500 = "API error (attempt 1): INTERNAL (code 500): temporary";
  const c500 = classifyError(m500);
  check(
    "W3/framed-500-temporary-is-internal",
    c500 === "internal" &&
      serverErrorCode(m500) === 500 &&
      httpStatusCodeFor(c500, m500) === 500,
    `cat=${String(c500)} code=${String(httpStatusCodeFor(c500, m500))}`,
  );
  const m503 = "API error (attempt 1): UNAVAILABLE (code 503): The model is overloaded.";
  const c503 = classifyError(m503);
  check(
    "W3/framed-503-overloaded",
    c503 === "overloaded" && httpStatusCodeFor(c503, m503) === 503,
    `cat=${String(c503)}`,
  );
}

// ============================================================================
// W4 — Single definition in src/recovery.ts + stream-json auth_required -> 401
// ============================================================================
if (want("W4")) {
  const srcDir = new URL("./src", import.meta.url).pathname;
  const tsFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
  for (const fn of [
    "function classifyError",
    "function serverErrorCode",
    "function httpStatusCodeFor",
  ]) {
    const hits = [];
    for (const f of tsFiles) {
      const content = readFileSync(join(srcDir, f), "utf8");
      const matches = content.match(new RegExp(`\\b${fn}\\b`, "gu")) ?? [];
      for (let i = 0; i < matches.length; i++) hits.push(f);
    }
    check(
      `W4/single-def:${fn}`,
      hits.length === 1 && hits[0] === "recovery.ts",
      `hits=${JSON.stringify(hits)}`,
    );
  }
  // Stream-json transport receives bare auth_required -> unauthorized + 401
  const fakeAuthStream = trackedMkdtemp(join(tmpdir(), "agy-plug622-w4-"));
  const fakeScript = join(fakeAuthStream, "fake-auth-stream.mjs");
  writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
out({ event: "init", conversation_id: "sj-w4", init: { model: "fake-model", cwd: process.cwd(), tools: [], permission_mode: "always-proceed" } });
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  out({ event: "step_update", step_update: { conversation_id: "sj-w4", step_index: 0, state: "DONE", step_type: "user_input" } });
  out({ event: "result", result: { conversation_id: "sj-w4", status: "ERROR", response: "", error: "auth_required", num_turns: 1, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 } } });
});
`,
  );
  const h = await createBridgeHarness({
    tag: "w4-stream",
    transport: "stream-json",
    accounts: [],
    customShimPath: makeShim(fakeAuthStream, fakeScript, "agy-auth-sj"),
  });
  try {
    const started = await h.startThread("thr_demo");
    const rid = h.id();
    h.send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/start",
      params: {
        threadId: "thr_demo",
        providerThreadId: started.result.providerThreadId,
        clientRequestId: h.creq("w4"),
        input: [{ type: "text", text: "hello" }],
        options: { model: "fake-model", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null },
      },
    });
    await waitFor(
      () => h.perrors("thr_demo").length > 0,
      10_000,
      "W4 stream-json auth_required error",
    );
    const err = h.perrors("thr_demo")[0];
    check(
      "W4/stream-json-auth-required-401",
      err?.errorInfo?.category === "unauthorized" &&
        err?.errorInfo?.httpStatusCode === 401,
      JSON.stringify(err),
    );
  } finally {
    await h.close();
  }
}

// ============================================================================
// W5 & W6 — Deferred thread/resume (0 spawns) + lazy launch on owner
// ============================================================================
if (want("W5") || want("W6")) {
  const now = Date.now();
  const convId = "fake-acp-w5-a1";
  const h = await createBridgeHarness({
    tag: "w5-w6",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convId]: "a1" } },
  });
  try {
    const resReply = await h.resumeThread("thr_demo", convId);
    check(
      "W5/resume-deferred-no-spawn",
      resReply.result?.providerThreadId === convId &&
        resReply.result?.sessionRestorable === true &&
        h.initSpawns().length === 0,
      `reply=${JSON.stringify(resReply)} spawns=${h.initSpawns().length}`,
    );

    // Ordinary turn on cooled pool
    const t1 = h.sendTurn("thr_demo", "ordinary turn on cooled pool");
    await waitFor(() => h.replies(t1.rid).length === 1 && h.boundaries("thr_demo").length === 1, 10_000, "W5 turn 1");
    const pkt1 = h.deltaPackets("thr_demo").at(-1);
    check(
      "W5/turn-quota-packet-zero-spawns",
      h.replies(t1.rid)[0].error === undefined &&
        isQuotaPacketP19(pkt1) &&
        h.accepted("thr_demo").length === 0 &&
        h.initSpawns().length === 0,
      `reply=${JSON.stringify(h.replies(t1.rid)[0])} spawns=${h.initSpawns().length} acc=${h.accepted("thr_demo").length}`,
    );

    // Keepalive ping on cooled pool
    const tKa = h.sendTurn("thr_demo", "[orchestrator:keepalive] ping");
    await waitFor(() => h.replies(tKa.rid).length === 1 && h.boundaries("thr_demo").length === 2, 10_000, "W5 keepalive");
    check(
      "W5/keepalive-completed-warning-zero-spawns",
      h.boundaries("thr_demo")[1]?.status === "completed" &&
        h.warnings("thr_demo").length >= 1 &&
        h.initSpawns().length === 0,
      `bnd=${JSON.stringify(h.boundaries("thr_demo")[1])} spawns=${h.initSpawns().length}`,
    );

    // Steer on cooled pool
    const accBeforeSteer = h.accepted("thr_demo").length;
    const tSt = h.sendSteer("thr_demo", "steered while cooled");
    await waitFor(() => h.replies(tSt.rid).length === 1 && h.boundaries("thr_demo").length === 3, 10_000, "W5 steer");
    const pktSteer = h.deltaPackets("thr_demo").at(-1);
    check(
      "W5/steer-quota-packet-zero-spawns",
      h.replies(tSt.rid)[0].error === undefined &&
        isQuotaPacketP19(pktSteer) &&
        h.accepted("thr_demo").length === accBeforeSteer &&
        h.initSpawns().length === 0,
      `reply=${JSON.stringify(h.replies(tSt.rid)[0])} spawns=${h.initSpawns().length}`,
    );

    // W6: a1 opens up -> lazy launch on owner with session/load and original prompt
    if (want("W6")) {
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
          a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        },
      });
      const t2 = h.sendTurn("thr_demo", "real work after cooldown");
      await waitFor(
        () => h.boundaries("thr_demo").length === 4,
        15_000,
        "W6 turn after cooldown",
      );
      const tr = h.transcript();
      const loads = tr.filter((e) => e.method === "session/load");
      const prompts = tr.filter((e) => e.method === "session/prompt");
      const promptStr = JSON.stringify(prompts[0]?.params?.prompt ?? "");
      check(
        "W6/lazy-launch-on-owner-session-load",
        h.initSpawns().length === 1 &&
          loads.length === 1 &&
          loads[0].home === "a1" &&
          loads[0].params?.sessionId === convId &&
          promptStr.includes("real work after cooldown") &&
          !promptStr.includes("[quota-rotation-handoff]") &&
          h.replaced("thr_demo").length === 0 &&
          h.boundaries("thr_demo")[3]?.status === "completed",
        `spawns=${h.initSpawns().length} loads=${loads.length} replaced=${h.replaced("thr_demo").length} status=${h.boundaries("thr_demo")[3]?.status}`,
      );
    }
  } finally {
    await h.close();
  }

  // W5 unknown-session restore after wrapper restart (0 spawns)
  if (want("W5")) {
    const hUnk = await createBridgeHarness({
      tag: "w5-unknown",
      accounts: ["a1", "a2"],
      models: defaultModels(["a1", "a2"]),
      ledger: {
        accounts: {
          a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
          a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        },
      },
      conversations: { conversations: { [convId]: "a1" } },
    });
    try {
      // Seed threads-state.json as if wrapper restarted
      writeJson(join(hUnk.root, "threads-state.json"), {
        threads: {
          thr_demo: { cwd: hUnk.ws, providerThreadId: convId, atMs: now },
        },
      });
      const unkRid = hUnk.id();
      hUnk.send({
        jsonrpc: "2.0",
        id: unkRid,
        method: "turn/start",
        params: {
          threadId: "thr_demo",
          clientRequestId: hUnk.creq("un"),
          input: [{ type: "text", text: "turn after restart on cooled pool" }],
          options: {
            model: "fake-model",
            permissionMode: "full",
            permissionScope: "full",
            approvalReviewer: null,
            permissionEscalation: null,
          },
        },
      });
      const tUnk = { rid: unkRid };
      await waitFor(
        () => hUnk.replies(tUnk.rid).length === 1 && hUnk.boundaries("thr_demo").length === 1,
        10_000,
        "W5 unknown-session turn",
      );
      const pktUnk = hUnk.deltaPackets("thr_demo").at(-1);
      check(
        "W5/unknown-session-deferred-zero-spawns",
        hUnk.replies(tUnk.rid)[0].error === undefined &&
          isQuotaPacketP19(pktUnk) &&
          hUnk.accepted("thr_demo").length === 0 &&
          hUnk.initSpawns().length === 0,
        `reply=${JSON.stringify(hUnk.replies(tUnk.rid)[0])} spawns=${hUnk.initSpawns().length}`,
      );
    } finally {
      await hUnk.close();
    }
  }
}

// ============================================================================
// W7 — Deferred resume + sibling: (a) sibling opens; (b) sibling start fails -> owner opens
// ============================================================================
if (want("W7")) {
  const now = Date.now();
  const convA = "fake-acp-w7a-a1";
  const hA = await createBridgeHarness({
    tag: "w7a",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convA]: "a1" } },
  });
  try {
    await hA.resumeThread("thr_demo", convA);
    hA.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
      },
    });
    hA.sendTurn("thr_demo", "unique-goal-w7a");
    await waitFor(() => hA.boundaries("thr_demo").length === 1, 15_000, "W7a turn");
    const tr = hA.transcript();
    const prompts = tr.filter((e) => e.method === "session/prompt");
    const pText = JSON.stringify(prompts[0]?.params?.prompt ?? "");
    check(
      "W7a/resume-sibling-handoff",
      hA.initSpawns().length === 1 &&
        hA.initSpawns()[0].home === "a2" &&
        pText.includes("[quota-rotation-handoff]") &&
        pText.includes("GOAL") &&
        pText.includes("unique-goal-w7a") &&
        hA.replaced("thr_demo").length === 1 &&
        hA.boundaries("thr_demo")[0]?.status === "completed",
      `spawns=${hA.initSpawns().length} label=${hA.initSpawns()[0]?.home} replaced=${hA.replaced("thr_demo").length}`,
    );
  } finally {
    await hA.close();
  }

  // W7(b): a2 opens, a2 thread/start fails -> quota refusal without session/replaced; then a1 opens -> session/load on a1
  const convB = "fake-acp-w7b-a1";
  const hB = await createBridgeHarness({
    tag: "w7b",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startFailByLabel: { a2: "generic" } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convB]: "a1" } },
  });
  try {
    await hB.resumeThread("thr_demo", convB);
    hB.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
      },
    });
    const t1 = hB.sendTurn("thr_demo", "turn-when-a2-fails");
    await waitFor(
      () => hB.replies(t1.rid).length === 1 && hB.boundaries("thr_demo").length === 1,
      15_000,
      "W7b failed sibling start",
    );
    const pkt1 = hB.deltaPackets("thr_demo").at(-1);
    check(
      "W7b/sibling-fail-quota-refusal-no-replaced",
      isQuotaPacketP19(pkt1) && hB.replaced("thr_demo").length === 0,
      `replaced=${hB.replaced("thr_demo").length} status=${hB.boundaries("thr_demo")[0]?.status}`,
    );

    // Now a1 opens up -> next turn must session/load convB on a1 with original prompt
    hB.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    });
    hB.sendTurn("thr_demo", "after-owner-reopens-w7b");
    await waitFor(
      () => hB.boundaries("thr_demo").length === 2,
      15_000,
      "W7b owner recovers",
    );
    const loads = hB.transcript().filter((e) => e.method === "session/load");
    const prompts = hB.transcript().filter((e) => e.method === "session/prompt");
    const pText = JSON.stringify(prompts.at(-1)?.params?.prompt ?? "");
    check(
      "W7b/owner-restored-session-load-original-prompt",
      loads.length === 1 &&
        loads[0].home === "a1" &&
        loads[0].params?.sessionId === convB &&
        pText.includes("after-owner-reopens-w7b") &&
        !pText.includes("[quota-rotation-handoff]") &&
        hB.replaced("thr_demo").length === 0 &&
        hB.boundaries("thr_demo")[1]?.status === "completed",
      `loads=${JSON.stringify(loads.map((l) => ({ label: l.home, sid: l.params?.sessionId })))} replaced=${hB.replaced("thr_demo").length}`,
    );
  } finally {
    await hB.close();
  }
}

// ============================================================================
// W8 — Deferred thread/start: (a) picked opens; (b) sibling opens; 2nd turn same conv
// ============================================================================
if (want("W8")) {
  const now = Date.now();
  // (a) picked account (a1) opens
  const hA = await createBridgeHarness({
    tag: "w8a",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    const startReply = await hA.startThread("thr_demo");
    const tempId = startReply.result?.providerThreadId ?? "";
    check(
      "W8a/start-deferred-temp-id-zero-spawns",
      tempId.startsWith("agy-deferred-") && hA.initSpawns().length === 0,
      `tempId=${tempId} spawns=${hA.initSpawns().length}`,
    );
    const tFail = hA.sendTurn("thr_demo", "turn-while-cooled");
    await waitFor(() => hA.replies(tFail.rid).length === 1 && hA.boundaries("thr_demo").length === 1, 10_000, "W8a fail turn");
    check(
      "W8a/cooled-turn-zero-spawns",
      isQuotaPacketP19(hA.deltaPackets("thr_demo").at(-1)) && hA.initSpawns().length === 0,
      `spawns=${hA.initSpawns().length}`,
    );
    // Open picked account (a1)
    hA.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    });
    hA.sendTurn("thr_demo", "first-real-turn-w8a");
    await waitFor(() => hA.boundaries("thr_demo").length === 2, 15_000, "W8a turn 1");
    const ids = hA.identities("thr_demo").map((m) => m.params?.providerThreadId);
    const realId = ids.find((x) => typeof x === "string" && !x.startsWith("agy-deferred-"));
    const p1 = JSON.stringify(hA.transcript().filter((e) => e.method === "session/prompt")[0]?.params?.prompt ?? "");
    check(
      "W8a/picked-opens-no-handoff-real-identity",
      hA.initSpawns().length === 1 &&
        hA.initSpawns()[0].home === "a1" &&
        typeof realId === "string" &&
        p1.includes("first-real-turn-w8a") &&
        !p1.includes("[quota-rotation-handoff]") &&
        hA.replaced("thr_demo").length === 0 &&
        hA.boundaries("thr_demo")[1]?.status === "completed",
      `spawns=${hA.initSpawns().length} realId=${String(realId)} replaced=${hA.replaced("thr_demo").length}`,
    );
    // Second turn must reuse same conversation (no 2nd spawn)
    hA.sendTurn("thr_demo", "second-turn-same-conv-w8a");
    await waitFor(() => hA.boundaries("thr_demo").length === 3, 15_000, "W8a turn 2");
    check(
      "W8a/second-turn-reuses-same-conv",
      hA.initSpawns().length === 1 &&
        hA.transcript().filter((e) => e.method === "session/new").length === 1 &&
        hA.boundaries("thr_demo")[2]?.status === "completed",
      `spawns=${hA.initSpawns().length} news=${hA.transcript().filter((e) => e.method === "session/new").length}`,
    );
  } finally {
    await hA.close();
  }

  // (b) sibling (a2) opens while picked (a1) stays cooled
  const hB = await createBridgeHarness({
    tag: "w8b",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    const startReply = await hB.startThread("thr_demo");
    check(
      "W8b/start-deferred",
      (startReply.result?.providerThreadId ?? "").startsWith("agy-deferred-") &&
        hB.initSpawns().length === 0,
      `reply=${JSON.stringify(startReply)}`,
    );
    // First fail while cooled so rateLimitsBlocked is true
    const tFail = hB.sendTurn("thr_demo", "fail-first-w8b");
    await waitFor(() => hB.replies(tFail.rid).length === 1 && hB.boundaries("thr_demo").length === 1, 10_000, "W8b fail turn");
    // Open a2 only
    hB.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    });
    hB.sendTurn("thr_demo", "first-real-turn-w8b");
    await waitFor(() => hB.boundaries("thr_demo").length === 2, 15_000, "W8b turn 1 on a2");
    const p1 = JSON.stringify(hB.transcript().filter((e) => e.method === "session/prompt")[0]?.params?.prompt ?? "");
    const ids = hB.identities("thr_demo").map((m) => m.params?.providerThreadId);
    const realId = ids.find((x) => typeof x === "string" && !x.startsWith("agy-deferred-"));
    check(
      "W8b/sibling-opens-no-handoff-no-replaced",
      hB.initSpawns().length === 1 &&
        hB.initSpawns()[0].home === "a2" &&
        typeof realId === "string" &&
        p1.includes("first-real-turn-w8b") &&
        !p1.includes("[quota-rotation-handoff]") &&
        hB.replaced("thr_demo").length === 0 &&
        hB.rateLimits("thr_demo").at(-1)?.rateLimits?.status === "allowed" &&
        hB.boundaries("thr_demo")[1]?.status === "completed",
      `spawns=${hB.initSpawns().length} label=${hB.initSpawns()[0]?.home} replaced=${hB.replaced("thr_demo").length} rl=${hB.rateLimits("thr_demo").at(-1)?.rateLimits?.status}`,
    );
    // Second turn in same conv on a2
    hB.sendTurn("thr_demo", "second-turn-w8b");
    await waitFor(() => hB.boundaries("thr_demo").length === 3, 15_000, "W8b turn 2");
    check(
      "W8b/second-turn-same-conv",
      hB.initSpawns().length === 1 &&
        hB.transcript().filter((e) => e.method === "session/new").length === 1 &&
        hB.boundaries("thr_demo")[2]?.status === "completed",
      `spawns=${hB.initSpawns().length} news=${hB.transcript().filter((e) => e.method === "session/new").length}`,
    );
  } finally {
    await hB.close();
  }
}

// ============================================================================
// W9 — Temporary id agy-deferred-<uuid> in thread/resume + state files clean
// ============================================================================
if (want("W9")) {
  const now = Date.now();
  const h = await createBridgeHarness({
    tag: "w9",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    const startReply = await h.startThread("thr_demo");
    const tempId = startReply.result?.providerThreadId ?? "";
    const convBefore = JSON.stringify(h.readConversations() ?? {});
    const thrBefore = JSON.stringify(h.readThreads() ?? {});
    check(
      "W9/no-temp-id-in-state-after-start",
      tempId.startsWith("agy-deferred-") &&
        !convBefore.includes("agy-deferred-") &&
        !thrBefore.includes("agy-deferred-"),
      `conv=${convBefore} thr=${thrBefore}`,
    );
    await h.stopThread("thr_demo");

    // Resume with tempId while pool still cooled -> 0 spawns, no tempId persisted
    const resCooled = await h.resumeThread("thr_demo", tempId);
    const thrAfterCooled = JSON.stringify(h.readThreads() ?? {});
    check(
      "W9/resume-temp-id-cooled-zero-spawns",
      (resCooled.result?.providerThreadId ?? "").startsWith("agy-deferred-") &&
        h.initSpawns().length === 0 &&
        !thrAfterCooled.includes("agy-deferred-"),
      `reply=${JSON.stringify(resCooled)} spawns=${h.initSpawns().length} thr=${thrAfterCooled}`,
    );
    await h.stopThread("thr_demo");

    // Open pool -> resume with tempId -> session/new on pool account, NO session/load, NO direct
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    });
    const resOpen = await h.resumeThread("thr_demo", tempId);
    const realId = resOpen.result?.providerThreadId ?? "";
    const tr = h.transcript();
    const convAfter = JSON.stringify(h.readConversations() ?? {});
    const thrAfter = JSON.stringify(h.readThreads() ?? {});
    check(
      "W9/resume-temp-id-open-starts-pool-session-new",
      !realId.startsWith("agy-deferred-") &&
        realId.length > 0 &&
        tr.filter((e) => e.method === "session/new").length === 1 &&
        tr.filter((e) => e.method === "session/load").length === 0 &&
        tr.filter((e) => e.method === "initialize")[0]?.home === "a1" &&
        !convAfter.includes("agy-deferred-") &&
        !thrAfter.includes("agy-deferred-"),
      `realId=${realId} label=${tr.filter((e) => e.method === "initialize")[0]?.home} loads=${tr.filter((e) => e.method === "session/load").length}`,
    );
  } finally {
    await h.close();
  }
}

// ============================================================================
// W10 — Model switch from cooled 3p group to uncooled gemini group
// ============================================================================
if (want("W10")) {
  const now = Date.now();
  const convId = "fake-acp-w10-a1";
  const twoGroupModels = [
    { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" },
    { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
  ];
  const h = await createBridgeHarness({
    tag: "w10",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"], twoGroupModels),
    control: {
      modelsByLabel: {
        a1: twoGroupModels.map((m) => [m.id, m.displayName]),
        a2: twoGroupModels.map((m) => [m.id, m.displayName]),
      },
    },
    ledger: {
      accounts: {
        a1: {
          cooldownUntilMs: now + TWO_H,
          quotaCooldowns: { "3p": now + TWO_H },
          lastUsedMs: now - 10_000,
          lastError: "3p quota",
          priority: 10,
        },
        a2: {
          cooldownUntilMs: now + TWO_H,
          quotaCooldowns: { "3p": now + TWO_H },
          lastUsedMs: now - 20_000,
          lastError: "3p quota",
          priority: 10,
        },
      },
    },
    conversations: { conversations: { [convId]: "a1" } },
  });
  try {
    await h.resumeThread("thr_demo", convId, { model: "claude-sonnet-4-5" });
    const t1 = h.sendTurn("thr_demo", "claude turn while 3p cooled", {
      model: "claude-sonnet-4-5",
    });
    await waitFor(
      () => h.replies(t1.rid).length === 1 && h.boundaries("thr_demo").length === 1,
      10_000,
      "W10 turn 1 claude",
    );
    check(
      "W10/claude-cooled-zero-spawns",
      isQuotaPacketP19(h.deltaPackets("thr_demo").at(-1)) &&
        h.initSpawns().length === 0,
      `spawns=${h.initSpawns().length}`,
    );

    // Switch to gemini-2.5-pro -> runs immediately on a1, rateLimits becomes allowed
    h.sendTurn("thr_demo", "gemini turn uncooled", { model: "gemini-2.5-pro" });
    await waitFor(
      () => h.boundaries("thr_demo").length === 2,
      15_000,
      "W10 turn 2 gemini",
    );
    check(
      "W10/gemini-runs-immediately-rateLimits-allowed",
      h.initSpawns().length === 1 &&
        h.initSpawns()[0].home === "a1" &&
        h.rateLimits("thr_demo").at(-1)?.rateLimits?.status === "allowed" &&
        h.boundaries("thr_demo")[1]?.status === "completed",
      `spawns=${h.initSpawns().length} rl=${h.rateLimits("thr_demo").at(-1)?.rateLimits?.status} status=${h.boundaries("thr_demo")[1]?.status}`,
    );
  } finally {
    await h.close();
  }
}

// ============================================================================
// W11 — Races (2 turns + steer, stop during launch) & launch errors
// ============================================================================
if (want("W11")) {
  const now = Date.now();
  // (a) Two turns + steer right after opening -> 1 spawn, order preserved
  const hOrd = await createBridgeHarness({
    tag: "w11-order",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startDelayMsByLabel: { a1: 250 } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    await hOrd.startThread("thr_demo");
    hOrd.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    });
    hOrd.sendTurn("thr_demo", "ORDER-1");
    hOrd.sendTurn("thr_demo", "ORDER-2");
    hOrd.sendSteer("thr_demo", "ORDER-3");
    await waitFor(
      () => hOrd.boundaries("thr_demo").length === 3,
      20_000,
      "W11 order 3 turns",
    );
    const prompts = hOrd
      .transcript()
      .filter((e) => e.method === "session/prompt")
      .map((e) => JSON.stringify(e.params?.prompt ?? ""));
    check(
      "W11/two-turns-and-steer-single-spawn-ordered",
      hOrd.initSpawns().length === 1 &&
        prompts.length === 3 &&
        prompts[0].includes("ORDER-1") &&
        prompts[1].includes("ORDER-2") &&
        prompts[2].includes("ORDER-3"),
      `spawns=${hOrd.initSpawns().length} prompts=${prompts.length}`,
    );
  } finally {
    await hOrd.close();
  }

  // (b) thread/stop during deferred launch -> 1 answer for turn, 0 session/prompt, no live processes
  const hStop = await createBridgeHarness({
    tag: "w11-stop",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startDelayMsByLabel: { a1: 600 } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    await hStop.startThread("thr_demo");
    hStop.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    });
    const t1 = hStop.sendTurn("thr_demo", "turn-stopped-mid-launch");
    await waitFor(() => hStop.initSpawns().length === 1, 10_000, "W11 stop init started");
    await hStop.stopThread("thr_demo");
    await waitFor(() => hStop.replies(t1.rid).length === 1, 10_000, "W11 stop turn reply");
    const checkStray = () => {
      try {
        return execFileSync("pgrep", ["-af", hStop.root], { encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    };
    await waitFor(() => checkStray() === "", 4_000, "W11 stop child processes exited").catch(() => {});
    const prompts = hStop.transcript().filter((e) => e.method === "session/prompt");
    const stray = checkStray();
    check(
      "W11/stop-during-launch-clean",
      hStop.replies(t1.rid).length === 1 &&
        hStop.replies(t1.rid)[0].error?.message === "thread stopped" &&
        prompts.length === 0 &&
        stray === "",
      `replies=${JSON.stringify(hStop.replies(t1.rid))} prompts=${prompts.length} stray=${JSON.stringify(stray)}`,
    );
  } finally {
    await hStop.close();
  }

  // (c) Launch error by quota -> rotates to a2
  const hQ = await createBridgeHarness({
    tag: "w11-quota",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startFailByLabel: { a1: "quota" } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    await hQ.startThread("thr_demo");
    hQ.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    });
    hQ.sendTurn("thr_demo", "launch-quota-rotate");
    await waitFor(() => hQ.boundaries("thr_demo").length === 1, 15_000, "W11 quota rotate");
    check(
      "W11/launch-quota-rotates-to-sibling",
      hQ.boundaries("thr_demo")[0]?.status === "completed" &&
        hQ.initSpawns().map((e) => e.home).includes("a2"),
      `spawns=${JSON.stringify(hQ.initSpawns().map((e) => e.home))}`,
    );
  } finally {
    await hQ.close();
  }

  // (d) Launch error by VALIDATION_REQUIRED -> parks a1 permanently & rotates to a2
  const hVal = await createBridgeHarness({
    tag: "w11-val",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startFailByLabel: { a1: "validation" } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    await hVal.startThread("thr_demo");
    hVal.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    });
    hVal.sendTurn("thr_demo", "launch-val-rotate");
    await waitFor(() => hVal.boundaries("thr_demo").length === 1, 15_000, "W11 val rotate");
    const a1Entry = hVal.readLedger()?.accounts?.a1;
    check(
      "W11/launch-validation-parks-and-rotates",
      hVal.boundaries("thr_demo")[0]?.status === "completed" &&
        a1Entry?.parkedReason === "validation-required" &&
        a1Entry?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `a1=${JSON.stringify(a1Entry)}`,
    );
  } finally {
    await hVal.close();
  }

  // (e) Uncategorized launch error -> -32000 with text, next turn retries launch
  const hUnc = await createBridgeHarness({
    tag: "w11-uncat",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startFailByLabel: { a1: ["boom-uncat"] } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H + 600_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    },
  });
  try {
    await hUnc.startThread("thr_demo");
    hUnc.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
      },
    });
    const t1 = hUnc.sendTurn("thr_demo", "first-fails-uncat");
    await waitFor(() => hUnc.replies(t1.rid).length === 1, 15_000, "W11 uncat reply");
    check(
      "W11/launch-uncat-returns-32000",
      hUnc.replies(t1.rid)[0].error?.code === -32000 &&
        String(hUnc.replies(t1.rid)[0].error?.message ?? "").includes("boom-uncat"),
      JSON.stringify(hUnc.replies(t1.rid)[0]),
    );
    // Next turn retries launch and completes
    hUnc.sendTurn("thr_demo", "second-succeeds");
    await waitFor(() => hUnc.boundaries("thr_demo").length === 1, 15_000, "W11 uncat retry");
    check(
      "W11/launch-uncat-next-turn-retries",
      hUnc.boundaries("thr_demo")[0]?.status === "completed",
      JSON.stringify(hUnc.boundaries("thr_demo")[0]),
    );
  } finally {
    await hUnc.close();
  }
}

// ============================================================================
// W12 — Boundaries
// ============================================================================
if (want("W12")) {
  const now = Date.now();
  // (a) Short cooldown resume (<= 15m) -> spawns immediately as before
  const convShort = "fake-acp-w12-short";
  const hShort = await createBridgeHarness({
    tag: "w12-short",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + 60_000, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convShort]: "a1" } },
  });
  try {
    await hShort.resumeThread("thr_demo", convShort);
    check(
      "W12/short-cooldown-resume-spawns-immediately",
      hShort.initSpawns().length === 1,
      `spawns=${hShort.initSpawns().length}`,
    );
  } finally {
    await hShort.close();
  }

  // (b) Deferred resume whose remaining cooldown drops <= window before turn -> wait-preserve with single launch after wait
  const convWp = "fake-acp-w12-wp";
  const hWp = await createBridgeHarness({
    tag: "w12-wp",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convWp]: "a1" } },
  });
  try {
    await hWp.resumeThread("thr_demo", convWp);
    const spawnsAfterResume = hWp.initSpawns().length;
    // Lower cooldown to 1.2s (within 15m window)
    const waitTarget = Date.now() + 1_200;
    hWp.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: waitTarget, lastUsedMs: now - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    });
    hWp.sendTurn("thr_demo", "turn-wait-preserve-w12");
    await waitFor(() => hWp.warnings("thr_demo").length >= 1, 5_000, "W12 wait-preserve warning");
    const spawnsDuringWait = hWp.initSpawns().length;
    await waitFor(() => hWp.boundaries("thr_demo").length === 1, 15_000, "W12 wait-preserve complete");
    check(
      "W12/deferred-resume-wait-preserve-single-launch-after-wait",
      spawnsAfterResume === 0 &&
        spawnsDuringWait === 0 &&
        hWp.initSpawns().length === 1 &&
        hWp.replaced("thr_demo").length === 0 &&
        hWp.boundaries("thr_demo")[0]?.status === "completed",
      `afterResume=${spawnsAfterResume} duringWait=${spawnsDuringWait} finalSpawns=${hWp.initSpawns().length}`,
    );
  } finally {
    await hWp.close();
  }

  // (c) Owner with eligibility cooldown (not quota-only) -> NOT deferred
  const convElig = "fake-acp-w12-elig";
  const hElig = await createBridgeHarness({
    tag: "w12-elig",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: now + TWO_H, ineligibleAtMs: now - 1_000, lastUsedMs: now - 10_000, lastError: "not currently available in your location", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convElig]: "a1" } },
  });
  try {
    await hElig.resumeThread("thr_demo", convElig);
    check(
      "W12/eligibility-cooldown-not-deferred",
      hElig.initSpawns().length === 1,
      `spawns=${hElig.initSpawns().length}`,
    );
  } finally {
    await hElig.close();
  }

  // (d) Parked owner with no free sibling -> -32000 error, 0 spawns
  const convPark = "fake-acp-w12-park";
  const hPark = await createBridgeHarness({
    tag: "w12-park",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, parkedReason: "tos-disabled", lastUsedMs: now - 10_000, lastError: "tos", priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, lastUsedMs: now - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convPark]: "a1" } },
  });
  try {
    const r = await hPark.resumeThread("thr_demo", convPark);
    check(
      "W12/parked-owner-honest-error-zero-spawns",
      r.error?.code === -32000 &&
        String(r.error?.message ?? "").includes("parked") &&
        hPark.initSpawns().length === 0,
      `reply=${JSON.stringify(r)} spawns=${hPark.initSpawns().length}`,
    );
  } finally {
    await hPark.close();
  }

  // (e) Expired cooldown & unblock timer without new turn -> 0 spawns
  const convExp = "fake-acp-w12-exp";
  const nowExp = Date.now();
  const hExp = await createBridgeHarness({
    tag: "w12-exp",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    env: { AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0" },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: nowExp + 800, lastUsedMs: nowExp - 10_000, lastError: "quota", priority: 10 },
        a2: { cooldownUntilMs: nowExp + 800, lastUsedMs: nowExp - 20_000, lastError: "quota", priority: 10 },
      },
    },
    conversations: { conversations: { [convExp]: "a1" } },
  });
  try {
    await hExp.resumeThread("thr_demo", convExp);
    const tFail = hExp.sendTurn("thr_demo", "fail-shortly-before-expiry");
    await waitFor(() => hExp.replies(tFail.rid).length === 1 && hExp.boundaries("thr_demo").length === 1, 5_000, "W12 exp turn");
    // Wait for unblock timer to fire without sending another turn
    await waitFor(
      () => hExp.rateLimits("thr_demo").some((rl) => rl.rateLimits?.status === "allowed"),
      5_000,
      "W12 exp allowed",
    );
    await sleep(300);
    check(
      "W12/expired-cooldown-no-turn-zero-spawns",
      hExp.initSpawns().length === 0,
      `spawns=${hExp.initSpawns().length}`,
    );
  } finally {
    await hExp.close();
  }
}

// ============================================================================
// W13 — Unified parkAccountPermanently stamp across hot turn, start, queryAcpSessionModels, overlay, breaker, location
// ============================================================================
if (want("W13")) {
  const verifyErr =
    "Eligibility check failed: please verify your account at https://accounts.google.com/v3/signin/continue?fake=1";
  const now = Date.now();

  // 1. Hot turn + satellite overlay
  const hHot = await createBridgeHarness({
    tag: "w13-hot",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    env: { AGY_ACCOUNTS_OVERLAY: "1" },
    control: { promptFailByLabel: { a1: { code: 403, error: verifyErr } } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    },
  });
  try {
    await hHot.startThread("thr_demo");
    hHot.sendTurn("thr_demo", "hot verify refusal");
    await waitFor(() => hHot.boundaries("thr_demo").length === 1, 15_000, "W13 hot turn");
    const a1Main = hHot.readLedger()?.accounts?.a1;
    const a1Over = hHot.readOverlay()?.accounts?.a1;
    check(
      "W13/hot-turn-permanent-stamp-and-overlay",
      a1Main?.parkedReason === "validation-required" &&
        (a1Main?.ineligibleAtMs ?? 0) > 0 &&
        (a1Main?.lastError ?? "").includes("accounts.google.com") &&
        a1Main?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS &&
        a1Over?.parkedReason === "validation-required" &&
        a1Over?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `main=${JSON.stringify(a1Main)} overlay=${JSON.stringify(a1Over)}`,
    );
  } finally {
    await hHot.close();
  }

  // 2. thread/start refusal
  const hStart = await createBridgeHarness({
    tag: "w13-start",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: { startFailByLabel: { a1: { code: 403, error: verifyErr } } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    },
  });
  try {
    await hStart.startThread("thr_demo");
    const a1 = hStart.readLedger()?.accounts?.a1;
    check(
      "W13/thread-start-permanent-stamp",
      a1?.parkedReason === "validation-required" &&
        (a1?.ineligibleAtMs ?? 0) > 0 &&
        (a1?.lastError ?? "").includes("accounts.google.com") &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      JSON.stringify(a1),
    );
  } finally {
    await hStart.close();
  }

  // 3. queryAcpSessionModels refusal
  const hProbe = await createBridgeHarness({
    tag: "w13-probe",
    accounts: ["a1"],
    control: {
      modelsFailByLabel: { a1: "exit-1" },
      startFailByLabel: { a1: { code: 403, error: verifyErr } },
    },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
      },
    },
  });
  try {
    const rid = hProbe.id();
    hProbe.send({ jsonrpc: "2.0", id: rid, method: "model/list", params: {} });
    await waitFor(() => hProbe.replies(rid).length === 1, 15_000, "W13 probe model/list");
    const a1 = hProbe.readLedger()?.accounts?.a1;
    check(
      "W13/queryAcpSessionModels-permanent-stamp",
      a1?.parkedReason === "validation-required" &&
        (a1?.ineligibleAtMs ?? 0) > 0 &&
        (a1?.lastError ?? "").includes("accounts.google.com") &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      JSON.stringify(a1),
    );
  } finally {
    await hProbe.close();
  }

  // 4. Open breaker -> NOT parked
  const hBrk = await createBridgeHarness({
    tag: "w13-breaker",
    accounts: ["a1", "a2", "a3"],
    models: defaultModels(["a1", "a2", "a3"]),
    env: { AGY_INELIGIBLE_BREAKER_MAX: "2" },
    control: { promptFailByLabel: { a1: { code: 403, error: verifyErr } } },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 30_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: now + TWO_H, ineligibleAtMs: now - 10_000, lastUsedMs: now - 20_000, lastError: "loc", priority: 10 },
        a3: { cooldownUntilMs: now + TWO_H, ineligibleAtMs: now - 5_000, lastUsedMs: now - 10_000, lastError: "loc", priority: 10 },
      },
    },
  });
  try {
    await hBrk.startThread("thr_demo");
    hBrk.sendTurn("thr_demo", "breaker open verify");
    await waitFor(() => hBrk.boundaries("thr_demo").length === 1, 15_000, "W13 breaker");
    const a1 = hBrk.readLedger()?.accounts?.a1;
    check(
      "W13/open-breaker-not-parked",
      a1?.parkedReason === undefined && (a1?.cooldownUntilMs ?? 0) === 0,
      JSON.stringify(a1),
    );
  } finally {
    await hBrk.close();
  }

  // 5. Location refusal -> 2h cooldown without parkedReason
  const hLoc = await createBridgeHarness({
    tag: "w13-loc",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    control: {
      promptFailByLabel: {
        a1: {
          code: 403,
          error:
            "Eligibility check failed: Your current account is not eligible for Antigravity. Antigravity is not currently available in your location.",
        },
      },
    },
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    },
  });
  try {
    await hLoc.startThread("thr_demo");
    hLoc.sendTurn("thr_demo", "location refusal");
    await waitFor(() => hLoc.boundaries("thr_demo").length === 1, 15_000, "W13 location");
    const a1 = hLoc.readLedger()?.accounts?.a1;
    const rem = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "W13/location-refusal-2h-no-parkedReason",
      a1?.parkedReason === undefined &&
        rem > TWO_H - 60_000 &&
        rem <= TWO_H + 60_000,
      JSON.stringify(a1),
    );
  } finally {
    await hLoc.close();
  }
}

// ============================================================================
// W14 — queryAcpSessionModels: unique ctl-models-<pid>-<n>.ndjson, timers, spawn error & early death
// ============================================================================
if (want("W14")) {
  // 1. Two sequential probes in one wrapper + verify 14s timers cleared immediately after answer
  const rootSeq = trackedMkdtemp(join(tmpdir(), "agy-plug622-w14-seq-"));
  const shimDirSeq = join(rootSeq, "acp-shim");
  mkdirSync(shimDirSeq, { recursive: true });
  const hSeq = await createBridgeHarness({
    tag: "w14-seq",
    existingRoot: rootSeq,
    accounts: [],
    control: {
      modelsFailByLabel: { direct: "exit-1" },
      startFailByLabel: { direct: ["generic", "generic"] },
      recordShimFilesDir: shimDirSeq,
    },
  });
  try {
    // Track 14_000ms timers created vs cleared
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const active14s = new Set();
    globalThis.setTimeout = (fn, delay, ...args) => {
      const t = origSetTimeout(fn, delay, ...args);
      if (delay === 14_000) active14s.add(t);
      return t;
    };
    globalThis.clearTimeout = (t) => {
      active14s.delete(t);
      return origClearTimeout(t);
    };
    try {
      const r1 = hSeq.id();
      hSeq.send({ jsonrpc: "2.0", id: r1, method: "model/list", params: {} });
      await waitFor(() => hSeq.replies(r1).length === 1, 15_000, "W14 seq 1");
      const activeAfter1 = active14s.size;
      const r2 = hSeq.id();
      hSeq.send({ jsonrpc: "2.0", id: r2, method: "model/list", params: {} });
      await waitFor(() => hSeq.replies(r2).length === 1, 15_000, "W14 seq 2");
      const activeAfter2 = active14s.size;
      await waitFor(
        () => readdirSync(shimDirSeq).filter((f) => f.startsWith("ctl-models")).length === 0,
        4_000,
        "W14 seq ctl cleanup",
      ).catch(() => {});
      const observedCtl = hSeq
        .transcript()
        .filter((e) => Array.isArray(e.__shimFiles))
        .flatMap((e) => e.__shimFiles)
        .filter((f) => /^ctl-models-\d+-\d+\.ndjson$/u.test(f));
      const uniqueSeqCtl = [...new Set(observedCtl)];
      const leftover = readdirSync(shimDirSeq).filter((f) => f.startsWith("ctl-models"));
      check(
        "W14/sequential-distinct-ctl-and-no-14s-timers",
        uniqueSeqCtl.length >= 2 &&
          leftover.length === 0 &&
          activeAfter1 === 0 &&
          activeAfter2 === 0,
        `ctl=${JSON.stringify(uniqueSeqCtl)} leftover=${JSON.stringify(leftover)} timers=${activeAfter1}/${activeAfter2}`,
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  } finally {
    await hSeq.close();
  }

  // 2. Two concurrent probes from two separate wrapper processes sharing one dataDir
  const rootConc = trackedMkdtemp(join(tmpdir(), "agy-plug622-w14-conc-"));
  const shimDirConc = join(rootConc, "acp-shim");
  mkdirSync(shimDirConc, { recursive: true });
  const shimConc = makeShim(rootConc, fakeAcp, "agy-conc");
  const controlConc = join(rootConc, "control.json");
  const transcriptConc = join(rootConc, "transcript.ndjson");
  writeJson(controlConc, {
    modelsFailByLabel: { direct: "exit-1" },
    sessionNewDelayMs: 350,
    recordShimFilesDir: shimDirConc,
  });
  const workerCode = `
    const mod = await import(${JSON.stringify(distHostUrl)});
    const bridge = mod.experimental_providerBridge;
    const msgs = [];
    const orig = process.stdout.write.bind(process.stdout);
    let tail = "";
    process.stdout.write = (c) => {
      tail += String(c);
      for (;;) {
        const nl = tail.indexOf("\\n");
        if (nl === -1) break;
        const line = tail.slice(0, nl);
        tail = tail.slice(nl + 1);
        try { msgs.push(JSON.parse(line)); } catch {}
      }
      return true;
    };
    bridge.start({ pluginId: "provider-agy", dataDir: process.env.W14_ROOT, tempDir: process.env.W14_ROOT });
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "model/list", params: {} }));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !msgs.some((m) => m.id === 1)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    bridge.stop?.();
    orig(JSON.stringify({ pid: process.pid, reply: msgs.find((m) => m.id === 1) ?? null }) + "\\n");
    process.exit(0);
  `;
  const runWorker = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
        env: {
          ...process.env,
          W14_ROOT: rootConc,
          AGY_PATH: shimConc,
          AGY_TRANSPORT: "acp",
          AGY_CLIPROXY: "0",
          AGY_QUOTA_PROBE: "0",
          AGY_FAKE_CONTROL: controlConc,
          AGY_FAKE_TRANSCRIPT: transcriptConc,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", reject);
      child.on("exit", () => {
        try {
          resolve(JSON.parse(out.trim()));
        } catch {
          resolve({ pid: child.pid, reply: null, raw: out });
        }
      });
    });
  const [wA, wB] = await Promise.all([runWorker(), runWorker()]);
  await waitFor(
    () => readdirSync(shimDirConc).filter((f) => f.startsWith("ctl-models")).length === 0,
    4_000,
    "W14 conc ctl cleanup",
  ).catch(() => {});
  const trConc = readFileSync(transcriptConc, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const concCtl = [
    ...new Set(
      trConc
        .filter((e) => Array.isArray(e.__shimFiles))
        .flatMap((e) => e.__shimFiles)
        .filter((f) => /^ctl-models-\d+-\d+\.ndjson$/u.test(f)),
    ),
  ];
  const concLeftover = readdirSync(shimDirConc).filter((f) => f.startsWith("ctl-models"));
  check(
    "W14/concurrent-two-processes-distinct-ctl-and-cleanup",
    wA.reply?.result !== undefined &&
      wB.reply?.result !== undefined &&
      concCtl.length >= 2 &&
      concCtl.some((f) => f.startsWith(`ctl-models-${wA.pid}-`)) &&
      concCtl.some((f) => f.startsWith(`ctl-models-${wB.pid}-`)) &&
      concLeftover.length === 0,
    `pids=${wA.pid},${wB.pid} ctl=${JSON.stringify(concCtl)} leftover=${JSON.stringify(concLeftover)}`,
  );

  // 3. Early death before answer (< 2s) & spawn failure (< 2s), wrapper stays alive
  const hDead = await createBridgeHarness({
    tag: "w14-dead",
    accounts: [],
    control: {
      modelsFailByLabel: { direct: "exit-1" },
      exitOnInit: true,
    },
  });
  try {
    const t0 = Date.now();
    const r1 = hDead.id();
    hDead.send({ jsonrpc: "2.0", id: r1, method: "model/list", params: {} });
    await waitFor(() => hDead.replies(r1).length === 1, 5_000, "W14 early death");
    const dt1 = Date.now() - t0;
    // Wrapper stays alive: second request still answers
    hDead.setControl({ exitOnInit: false });
    const r2 = hDead.id();
    hDead.send({ jsonrpc: "2.0", id: r2, method: "model/list", params: {} });
    await waitFor(() => hDead.replies(r2).length === 1, 5_000, "W14 wrapper alive");
    check(
      "W14/early-death-fast-and-wrapper-alive",
      dt1 < 2_000 && hDead.replies(r2)[0]?.result !== undefined,
      `dt=${dt1}ms r2=${JSON.stringify(hDead.replies(r2)[0]?.result?.models?.length)}`,
    );
  } finally {
    await hDead.close();
  }

  // 4. Shim fails to start (non-executable/corrupt bin exiting immediately) -> < 2s, wrapper alive
  const rootBad = trackedMkdtemp(join(tmpdir(), "agy-plug622-w14-bad-"));
  const badBin = join(rootBad, "bad-agy");
  writeFileSync(badBin, "#!/bin/sh\nexit 127\n");
  chmodSync(badBin, 0o755);
  const hBad = await createBridgeHarness({
    tag: "w14-badbin",
    existingRoot: rootBad,
    accounts: [],
    customShimPath: badBin,
  });
  try {
    const t0 = Date.now();
    const r1 = hBad.id();
    hBad.send({ jsonrpc: "2.0", id: r1, method: "model/list", params: {} });
    await waitFor(() => hBad.replies(r1).length === 1, 5_000, "W14 bad bin");
    const dt = Date.now() - t0;
    const r2 = hBad.id();
    hBad.send({ jsonrpc: "2.0", id: r2, method: "model/list", params: {} });
    await waitFor(() => hBad.replies(r2).length === 1, 5_000, "W14 bad bin alive");
    check(
      "W14/shim-start-fail-fast-and-wrapper-alive",
      dt < 2_000 && hBad.replies(r2)[0]?.result !== undefined,
      `dt=${dt}ms`,
    );
  } finally {
    await hBad.close();
  }
}

// ============================================================================
// W15 — Character-by-character quota text refusal
// ============================================================================
if (want("W15")) {
  const fullMessages = [
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h43m16s.",
    "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 148h27m11s.",
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h31m15s.",
    "⚠\uFE0F 5-hour third-party usage limit reached. Resets in 4h31m15s.",
    "\n⚠  5-HOUR  Third-Party  Usage  Limit  Reached. Resets in 4h31m15s.\n",
    "⚠ 24 hour individual usage limit reached. Resets in 1h.",
    "⚠ Daily third-party usage limit reached.",
  ];
  for (const full of fullMessages) {
    let failedAt = -1;
    for (let i = 1; i <= full.length; i++) {
      const prefix = full.slice(0, i);
      if (
        !(typeof isAgentQuotaCandidate === "function" && isAgentQuotaCandidate(prefix)) ||
        !isAgentMarkerCandidate(prefix)
      ) {
        failedAt = i;
        break;
      }
    }
    check(
      `W15/unit-all-prefixes:${full.trim().slice(0, 34)}`,
      failedAt === -1 && isAgentQuotaMessage(full),
      failedAt === -1 ? `len=${full.length}` : `failedAt=${failedAt} prefix=${JSON.stringify(full.slice(0, failedAt))}`,
    );
  }

  // Live ACP harness: 1-char-per-chunk + space-boundary split -> 0 chars leaked, cooled 4h31m15s + 5s, rotated to a2
  const w15Msg =
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h31m15s.";
  const spaceSplitChunks = [
    "\n",
    "⚠ ",
    "5-hour ",
    "third-party ",
    "usage ",
    "limit ",
    "reached. ",
    "Switch to Gemini models or wait for your limit to reset. Resets in 4h31m15s.",
    "\n",
  ];
  for (const [label, chunks] of [
    ["1char", [...w15Msg]],
    ["space-split", spaceSplitChunks],
  ]) {
    const now = Date.now();
    const h = await createBridgeHarness({
      tag: `w15-${label}`,
      accounts: ["a1", "a2"],
      models: defaultModels(["a1", "a2"]),
      control: {
        replyChunksByLabel: { a1: { chunks } },
      },
      ledger: {
        accounts: {
          a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
          a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
        },
      },
    });
    try {
      await h.startThread("thr_demo");
      const before = Date.now();
      h.sendTurn("thr_demo", `w15-${label}`);
      await waitFor(() => h.boundaries("thr_demo").length === 1, 15_000, `W15 ${label}`);
      const streamed = h
        .textDeltas("thr_demo")
        .map((d) => d.text)
        .join("");
      const a1 = h.readLedger()?.accounts?.a1;
      const expectedCoolMs = ((4 * 3600 + 31 * 60 + 15) * 1000) + 5_000;
      const actualCoolMs = (a1?.cooldownUntilMs ?? 0) - before;
      check(
        `W15/live-${label}-hidden-cooled-rotated`,
        !streamed.includes("⚠") &&
          !streamed.includes("usage limit") &&
          Math.abs(actualCoolMs - expectedCoolMs) <= 15_000 &&
          h.replaced("thr_demo").length === 1 &&
          h.boundaries("thr_demo")[0]?.status === "completed",
        `streamed=${JSON.stringify(streamed.slice(0, 60))} coolDelta=${Math.round(actualCoolMs / 1000)}s expected=${Math.round(expectedCoolMs / 1000)}s`,
      );
    } finally {
      await h.close();
    }
  }

  // Without "Resets in" -> 30 min cooldown in direct mode (packet p.19)
  const hDir = await createBridgeHarness({
    tag: "w15-direct-no-reset",
    accounts: [],
    control: {
      replyChunks: {
        chunks: [..."⚠ 5-hour third-party usage limit reached. Please switch to Gemini models."],
      },
    },
  });
  try {
    await hDir.startThread("thr_demo");
    const before = Date.now();
    hDir.sendTurn("thr_demo", "direct-no-reset");
    await waitFor(() => hDir.boundaries("thr_demo").length === 1, 15_000, "W15 direct no-reset");
    const streamed = hDir
      .textDeltas("thr_demo")
      .map((d) => d.text)
      .join("");
    const rl = hDir.rateLimits("thr_demo").find((d) => d.rateLimits?.status === "blocked");
    const resetsDelta = (rl?.rateLimits?.windows?.[0]?.resetsAtMs ?? 0) - before;
    const err = hDir.perrors("thr_demo")[0];
    check(
      "W15/direct-no-reset-30m-and-rate-limit",
      !streamed.includes("⚠") &&
        err?.errorInfo?.category === "rate-limit" &&
        err?.errorInfo?.httpStatusCode === 429 &&
        Math.abs(resetsDelta - 1_800_000) <= 20_000 &&
        hDir.boundaries("thr_demo")[0]?.status === "failed",
      `resetsDelta=${Math.round(resetsDelta / 1000)}s err=${JSON.stringify(err?.errorInfo)}`,
    );
  } finally {
    await hDir.close();
  }
}

// ============================================================================
// W16 — False positives must pass through verbatim with 0 cooldown/rotation
// ============================================================================
if (want("W16")) {
  const over300 = `⚠ 5-hour third-party usage limit reached. ${"x".repeat(280)}`;
  check("W16/unit-over300-len", typeof AGENT_QUOTA_MAX_LEN === "number" && over300.length > AGENT_QUOTA_MAX_LEN);
  const fpStrings = [
    "⚠ 5 files failed to compile",
    "⚠ Weekly report",
    "⚠ Individual quotas are described below",
    "⚠ 5-hour third-party usage limits explained",
    "⚠ 5-hour third-party usage limit reached.\nHere is line 2 explaining it.",
    "> ⚠ 5-hour third-party usage limit reached. Resets in 4h31m15s.",
    "Note: ⚠ 5-hour third-party usage limit reached. Resets in 4h31m15s.",
    over300,
  ];
  for (const s of fpStrings) {
    const cand = typeof isAgentQuotaCandidate === "function" ? isAgentQuotaCandidate(s) : false;
    check(
      `W16/unit-not-quota:${s.slice(0, 32).replace(/\n/g, "\\n")}`,
      !isAgentQuotaMessage(s) && !cand,
      `msg=${isAgentQuotaMessage(s)} cand=${cand}`,
    );
  }

  // Live ACP verification: each false positive streamed char-by-char arrives verbatim with no cooldown/rotation
  const now = Date.now();
  const h = await createBridgeHarness({
    tag: "w16-live",
    accounts: ["a1", "a2"],
    models: defaultModels(["a1", "a2"]),
    ledger: {
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now - 20_000, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now - 10_000, lastError: null, priority: 10 },
      },
    },
  });
  try {
    await h.startThread("thr_demo");
    let prevBnd = 0;
    let prevTextCount = 0;
    for (const s of fpStrings) {
      h.setControl({ replyChunksByLabel: { a1: { chunks: [...s] } } });
      h.sendTurn("thr_demo", `fp-test`);
      await waitFor(
        () => h.boundaries("thr_demo").length === prevBnd + 1,
        15_000,
        `W16 live ${s.slice(0, 20)}`,
      );
      const allText = h.textDeltas("thr_demo");
      const turnText = allText
        .slice(prevTextCount)
        .map((d) => d.text)
        .join("");
      prevTextCount = allText.length;
      prevBnd += 1;
      const a1 = h.readLedger()?.accounts?.a1;
      check(
        `W16/live-verbatim:${s.slice(0, 28).replace(/\n/g, "\\n")}`,
        turnText === s &&
          (a1?.cooldownUntilMs ?? 0) === 0 &&
          h.replaced("thr_demo").length === 0 &&
          h.boundaries("thr_demo")[prevBnd - 1]?.status === "completed",
        turnText === s ? "ok" : `got=${JSON.stringify(turnText.slice(0, 80))}`,
      );
    }

    // Marker followed by a tool call -> delivered verbatim, no cooldown, no rotation
    const markerBeforeTool = "⚠ 5-hour third-party usage limit reached. Resets in 4h31m15s.";
    h.setControl({
      replyChunksByLabel: {
        a1: {
          chunks: [...markerBeforeTool],
          toolAfter: true,
          afterToolText: " AFTER-TOOL",
        },
      },
    });
    h.sendTurn("thr_demo", "fp-marker-then-tool");
    await waitFor(
      () => h.boundaries("thr_demo").length === prevBnd + 1,
      15_000,
      "W16 marker followed by tool",
    );
    const allText = h.textDeltas("thr_demo");
    const turnText = allText
      .slice(prevTextCount)
      .map((d) => d.text)
      .join("");
    const a1 = h.readLedger()?.accounts?.a1;
    check(
      "W16/live-marker-followed-by-tool-verbatim",
      turnText === `${markerBeforeTool} AFTER-TOOL` &&
        (a1?.cooldownUntilMs ?? 0) === 0 &&
        h.replaced("thr_demo").length === 0 &&
        h.boundaries("thr_demo").at(-1)?.status === "completed",
      `got=${JSON.stringify(turnText)}`,
    );
  } finally {
    await h.close();
  }
}

const passed = checks.filter(([, ok]) => ok).length;
const failed = checks.filter(([, ok]) => !ok);
say(`\nPLUG-622 harness: ${passed}/${checks.length} passed`);
if (failed.length > 0) {
  say("FAILED checks:");
  for (const [name] of failed) say(`  - ${name}`);
  process.exit(1);
}
process.exit(0);

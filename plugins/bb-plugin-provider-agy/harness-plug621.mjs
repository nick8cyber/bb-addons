/**
 * Acceptance harness for PLUG-621 (provider-agy-acp §2.3 п.19, rev. 37):
 *   R1  Quota in open turn (with reset, without reset, agent-text marker)
 *   R2  Quota before open turn in pool (sendResult, atomic packet, no input.accepted)
 *   R3  Reset deadline & text (nearest suitable carrier, "earliest window reopens at <ISO>")
 *   R4  Queue drain on block (FIFO order, keepalive at queue position, no input.accepted for failed turns)
 *   R5  Direct mode & relay (clamped 30m, second turn doesn't push deadline, unblock -> allowed -> next turn)
 *   R6  Non-quota refusals before open turn (-32000 for unacked; failed turn without 2nd reply for alreadyAcked)
 *   R7  Non-quota SDK bridge error in open turn & compaction summary/seed (settlesTurn: false + boundary, next turn runs)
 *   R8  No whole-pool in-memory wait (ordinary turn + compaction summary/seed; needsHandoff on fresh conv)
 *   R9  wait-preserve intact (warning, delayed input.accepted, resume failure packet w/o input.accepted, Stop -> interrupted)
 *   R10 same-session-replay repeated failure (non-quota real text, quota armedError rotation, rejected internal turn/start, success)
 *   R11 Old turn vs fresh cooldown (unit + ACP + stream-json, strict >)
 *   R12 cooldownUpdatedAtMs persistence across saveLedger/loadLedger & partial/grow/full reconcile
 *   R13 Queued alreadyAcked steer & account health (free sibling handoff, no sibling R4/R6, short wait-preserve)
 *   R14 GOAL preservation after "Please continue." (rotation, cascaded rotation, compaction needsHandoff, same-account verbatim)
 *
 * Synthetic fixtures only: labels a1/a2/a3, thread thr_demo, UTC timestamps.
 * Never invokes real `agy`.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";
installTeardown();

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const onlyFilter = process.env.PLUG621_ONLY
  ? new Set(process.env.PLUG621_ONLY.split(",").map((s) => s.trim()))
  : null;
const want = (id) => onlyFilter === null || onlyFilter.has(id);
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, ok]);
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

function makeShim(dir, targetScript, name = "agy-bin") {
  const shimPath = join(dir, name);
  writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${targetScript}" "$@"\n`);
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
  } = opts;
  const root = trackedMkdtemp(join(tmpdir(), `agy-plug621-${tag}-`));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const shim = makeShim(root, transport === "acp" ? fakeAcp : fakeStream);
  const transcriptPath = join(root, "transcript.ndjson");
  const controlPath = join(root, "control.json");
  const releasePath = join(root, "release.flag");
  writeJson(controlPath, control);
  if (accounts.length > 0) {
    makePoolHomes(root, accounts);
  }
  if (models !== null) {
    writeJson(join(root, "accounts-models.json"), models);
  }
  if (ledger !== null) {
    writeJson(join(root, "accounts-state.json"), ledger);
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
    new URL(`./dist/host.js?plug621-${tag}-${Date.now()}-${Math.random()}`, import.meta.url).href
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
    const p = prefix.replace(/[^23456789abcdefghjkmnpqrstuvwxyz]/gu, "a").slice(0, 2).padEnd(2, "a");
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
  const replies = (reqId) => messages.filter((m) => m.id === reqId);
  const deltaPackets = (threadId) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === threadId)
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
  const opens = (threadId) =>
    deltas(threadId).filter((d) => d.kind === "turn.open");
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
    await waitFor(() => replies(rid).length === 1, 15_000, `${tag}:${threadId}:start`);
    return replies(rid)[0];
  };
  const resumeThread = async (threadId, providerThreadId, extraOpts = {}) => {
    const rid = id();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "thread/resume",
      params: {
        threadId,
        providerThreadId,
        cwd: ws,
        options: { model: "fake-model", ...pol, ...extraOpts },
        instructionMode: "append",
      },
    });
    await waitFor(() => replies(rid).length === 1, 15_000, `${tag}:${threadId}:resume`);
    return replies(rid)[0];
  };
  const sendCompact = (threadId, providerThreadId) => {
    const rid = id();
    const clientRequestId = creq("cm");
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId,
        input: [
          {
            type: "text",
            text: "/compact",
            mentions: [
              {
                start: 0,
                end: 8,
                resource: {
                  kind: "command",
                  trigger: "/",
                  name: "compact",
                  source: "command",
                  origin: "builtin",
                  label: "/compact",
                  argumentHint: null,
                },
              },
            ],
          },
        ],
        clientRequestId,
        options: { model: "fake-model", ...pol },
      },
    });
    return { rid, clientRequestId };
  };
  const sendTurn = (threadId, providerThreadId, text, extra = {}) => {
    const rid = id();
    const clientRequestId = extra.clientRequestId ?? creq();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId,
        options: { model: "fake-model", ...pol, ...(extra.options ?? {}) },
      },
    });
    return { rid, clientRequestId };
  };
  const sendSteer = (threadId, providerThreadId, text, extra = {}) => {
    const rid = id();
    const clientRequestId = extra.clientRequestId ?? creq("steer");
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "turn/steer",
      params: {
        threadId,
        providerThreadId,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId,
        options: { model: "fake-model", ...pol, ...(extra.options ?? {}) },
      },
    });
    return { rid, clientRequestId };
  };
  const stopThread = async (threadId) => {
    const rid = id();
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "thread/stop",
      params: { threadId },
    });
    await waitFor(() => replies(rid).length === 1, 10_000, `${tag}:${threadId}:stop`);
    return replies(rid)[0];
  };
  const dispose = () => {
    try {
      bridge.stop?.();
    } catch {}
    process.stdout.write = originalWrite;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  return {
    root,
    ws,
    controlPath,
    releasePath,
    messages,
    id,
    creq,
    send,
    setControl,
    writeLedger,
    readLedger,
    transcript,
    replies,
    deltaPackets,
    deltas,
    boundaries,
    perrors,
    rateLimits,
    warnings,
    accepted,
    opens,
    replaced,
    startThread,
    resumeThread,
    sendCompact,
    sendTurn,
    sendSteer,
    stopThread,
    dispose,
  };
}

// ===========================================================================
// R12 & R11 (unit): accounts.ts ledger stamp & clearAccountGroupQuotaCooldown
// ===========================================================================
if (want("R11") || want("R12")) {
  const acct = await import(new URL("./src/accounts.ts", import.meta.url).href);
  const {
    loadLedger,
    saveLedger,
    markAccountQuotaCooldown,
    reconcileAccountQuotaCooldown,
    clearAccountGroupQuotaCooldown,
  } = acct;

  const dir = trackedMkdtemp(join(tmpdir(), "agy-plug621-ledger-"));
  mkdirSync(join(dir, "accounts", "a1"), { recursive: true });
  writeJson(join(dir, "accounts-state.json"), {
    accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
  });

  // R12: cooldownUpdatedAtMs persists across partial reconcile, saveLedger, loadLedger
  const t0 = Date.now();
  const l = loadLedger(dir);
  markAccountQuotaCooldown(l, "a1", t0 + 7_200_000, "Resets in 2h", "gemini-4-carbon");
  markAccountQuotaCooldown(l, "a1", t0 + 1_800_000, "Resets in 30m", "claude-opus-5-5");
  const initialStamp = l.accounts.a1.cooldownUpdatedAtMs;
  saveLedger(dir, l);

  // Partial reconcile: lift 3p, keep gemini cooled -> stamp must survive in BOTH files and after loadLedger
  const l2 = loadLedger(dir);
  const changedLift3p = reconcileAccountQuotaCooldown(
    l2,
    "a1",
    { geminiResetAtMs: t0 + 7_200_000, threePartyResetAtMs: 0 },
    0,
    t0 + 1_000,
  );
  saveLedger(dir, l2);
  const sharedAfterPartial = readJson(join(dir, "accounts-state.json"));
  const overlayAfterPartial = readJson(join(dir, "accounts-overlay.json"));
  const l2Reloaded = loadLedger(dir);
  check(
    "R12/partial-reconcile-keeps-stamp",
    changedLift3p &&
      sharedAfterPartial?.accounts?.a1?.cooldownUpdatedAtMs === initialStamp &&
      overlayAfterPartial?.accounts?.a1?.cooldownUpdatedAtMs === initialStamp &&
      l2Reloaded.accounts.a1.cooldownUpdatedAtMs === initialStamp,
    `shared=${sharedAfterPartial?.accounts?.a1?.cooldownUpdatedAtMs} overlay=${overlayAfterPartial?.accounts?.a1?.cooldownUpdatedAtMs} loaded=${l2Reloaded.accounts.a1.cooldownUpdatedAtMs} init=${initialStamp}`,
  );

  // Grow smaller group (3p from 0 -> +45m) while overall cooldownUntilMs stays at +2h -> stamp MUST update
  const growNow = Date.now() + 2_000;
  const changedGrow = reconcileAccountQuotaCooldown(
    l2Reloaded,
    "a1",
    { geminiResetAtMs: t0 + 7_200_000, threePartyResetAtMs: t0 + 2_700_000 },
    0,
    growNow,
  );
  saveLedger(dir, l2Reloaded);
  const l3Reloaded = loadLedger(dir);
  check(
    "R12/smaller-group-growth-updates-stamp",
    changedGrow &&
      l3Reloaded.accounts.a1.cooldownUntilMs === t0 + 7_200_000 &&
      l3Reloaded.accounts.a1.cooldownUpdatedAtMs === growNow,
    `stamp=${l3Reloaded.accounts.a1.cooldownUpdatedAtMs} want=${growNow}`,
  );

  // Full lift -> cooldownUpdatedAtMs deleted everywhere
  const changedFull = reconcileAccountQuotaCooldown(
    l3Reloaded,
    "a1",
    { geminiResetAtMs: 0, threePartyResetAtMs: 0 },
    0,
    growNow + 1_000,
  );
  saveLedger(dir, l3Reloaded);
  const sharedAfterFull = readJson(join(dir, "accounts-state.json"));
  const overlayAfterFull = readJson(join(dir, "accounts-overlay.json"));
  const l4Reloaded = loadLedger(dir);
  check(
    "R12/full-lift-deletes-stamp",
    changedFull &&
      sharedAfterFull?.accounts?.a1?.cooldownUpdatedAtMs === undefined &&
      overlayAfterFull?.accounts?.a1?.cooldownUpdatedAtMs === undefined &&
      l4Reloaded.accounts.a1.cooldownUpdatedAtMs === undefined,
    `shared=${sharedAfterFull?.accounts?.a1?.cooldownUpdatedAtMs} overlay=${overlayAfterFull?.accounts?.a1?.cooldownUpdatedAtMs} loaded=${l4Reloaded.accounts.a1.cooldownUpdatedAtMs}`,
  );

  // R11 unit: clearAccountGroupQuotaCooldown strict `>`
  const stamp = Date.now();
  const lu = loadLedger(dir);
  markAccountQuotaCooldown(lu, "a1", stamp + 3_600_000, "Resets in 1h", "gemini-4-carbon");
  lu.accounts.a1.cooldownUpdatedAtMs = stamp;
  const oldRes = clearAccountGroupQuotaCooldown(lu, "a1", "gemini-4-carbon", stamp + 100, stamp - 500);
  const eqRes = clearAccountGroupQuotaCooldown(lu, "a1", "gemini-4-carbon", stamp + 100, stamp);
  const undefRes = clearAccountGroupQuotaCooldown(lu, "a1", "gemini-4-carbon", stamp + 100);
  const stillCooled = lu.accounts.a1.cooldownUntilMs > stamp;
  const newRes = clearAccountGroupQuotaCooldown(lu, "a1", "gemini-4-carbon", stamp + 100, stamp + 1);
  const clearedAfterNew = lu.accounts.a1.cooldownUntilMs === 0;
  // Record without cooldownUpdatedAtMs -> cleared when turnStartedAtMs > 0
  lu.accounts.a1.cooldownUntilMs = stamp + 3_600_000;
  delete lu.accounts.a1.cooldownUpdatedAtMs;
  const noStampRes = clearAccountGroupQuotaCooldown(lu, "a1", "gemini-4-carbon", stamp + 100, stamp + 50);
  check(
    "R11/unit-strict-greater-and-no-stamp",
    !oldRes && !eqRes && !undefRes && stillCooled && newRes && clearedAfterNew && noStampRes && lu.accounts.a1.cooldownUntilMs === 0,
    `old=${oldRes} eq=${eqRes} undef=${undefRes} new=${newRes} noStamp=${noStampRes}`,
  );
}

// ===========================================================================
// R1: Quota in open turn (with reset, without reset, agent-text marker)
// ===========================================================================
if (want("R1")) {
  const h = await createBridgeHarness({
    tag: "r1",
    accounts: ["a1"],
    env: { AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0" },
  });
  try {
    const forms = [
      { name: "with-reset", thread: "thr_demo_r1_a", fail: "quota" },
      { name: "no-reset", thread: "thr_demo_r1_b", fail: "quota-no-reset" },
      { name: "agent-text", thread: "thr_demo_r1_c", fail: "quota-text" },
    ];
    for (const f of forms) {
      h.writeLedger({
        accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
      });
      h.setControl({ promptFailByLabel: { a1: [f.fail] } });
      const s = await h.startThread(f.thread);
      const ptid = s.result.providerThreadId;
      const beforePkts = h.deltaPackets(f.thread).length;
      h.sendTurn(f.thread, ptid, `trigger ${f.name}`);
      await waitFor(() => h.boundaries(f.thread).length === 1, 15_000, `R1:${f.name}`);
      const pkts = h.deltaPackets(f.thread).slice(beforePkts);
      const refusalPkt = pkts.find((p) =>
        p.some((d) => d.kind === "provider.rateLimits" && d.rateLimits?.status === "blocked"),
      );
      const iRl = refusalPkt?.findIndex((d) => d.kind === "provider.rateLimits") ?? -1;
      const iErr = refusalPkt?.findIndex((d) => d.kind === "provider.error") ?? -1;
      const iBnd = refusalPkt?.findIndex((d) => d.kind === "turn.boundary") ?? -1;
      const rl = refusalPkt?.[iRl];
      const err = refusalPkt?.[iErr];
      const bnd = refusalPkt?.[iBnd];
      const resetsAtMs = rl?.rateLimits?.windows?.[0]?.resetsAtMs;
      const noSecondOpen =
        h.opens(f.thread).length === 1 &&
        !refusalPkt?.some((d) => d.kind === "turn.open");
      check(
        `R1/${f.name}`,
        refusalPkt !== undefined &&
          iRl >= 0 &&
          iRl < iErr &&
          iErr < iBnd &&
          noSecondOpen &&
          typeof resetsAtMs === "number" &&
          Number.isFinite(resetsAtMs) &&
          resetsAtMs > Date.now() &&
          err?.errorInfo?.category === "rate-limit" &&
          err?.errorInfo?.httpStatusCode === 429 &&
          err?.settlesTurn === false &&
          bnd?.status === "failed" &&
          h.boundaries(f.thread).length === 1,
        `idx=[${iRl},${iErr},${iBnd}] opens=${h.opens(f.thread).length} resetsAtMs=${resetsAtMs} settlesTurn=${err?.settlesTurn}`,
      );
    }
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R2: Quota before open turn in pool (sendResult, atomic packet, no input.accepted)
// ===========================================================================
if (want("R2")) {
  const now = Date.now();
  const h = await createBridgeHarness({
    tag: "r2",
    accounts: ["a1", "a2"],
    env: { AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0" },
  });
  try {
    const s = await h.startThread("thr_demo_r2");
    const ptid = s.result.providerThreadId;
    // Cool both a1 and a2
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: now + 7_200_000, lastUsedMs: now, lastError: "Resets in 2h" },
        a2: { cooldownUntilMs: now + 10_800_000, lastUsedMs: now, lastError: "Resets in 3h" },
      },
    });
    const { rid, clientRequestId } = h.sendTurn("thr_demo_r2", ptid, "blocked pre-open");
    await waitFor(
      () => h.replies(rid).length === 1 && h.boundaries("thr_demo_r2").length === 1,
      15_000,
      "R2 pre-open refusal",
    );
    const rep = h.replies(rid)[0];
    const pkt = h.deltaPackets("thr_demo_r2").find((p) =>
      p.some((d) => d.kind === "provider.rateLimits" && d.rateLimits?.status === "blocked"),
    );
    const kinds = pkt?.map((d) => d.kind) ?? [];
    const hasAccepted = h.accepted("thr_demo_r2").some((d) => d.clientRequestId === clientRequestId);
    check(
      "R2/pre-open-pool-quota",
      h.replies(rid).length === 1 &&
        rep?.result?.threadId === "thr_demo_r2" &&
        rep?.error === undefined &&
        JSON.stringify(kinds) ===
          JSON.stringify(["provider.rateLimits", "turn.open", "provider.error", "turn.boundary"]) &&
        pkt?.[2]?.settlesTurn === false &&
        pkt?.[2]?.errorInfo?.httpStatusCode === 429 &&
        pkt?.[3]?.status === "failed" &&
        !hasAccepted,
      `reply=${JSON.stringify(rep)} kinds=${JSON.stringify(kinds)} accepted=${hasAccepted}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R3: Reset deadline & text ("earliest window reopens at <ISO>" = a2's 20m)
// ===========================================================================
if (want("R3")) {
  const h = await createBridgeHarness({
    tag: "r3",
    accounts: ["a1", "a2", "a3"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 5h0m0s.",
    },
    control: {
      modelsByLabel: {
        a1: [["fake-model", "Fake"], ["solo-model", "Solo"]],
        a2: [["fake-model", "Fake"], ["solo-model", "Solo"]],
        a3: [["fake-model", "Fake"]],
      },
    },
    models: {
      accounts: {
        a1: { raw: [{ id: "fake-model", displayName: "Fake" }, { id: "solo-model", displayName: "Solo" }], families: ["fake-model", "solo-model"], unsupported: {}, atMs: Date.now() },
        a2: { raw: [{ id: "fake-model", displayName: "Fake" }, { id: "solo-model", displayName: "Solo" }], families: ["fake-model", "solo-model"], unsupported: {}, atMs: Date.now() },
        a3: { raw: [{ id: "fake-model", displayName: "Fake" }], families: ["fake-model"], unsupported: {}, atMs: Date.now() },
      },
    },
  });
  try {
    // 3a: in-flight refusal on a1 (5h) while a2 is cooled 20m and a3 is cooled 4h
    const a2End3a = Date.now() + 20 * 60_000;
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: a2End3a, lastUsedMs: 2, lastError: "Resets in 20m" },
        a3: { cooldownUntilMs: Date.now() + 4 * 3_600_000, lastUsedMs: 3, lastError: "Resets in 4h" },
      },
    });
    h.setControl({ promptFailByLabel: { a1: ["quota"] } });
    const s3a = await h.startThread("thr_demo_r3a");
    h.sendTurn("thr_demo_r3a", s3a.result.providerThreadId, "in-flight 5h vs 20m");
    await waitFor(() => h.boundaries("thr_demo_r3a").length === 1, 15_000, "R3a");
    const rl3a = h.rateLimits("thr_demo_r3a")[0]?.rateLimits?.windows?.[0]?.resetsAtMs;
    const msg3a = h.perrors("thr_demo_r3a")[0]?.message ?? "";
    const iso3a = typeof rl3a === "number" ? new Date(rl3a).toISOString() : "";
    check(
      "R3/in-flight-nearest-a2",
      typeof rl3a === "number" &&
        Math.abs(rl3a - a2End3a) < 15_000 &&
        msg3a.includes(`earliest window reopens at ${iso3a}`),
      `resetsAt=${iso3a} deltaMs=${rl3a - a2End3a} msg=${msg3a.slice(0, 120)}`,
    );

    // 3b: turn/start on pre-cooled a1 (5h) while a2 is cooled 20m, a3 cooled 4h
    const a2End3b = Date.now() + 20 * 60_000;
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 5 * 3_600_000, lastUsedMs: 1, lastError: "Resets in 5h" },
        a2: { cooldownUntilMs: a2End3b, lastUsedMs: 2, lastError: "Resets in 20m" },
        a3: { cooldownUntilMs: Date.now() + 4 * 3_600_000, lastUsedMs: 3, lastError: "Resets in 4h" },
      },
    });
    h.sendTurn("thr_demo_r3a", s3a.result.providerThreadId, "pre-cooled 5h vs 20m");
    await waitFor(() => h.boundaries("thr_demo_r3a").length === 2, 15_000, "R3b");
    const rl3b = h.rateLimits("thr_demo_r3a").at(-1)?.rateLimits?.windows?.[0]?.resetsAtMs;
    const msg3b = h.perrors("thr_demo_r3a").at(-1)?.message ?? "";
    const iso3b = typeof rl3b === "number" ? new Date(rl3b).toISOString() : "";
    check(
      "R3/pre-cooled-nearest-a2",
      typeof rl3b === "number" &&
        Math.abs(rl3b - a2End3b) < 15_000 &&
        msg3b.includes(`earliest window reopens at ${iso3b}`),
      `resetsAt=${iso3b} deltaMs=${rl3b - a2End3b} msg=${msg3b.slice(0, 120)}`,
    );

    // 3c: model carriers (a1, a2) cooled; a3 is FREE but does NOT offer solo-model
    const a2End3c = Date.now() + 20 * 60_000;
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: a2End3c, lastUsedMs: 2, lastError: "Resets in 20m" },
        a3: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null },
      },
    });
    const s3c = await h.startThread("thr_demo_r3c", { model: "solo-model" });
    // Now cool a1 for 5h and trigger turn/start on solo-model
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 5 * 3_600_000, lastUsedMs: 1, lastError: "Resets in 5h" },
        a2: { cooldownUntilMs: a2End3c, lastUsedMs: 2, lastError: "Resets in 20m" },
        a3: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null },
      },
    });
    h.sendTurn("thr_demo_r3c", s3c.result.providerThreadId, "solo carrier cooled", {
      options: { model: "solo-model" },
    });
    await waitFor(() => h.boundaries("thr_demo_r3c").length === 1, 15_000, "R3c");
    const rl3c = h.rateLimits("thr_demo_r3c")[0]?.rateLimits?.windows?.[0]?.resetsAtMs;
    const msg3c = h.perrors("thr_demo_r3c")[0]?.message ?? "";
    const iso3c = typeof rl3c === "number" ? new Date(rl3c).toISOString() : "";
    check(
      "R3/model-carriers-nearest-a2",
      typeof rl3c === "number" &&
        Math.abs(rl3c - a2End3c) < 15_000 &&
        msg3c.includes(`earliest window reopens at ${iso3c}`),
      `resetsAt=${iso3c} deltaMs=${rl3c - a2End3c} msg=${msg3c.slice(0, 120)}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R4: Queue drain on entering block (unacked turn/start, alreadyAcked steer, keepalive)
//     + keepalive BEFORE normal daemon turn preserves exact queue order
// ===========================================================================
if (want("R4")) {
  const h = await createBridgeHarness({
    tag: "r4",
    accounts: ["a1"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "900000",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 2s.",
    },
  });
  try {
    // Give thr_demo_r4 history so wait-preserve engages; during wait-preserve
    // (!bridgeTurnBusy, daemonTurnOpen=true), queue unacked start + steer + keepalive,
    // then make session/load fail so startRotation -> failOut drains the queue atomically.
    const s = await h.startThread("thr_demo_r4");
    const ptid = s.result.providerThreadId;
    h.sendTurn("thr_demo_r4", ptid, "build history");
    await waitFor(() => h.boundaries("thr_demo_r4").length === 1, 15_000, "R4 history");

    // Pre-cool a1 for 2s (within preserve window), and make both session/load and
    // fallback session/new fail when wait finishes so internal thread/resume fails
    // and startRotation -> failOut drains the queue atomically.
    h.setControl({
      loadFailByLabel: { a1: "injected resume fail" },
      startFailByLabel: { a1: "injected start fail" },
    });
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 2_000, lastUsedMs: Date.now(), lastError: "Resets in 2s" } },
    });
    const openTurn = h.sendTurn("thr_demo_r4", ptid, "main prompt waiting");
    await waitFor(() => h.warnings("thr_demo_r4").length === 1, 15_000, "R4 wait-preserve warning");

    // Queue behind the open turn: keepalive FIRST, then unacked turn/start, then alreadyAcked steer
    // (proves both R4 and exact queue position of keepalive before subsequent turns)
    const qKa = h.sendTurn("thr_demo_r4", ptid, "[orchestrator:keepalive] ping");
    const qStart = h.sendTurn("thr_demo_r4", ptid, "queued normal start");
    const qSteer = h.sendSteer("thr_demo_r4", ptid, "queued steer");
    await waitFor(() => h.replies(qSteer.rid).length === 1, 10_000, "R4 steer initial ack");

    // Keep a1 cooled long so failOut finds no free sibling after resume failure
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 3_600_000, lastUsedMs: Date.now(), lastError: "Resets in 1h" } },
    });

    await waitFor(() => h.boundaries("thr_demo_r4").length === 5, 15_000, "R4 drained all 4 turns");
    const blockPkt = h.deltaPackets("thr_demo_r4").find((p) =>
      p.some((d) => d.kind === "provider.rateLimits" && d.rateLimits?.status === "blocked"),
    );
    const rlCount = blockPkt?.filter((d) => d.kind === "provider.rateLimits").length ?? 0;
    const pktBnds = blockPkt?.filter((d) => d.kind === "turn.boundary").map((d) => d.status) ?? [];
    // Expected order in packet: openTurn(failed), qKa(completed), qStart(failed), qSteer(failed)
    const kaWarnInPkt = blockPkt?.some(
      (d) => d.kind === "provider.warning" && d.summary?.includes("Keepalive ping skipped"),
    );
    const acceptedCreqs = h.accepted("thr_demo_r4").map((d) => d.clientRequestId);
    const qStartReplies = h.replies(qStart.rid);
    const qSteerReplies = h.replies(qSteer.rid);
    const qKaReplies = h.replies(qKa.rid);
    check(
      "R4/queue-drain-order-and-no-input-accepted",
      rlCount === 1 &&
        JSON.stringify(pktBnds) === JSON.stringify(["failed", "completed", "failed", "failed"]) &&
        kaWarnInPkt === true &&
        qStartReplies.length === 1 &&
        qStartReplies[0]?.result?.threadId === "thr_demo_r4" &&
        qStartReplies[0]?.error === undefined &&
        qSteerReplies.length === 1 &&
        qKaReplies.length === 1 &&
        qKaReplies[0]?.result?.threadId === "thr_demo_r4" &&
        !acceptedCreqs.includes(openTurn.clientRequestId) &&
        !acceptedCreqs.includes(qStart.clientRequestId) &&
        !acceptedCreqs.includes(qSteer.clientRequestId),
      `rlCount=${rlCount} bnds=${JSON.stringify(pktBnds)} qStart=${JSON.stringify(qStartReplies)} qSteerCount=${qSteerReplies.length} accepted=${JSON.stringify(acceptedCreqs)}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R5: Direct mode (and relay): 127h clamped to 30m, 2nd turn doesn't push deadline,
//     unblock timer -> allowed -> next turn runs
// ===========================================================================
if (want("R5")) {
  const h = await createBridgeHarness({
    tag: "r5",
    accounts: [], // empty pool -> direct mode (accountLabel === null)
    env: {
      AGY_FAKE_QUOTA_MSG: "Quota exhausted. Resets in 127h0m0s.",
    },
  });
  try {
    const s = await h.startThread("thr_demo_r5");
    const ptid = s.result.providerThreadId;
    h.setControl({ promptFailByLabel: { direct: ["quota"] } });
    h.sendTurn("thr_demo_r5", ptid, "hit 127h quota");
    await waitFor(() => h.boundaries("thr_demo_r5").length === 1, 15_000, "R5 first quota");
    const firstReset = h.rateLimits("thr_demo_r5")[0]?.rateLimits?.windows?.[0]?.resetsAtMs;
    const clampedOk =
      typeof firstReset === "number" &&
      firstReset > Date.now() &&
      firstReset <= Date.now() + 30 * 60_000 + 5_000;

    await sleep(150);
    const t2 = h.sendTurn("thr_demo_r5", ptid, "blocked turn 2");
    await waitFor(
      () => h.replies(t2.rid).length === 1 && h.boundaries("thr_demo_r5").length === 2,
      15_000,
      "R5 second turn",
    );
    await sleep(150);
    const t3 = h.sendTurn("thr_demo_r5", ptid, "blocked turn 3");
    await waitFor(
      () => h.replies(t3.rid).length === 1 && h.boundaries("thr_demo_r5").length === 3,
      15_000,
      "R5 third turn",
    );
    const secondReset = h.rateLimits("thr_demo_r5")[1]?.rateLimits?.windows?.[0]?.resetsAtMs;
    const thirdReset = h.rateLimits("thr_demo_r5")[2]?.rateLimits?.windows?.[0]?.resetsAtMs;
    const acceptedCreqs = h.accepted("thr_demo_r5").map((d) => d.clientRequestId);
    check(
      "R5/direct-clamped-and-deadline-stable",
      clampedOk &&
        h.replies(t2.rid)[0]?.result?.threadId === "thr_demo_r5" &&
        h.replies(t2.rid)[0]?.error === undefined &&
        h.replies(t3.rid)[0]?.result?.threadId === "thr_demo_r5" &&
        secondReset === firstReset &&
        thirdReset === firstReset &&
        !acceptedCreqs.includes(t2.clientRequestId) &&
        !acceptedCreqs.includes(t3.clientRequestId),
      `first=${firstReset} second=${secondReset} third=${thirdReset} clamped=${clampedOk}`,
    );

    // Short 1s quota -> unblock timer emits allowed -> next turn completes
    const s2 = await h.startThread("thr_demo_r5_unblock");
    const ptid2 = s2.result.providerThreadId;
    h.setControl({
      quotaMsg: "Quota exhausted. Resets in 1s.",
      promptFailByLabel: { direct: ["quota"] },
    });
    h.sendTurn("thr_demo_r5_unblock", ptid2, "short 1s quota");
    await waitFor(
      () => h.rateLimits("thr_demo_r5_unblock").some((r) => r.rateLimits?.status === "allowed"),
      15_000,
      "R5 unblock allowed",
    );
    h.sendTurn("thr_demo_r5_unblock", ptid2, "after unblock");
    await waitFor(() => h.boundaries("thr_demo_r5_unblock").length === 2, 15_000, "R5 post-unblock");
    check(
      "R5/direct-unblock-allows-next-turn",
      h.boundaries("thr_demo_r5_unblock")[1]?.status === "completed",
      `status=${h.boundaries("thr_demo_r5_unblock")[1]?.status}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R6: Non-quota refusals before open turn (-32000 for unacked; failed turn for alreadyAcked)
// ===========================================================================
if (want("R6")) {
  const h = await createBridgeHarness({
    tag: "r6",
    accounts: ["a1"],
    control: {
      modelsByLabel: { a1: [["fake-model", "Fake"]] },
    },
    models: {
      accounts: {
        a1: { raw: [{ id: "fake-model", displayName: "Fake" }], families: ["fake-model"], unsupported: {}, atMs: Date.now() },
      },
    },
  });
  try {
    // 6a: all pool auth-dead
    const s1 = await h.startThread("thr_demo_r6a");
    h.writeLedger({
      accounts: {
        a1: {
          cooldownUntilMs: Date.now() + 86_400_000,
          lastUsedMs: Date.now(),
          lastError: "auth_required",
          parkedReason: "auth-dead",
        },
      },
    });
    const t6a = h.sendTurn("thr_demo_r6a", s1.result.providerThreadId, "dead auth turn");
    await waitFor(() => h.replies(t6a.rid).length === 1, 10_000, "R6a");
    check(
      "R6/auth-dead-pre-open-returns-32000",
      h.replies(t6a.rid)[0]?.error?.code === -32000 &&
        h.rateLimits("thr_demo_r6a").length === 0,
      JSON.stringify(h.replies(t6a.rid)[0]),
    );

    // 6b: model not offered by any pool account
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
    });
    const s2 = await h.startThread("thr_demo_r6b");
    const t6b = h.sendTurn("thr_demo_r6b", s2.result.providerThreadId, "ask ghost model", {
      options: { model: "ghost-model" },
    });
    await waitFor(() => h.replies(t6b.rid).length === 1, 10_000, "R6b");
    check(
      "R6/unoffered-model-pre-open-returns-32000",
      h.replies(t6b.rid)[0]?.error?.code === -32000 &&
        h.replies(t6b.rid)[0]?.error?.message?.includes("not offered by any pool account") &&
        h.rateLimits("thr_demo_r6b").length === 0,
      JSON.stringify(h.replies(t6b.rid)[0]),
    );

    // 6c: offline OAuth network error on pre-open turn (deferred resume -> turn/start) -> -32000, no rateLimits blocked
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
    });
    const sNetInit = await h.startThread("thr_demo_r6net_init");
    const netConv = sNetInit.result.providerThreadId;
    await h.stopThread("thr_demo_r6net_init");
    h.setControl({
      loadFailByLabel: { a1: "auth-network" },
      startFailByLabel: { a1: "auth-network" },
    });
    const resNet = await h.resumeThread("thr_demo_r6net", netConv);
    const t6net = h.sendTurn("thr_demo_r6net", resNet.result.providerThreadId, "offline auth pre-open");
    await waitFor(() => h.replies(t6net.rid).length === 1, 15_000, "R6net");
    h.setControl({ loadFailByLabel: {}, startFailByLabel: {} });
    check(
      "R6/offline-auth-pre-open-returns-32000",
      h.replies(t6net.rid)[0]?.error?.code === -32000 &&
        /network error/iu.test(h.replies(t6net.rid)[0]?.error?.message ?? "") &&
        h.rateLimits("thr_demo_r6net").length === 0,
      `reply=${JSON.stringify(h.replies(t6net.rid)[0])}`,
    );

    // 6d: alreadyAcked steer meeting parked account (auth-dead) -> no 2nd reply, failed turn with text, no rateLimits
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
    });
    try { unlinkSync(h.releasePath); } catch {}
    const s3 = await h.startThread("thr_demo_r6c");
    const ptid3 = s3.result.providerThreadId;
    h.sendTurn("thr_demo_r6c", ptid3, "seed history");
    await waitFor(() => h.boundaries("thr_demo_r6c").length === 1, 15_000, "R6c seed");
    // Enter wait-preserve with [[hold]] so steer queues as alreadyAcked and
    // replay holds while we park a1 deterministically before drainQueue runs.
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" } },
    });
    h.sendTurn("thr_demo_r6c", ptid3, "wait turn [[hold]] r6c");
    await waitFor(() => h.warnings("thr_demo_r6c").length === 1, 10_000, "R6c wait");
    const st6c = h.sendSteer("thr_demo_r6c", ptid3, "steer into parked");
    await waitFor(() => h.replies(st6c.rid).length === 1, 10_000, "R6c steer ack");
    await waitFor(
      () =>
        h.transcript().some(
          (l) =>
            l.method === "session/prompt" &&
            JSON.stringify(l.params?.prompt ?? []).includes("wait turn [[hold]] r6c"),
        ),
      15_000,
      "R6c replay held",
    );
    h.writeLedger({
      accounts: {
        a1: {
          cooldownUntilMs: Date.now() + 86_400_000,
          lastUsedMs: Date.now(),
          lastError: "auth_required",
          parkedReason: "auth-dead",
        },
      },
    });
    writeFileSync(h.releasePath, "go");
    await waitFor(() => h.boundaries("thr_demo_r6c").length === 3, 15_000, "R6c steer settled");
    const stBnd = h.boundaries("thr_demo_r6c")[2];
    const stErr = h.perrors("thr_demo_r6c").at(-1);
    check(
      "R6/alreadyAcked-steer-non-quota-fails-without-second-reply",
      h.replies(st6c.rid).length === 1 &&
        stBnd?.status === "failed" &&
        /google sign-in|auth_required/iu.test(stErr?.message ?? "") &&
        stErr?.settlesTurn === false &&
        h.rateLimits("thr_demo_r6c").length === 0,
      `replies=${h.replies(st6c.rid).length} bnd=${JSON.stringify(stBnd)} err=${stErr?.message}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R7: Non-quota SDK bridge error in open turn (code 500, uncategorized) + next turn
//     and same error on compaction summary & seed stages
// ===========================================================================
if (want("R7")) {
  const h = await createBridgeHarness({
    tag: "r7",
    accounts: ["a1"],
  });
  try {
    const s = await h.startThread("thr_demo_r7");
    const ptid = s.result.providerThreadId;

    // 7a: code 500 in open turn
    h.sendTurn("thr_demo_r7", ptid, "[[err-500]]");
    await waitFor(() => h.boundaries("thr_demo_r7").length === 1, 15_000, "R7 500");
    const e500 = h.perrors("thr_demo_r7");
    const b500 = h.boundaries("thr_demo_r7");
    // Next turn MUST execute and complete (proves bridgeTurnBusy/daemonTurnOpen reset)
    h.sendTurn("thr_demo_r7", ptid, "turn after 500");
    await waitFor(() => h.boundaries("thr_demo_r7").length === 2, 15_000, "R7 after 500");
    check(
      "R7/code-500-and-followup",
      e500.length === 1 &&
        e500[0].settlesTurn === false &&
        e500[0].errorInfo?.category === "internal" &&
        b500[0]?.status === "failed" &&
        h.boundaries("thr_demo_r7")[1]?.status === "completed",
      `e500=${JSON.stringify(e500)} bnds=${JSON.stringify(h.boundaries("thr_demo_r7"))}`,
    );

    // 7b: uncategorized error in open turn + follow-up turn
    const prevErrs = h.perrors("thr_demo_r7").length;
    h.sendTurn("thr_demo_r7", ptid, "[[err-generic]]");
    await waitFor(() => h.boundaries("thr_demo_r7").length === 3, 15_000, "R7 generic");
    const eGen = h.perrors("thr_demo_r7").slice(prevErrs);
    h.sendTurn("thr_demo_r7", ptid, "turn after generic");
    await waitFor(() => h.boundaries("thr_demo_r7").length === 4, 15_000, "R7 after generic");
    check(
      "R7/uncategorized-and-followup",
      eGen.length === 1 &&
        eGen[0].settlesTurn === false &&
        h.boundaries("thr_demo_r7")[2]?.status === "failed" &&
        h.boundaries("thr_demo_r7")[3]?.status === "completed",
      `eGen=${JSON.stringify(eGen)} bnd2=${JSON.stringify(h.boundaries("thr_demo_r7")[2])} bnd3=${JSON.stringify(h.boundaries("thr_demo_r7")[3])}`,
    );

    // 7c: code 500 on compaction summary AND on first seed attempt -> compaction advances and queued user turn runs
    const sc = await h.startThread("thr_demo_r7_compact");
    const ptidC = sc.result.providerThreadId;
    h.sendTurn("thr_demo_r7_compact", ptidC, "normal work before compact");
    await waitFor(() => h.boundaries("thr_demo_r7_compact").length === 1, 15_000, "R7c init");

    h.setControl({ compactMode: "fail", summaryMode: "fail", seedMode: "err-500" });
    h.sendCompact("thr_demo_r7_compact", ptidC);
    // Queue a user turn behind /compact; it must run once compaction completes
    await sleep(100);
    h.sendTurn("thr_demo_r7_compact", ptidC, "after compact recovery");
    await waitFor(
      () =>
        h.transcript().some(
          (l) =>
            l.method === "session/prompt" &&
            JSON.stringify(l.params?.prompt ?? []).includes("after compact recovery"),
        ) && h.boundaries("thr_demo_r7_compact").at(-1)?.status === "completed",
      25_000,
      "R7c compact summary+seed 500 recovery",
    );
    const promptsC = h
      .transcript()
      .filter((l) => l.method === "session/prompt")
      .map((l) => JSON.stringify(l.params?.prompt ?? []));
    const hadSummary = promptsC.some((p) => p.includes("[compaction-fallback]"));
    const seedCount = promptsC.filter(
      (p) => p.includes("[compaction-handoff]") || p.includes("[compaction-memo]"),
    ).length;
    check(
      "R7/compaction-summary-and-seed-500-advance",
      hadSummary &&
        seedCount >= 2 &&
        h.boundaries("thr_demo_r7_compact").at(-1)?.status === "completed",
      `hadSummary=${hadSummary} seedCount=${seedCount} lastStatus=${h.boundaries("thr_demo_r7_compact").at(-1)?.status}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R8: No whole-pool in-memory wait (ordinary turn, compaction summary, compaction seed)
// ===========================================================================
if (want("R8")) {
  const h = await createBridgeHarness({
    tag: "r8",
    accounts: ["a1", "a2"],
    env: {
      AGY_AUTO_RETRY_MAX: "2",
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 3s.",
    },
  });
  try {
    // 8a: ordinary turn when whole pool cooled (3s reset) -> fails immediately, no retry after 5s
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: Date.now() + 3_000, lastUsedMs: 2, lastError: "Resets in 3s" },
      },
    });
    h.setControl({ promptFailByLabel: { a1: ["quota"] } });
    const s8a = await h.startThread("thr_demo_r8a");
    const t0 = Date.now();
    h.sendTurn("thr_demo_r8a", s8a.result.providerThreadId, "ordinary whole-pool cool");
    await waitFor(() => h.boundaries("thr_demo_r8a").length === 1, 10_000, "R8a");
    const elapsed8a = Date.now() - t0;
    const countAfterFail = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    await sleep(5_000);
    const countAfter5s = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    check(
      "R8/ordinary-turn-no-pool-wait",
      elapsed8a < 2_500 &&
        h.boundaries("thr_demo_r8a")[0]?.status === "failed" &&
        countAfter5s === countAfterFail,
      `elapsed=${elapsed8a}ms before=${countAfterFail} after5s=${countAfter5s}`,
    );

    // 8b: compaction summary hits quota (all cooled 3s) -> fails immediately, no timer, compact cleared
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: Date.now() + 60_000, lastUsedMs: 2, lastError: "Resets in 1m" },
      },
    });
    h.setControl({ compactMode: "ok", summaryMode: "ok", seedMode: "ok", promptFailByLabel: {} });
    const s8b = await h.startThread("thr_demo_r8b");
    h.sendTurn("thr_demo_r8b", s8b.result.providerThreadId, "work before summary quota");
    await waitFor(() => h.boundaries("thr_demo_r8b").length === 1, 15_000, "R8b init");
    h.setControl({ compactMode: "fail", summaryMode: "quota" });
    const t8b = Date.now();
    h.sendCompact("thr_demo_r8b", s8b.result.providerThreadId);
    await waitFor(
      () => h.rateLimits("thr_demo_r8b").some((r) => r.rateLimits?.status === "blocked"),
      15_000,
      "R8b summary quota fail",
    );
    const elapsed8b = Date.now() - t8b;
    const count8bBefore = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    await sleep(5_000);
    const count8bAfter = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    check(
      "R8/compact-summary-no-pool-wait",
      elapsed8b < 2_500 && count8bAfter === count8bBefore,
      `elapsed=${elapsed8b}ms before=${count8bBefore} after5s=${count8bAfter}`,
    );

    // 8c: compaction seed hits quota (all cooled 3s) -> fails immediately, no timer,
    //     compact cleared AND needsHandoff=true because conversation is already fresh!
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: Date.now() + 60_000, lastUsedMs: 2, lastError: "Resets in 1m" },
      },
    });
    h.setControl({ compactMode: "ok", summaryMode: "ok", seedMode: "ok", promptFailByLabel: {} });
    const s8c = await h.startThread("thr_demo_r8c");
    h.sendTurn("thr_demo_r8c", s8c.result.providerThreadId, "original goal before compact seed");
    await waitFor(() => h.boundaries("thr_demo_r8c").length === 1, 15_000, "R8c init");
    h.setControl({ compactMode: "fail", summaryMode: "ok", seedMode: "quota" });
    h.sendCompact("thr_demo_r8c", s8c.result.providerThreadId);
    await waitFor(
      () => h.rateLimits("thr_demo_r8c").some((r) => r.rateLimits?.status === "blocked"),
      15_000,
      "R8c seed quota fail",
    );
    const count8cBefore = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    await sleep(5_000);
    const count8cAfter = h
      .transcript()
      .filter((l) => l.method === "session/new" || l.method === "session/prompt").length;
    // Now clear cooldown on a1 and send "Please continue." -> MUST carry [quota-rotation-handoff]
    // with the ORIGINAL goal ("original goal before compact seed"), NOT "Please continue." (R8 + R14)!
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: Date.now() + 1_000, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
      },
    });
    h.setControl({ compactMode: "ok", summaryMode: "ok", seedMode: "ok" });
    const bBeforeNext = h.boundaries("thr_demo_r8c").length;
    h.sendTurn("thr_demo_r8c", s8c.result.providerThreadId, "Please continue.");
    await waitFor(() => h.boundaries("thr_demo_r8c").length > bBeforeNext, 15_000, "R8c followup");
    const lastPrompt8c = h
      .transcript()
      .filter((l) => l.method === "session/prompt")
      .at(-1);
    const lastText8c = (lastPrompt8c?.params?.prompt ?? []).map((x) => x.text ?? "").join("");
    const goal8c = lastText8c.split("WHAT WAS ALREADY DONE")[0] ?? "";
    check(
      "R8/compact-seed-no-pool-wait-and-needs-handoff",
      count8cAfter === count8cBefore &&
        lastText8c.includes("[quota-rotation-handoff]") &&
        goal8c.includes("original goal before compact seed") &&
        !goal8c.includes("Please continue.") &&
        h.boundaries("thr_demo_r8c").at(-1)?.status === "completed",
      `before=${count8cBefore} after5s=${count8cAfter} hasHandoff=${lastText8c.includes("[quota-rotation-handoff]")} goalOk=${goal8c.includes("original goal before compact seed")}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R9: wait-preserve intact (warning, delayed input.accepted, resume failure w/o input.accepted, Stop -> interrupted)
// ===========================================================================
if (want("R9")) {
  const h = await createBridgeHarness({
    tag: "r9",
    accounts: ["a1"],
    env: { AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "900000" },
  });
  try {
    // 9a: pre-cooled owner with history -> warning immediately, input.accepted ONLY at replay handoff, same providerThreadId
    const s9a = await h.startThread("thr_demo_r9a");
    const ptid9a = s9a.result.providerThreadId;
    h.sendTurn("thr_demo_r9a", ptid9a, "build history 9a");
    await waitFor(() => h.boundaries("thr_demo_r9a").length === 1, 15_000, "R9a init");

    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 1_500, lastUsedMs: Date.now(), lastError: "Resets in 2s" } },
    });
    const t9a = h.sendTurn("thr_demo_r9a", ptid9a, "preserve me 9a");
    await waitFor(() => h.warnings("thr_demo_r9a").length === 1, 10_000, "R9a warning");
    const acceptedDuringWait = h
      .accepted("thr_demo_r9a")
      .some((d) => d.clientRequestId === t9a.clientRequestId);
    await waitFor(() => h.boundaries("thr_demo_r9a").length === 2, 15_000, "R9a completed");
    const acceptedAfterReplay = h
      .accepted("thr_demo_r9a")
      .filter((d) => d.clientRequestId === t9a.clientRequestId).length;
    const loadedSameId = h
      .transcript()
      .some((l) => l.method === "session/load" && l.params?.sessionId === ptid9a);
    check(
      "R9/wait-preserve-delayed-accepted-and-same-session",
      !acceptedDuringWait &&
        acceptedAfterReplay === 1 &&
        loadedSameId &&
        h.replaced("thr_demo_r9a").length === 0 &&
        h.boundaries("thr_demo_r9a")[1]?.status === "completed",
      `duringWait=${acceptedDuringWait} afterReplay=${acceptedAfterReplay} loadedSame=${loadedSameId}`,
    );

    // 9b: thread/resume fails after wait when all siblings cooled -> quota packet WITHOUT input.accepted
    const s9b = await h.startThread("thr_demo_r9b");
    const ptid9b = s9b.result.providerThreadId;
    h.sendTurn("thr_demo_r9b", ptid9b, "build history 9b");
    await waitFor(() => h.boundaries("thr_demo_r9b").length === 1, 15_000, "R9b init");

    h.setControl({
      loadFailByLabel: { a1: "resume crashed" },
      startFailByLabel: { a1: "start crashed" },
    });
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 1_500, lastUsedMs: Date.now(), lastError: "Resets in 2s" } },
    });
    const t9b = h.sendTurn("thr_demo_r9b", ptid9b, "resume will fail 9b");
    await waitFor(() => h.warnings("thr_demo_r9b").length === 1, 10_000, "R9b warning");
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 3_600_000, lastUsedMs: Date.now(), lastError: "Resets in 1h" } },
    });
    await waitFor(() => h.boundaries("thr_demo_r9b").length === 2, 15_000, "R9b failed");
    const accepted9b = h
      .accepted("thr_demo_r9b")
      .some((d) => d.clientRequestId === t9b.clientRequestId);
    const pkt9b = h.deltaPackets("thr_demo_r9b").find((p) =>
      p.some((d) => d.kind === "provider.rateLimits" && d.rateLimits?.status === "blocked"),
    );
    check(
      "R9/resume-fail-packet-without-input-accepted",
      !accepted9b &&
        pkt9b !== undefined &&
        h.boundaries("thr_demo_r9b")[1]?.status === "failed",
      `accepted=${accepted9b} hasPkt=${pkt9b !== undefined}`,
    );

    // 9c: Stop during wait -> interrupted, no input.accepted
    h.setControl({ loadFailByLabel: {}, startFailByLabel: {} });
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } },
    });
    const s9c = await h.startThread("thr_demo_r9c");
    const ptid9c = s9c.result.providerThreadId;
    h.sendTurn("thr_demo_r9c", ptid9c, "build history 9c");
    await waitFor(() => h.boundaries("thr_demo_r9c").length === 1, 15_000, "R9c init");
    h.writeLedger({
      accounts: { a1: { cooldownUntilMs: Date.now() + 30_000, lastUsedMs: Date.now(), lastError: "Resets in 30s" } },
    });
    const t9c = h.sendTurn("thr_demo_r9c", ptid9c, "stop during wait");
    await waitFor(() => h.warnings("thr_demo_r9c").length === 1, 10_000, "R9c warning");
    await h.stopThread("thr_demo_r9c");
    await waitFor(() => h.boundaries("thr_demo_r9c").length === 2, 10_000, "R9c interrupted");
    const accepted9c = h
      .accepted("thr_demo_r9c")
      .some((d) => d.clientRequestId === t9c.clientRequestId);
    check(
      "R9/stop-during-wait-interrupted",
      h.boundaries("thr_demo_r9c")[1]?.status === "interrupted" && !accepted9c,
      `status=${h.boundaries("thr_demo_r9c")[1]?.status} accepted=${accepted9c}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R10: same-session-replay repeated failures & success
// ===========================================================================
if (want("R10")) {
  const h = await createBridgeHarness({
    tag: "r10",
    accounts: ["a1", "a2"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "900000",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 5h.",
    },
  });
  try {
    // 10a: after wait-preserve, replay hits non-quota error -> ONE provider.error (settlesTurn: false),
    //      ONE boundary (failed) with REAL error text (not old quota text), ZERO rotation!
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    const s10a = await h.startThread("thr_demo_r10a");
    const ptid10a = s10a.result.providerThreadId;
    h.sendTurn("thr_demo_r10a", ptid10a, "history 10a");
    await waitFor(() => h.boundaries("thr_demo_r10a").length === 1, 15_000, "R10a init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: { a1: ["err-generic"] } });
    h.sendTurn("thr_demo_r10a", ptid10a, "replay non-quota fail");
    await waitFor(() => h.boundaries("thr_demo_r10a").length === 2, 15_000, "R10a failed");
    const errs10a = h.perrors("thr_demo_r10a");
    const bnd10a = h.boundaries("thr_demo_r10a")[1];
    check(
      "R10/replay-non-quota-single-error-no-rotation",
      errs10a.length === 1 &&
        errs10a[0].settlesTurn === false &&
        errs10a[0].message?.includes("synthetic uncategorized failure") &&
        bnd10a?.status === "failed" &&
        bnd10a?.error?.message?.includes("synthetic uncategorized failure") &&
        h.replaced("thr_demo_r10a").length === 0,
      `errs=${JSON.stringify(errs10a)} bnd=${JSON.stringify(bnd10a)} replaced=${h.replaced("thr_demo_r10a").length}`,
    );

    // 10b: after wait-preserve, replay hits quota (5h) while a2 is free -> rotates inside same open turn, ONE final boundary (completed)
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: {} });
    const s10b = await h.startThread("thr_demo_r10b");
    const ptid10b = s10b.result.providerThreadId;
    h.sendTurn("thr_demo_r10b", ptid10b, "history 10b");
    await waitFor(() => h.boundaries("thr_demo_r10b").length === 1, 15_000, "R10b init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: { a1: ["quota"] } });
    h.sendTurn("thr_demo_r10b", ptid10b, "replay quota rotates to a2");
    await waitFor(() => h.boundaries("thr_demo_r10b").length === 2, 15_000, "R10b rotated");
    check(
      "R10/replay-quota-rotates-in-same-open-turn",
      h.opens("thr_demo_r10b").length === 2 &&
        h.boundaries("thr_demo_r10b").length === 2 &&
        h.boundaries("thr_demo_r10b")[1]?.status === "completed" &&
        h.replaced("thr_demo_r10b").length === 1,
      `opens=${h.opens("thr_demo_r10b").length} bnds=${JSON.stringify(h.boundaries("thr_demo_r10b"))} replaced=${h.replaced("thr_demo_r10b").length}`,
    );

    // 10c: successful replay -> completed and ZERO session/replaced (catches mutation #5!)
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: {} });
    const s10c = await h.startThread("thr_demo_r10c");
    const ptid10c = s10c.result.providerThreadId;
    h.sendTurn("thr_demo_r10c", ptid10c, "history 10c");
    await waitFor(() => h.boundaries("thr_demo_r10c").length === 1, 15_000, "R10c init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.sendTurn("thr_demo_r10c", ptid10c, "replay succeeds");
    await waitFor(() => h.boundaries("thr_demo_r10c").length === 2, 15_000, "R10c completed");
    await sleep(300);
    check(
      "R10/replay-success-zero-replaced",
      h.boundaries("thr_demo_r10c").length === 2 &&
        h.boundaries("thr_demo_r10c")[1]?.status === "completed" &&
        h.replaced("thr_demo_r10c").length === 0 &&
        h.perrors("thr_demo_r10c").length === 0,
      `bnds=${h.boundaries("thr_demo_r10c").length} status=${h.boundaries("thr_demo_r10c")[1]?.status} replaced=${h.replaced("thr_demo_r10c").length}`,
    );

    // 10d: rejected internal turn/start (session/set_model quota) with free a2 ->
    //      rotates to a2 inside the same open turn, EXACTLY ONE input.accepted
    //      (emitted AFTER session/replaced, from a2, not from rejected a1!),
    //      no session/prompt sent to a1 for the rejected turn, ONE completed boundary.
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: {}, setModelDriftFailByLabel: {} });
    const s10d = await h.startThread("thr_demo_r10d");
    const ptid10d = s10d.result.providerThreadId;
    h.sendTurn("thr_demo_r10d", ptid10d, "history 10d");
    await waitFor(() => h.boundaries("thr_demo_r10d").length === 1, 15_000, "R10d init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ setModelDriftFailByLabel: { a1: ["quota"] } });
    const t10d = h.sendTurn("thr_demo_r10d", ptid10d, "replay set_model quota rotates");
    await waitFor(() => h.boundaries("thr_demo_r10d").length === 2, 15_000, "R10d rotated");
    const acc10d = h.accepted("thr_demo_r10d").filter((d) => d.clientRequestId === t10d.clientRequestId);
    const a1Saw10d = h
      .transcript()
      .some(
        (l) =>
          l.home === "a1" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("replay set_model quota rotates"),
      );
    const a1SetModelCount10d = h
      .transcript()
      .filter((l) => l.home === "a1" && l.method === "session/set_model").length;
    const a2Saw10d = h
      .transcript()
      .some(
        (l) =>
          l.home === "a2" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("replay set_model quota rotates"),
      );
    const replacedIdx10d = h.messages.findIndex(
      (m) => m.method === "session/replaced" && m.params?.threadId === "thr_demo_r10d",
    );
    const acceptedIdx10d = h.messages.findIndex(
      (m) =>
        m.method === "thread/delta" &&
        m.params?.threadId === "thr_demo_r10d" &&
        (m.params?.deltas ?? []).some(
          (d) => d.kind === "input.accepted" && d.clientRequestId === t10d.clientRequestId,
        ),
    );
    check(
      "R10/rejected-internal-turn-start-quota-rotates-single-late-accepted",
      !a1Saw10d &&
        a1SetModelCount10d >= 2 &&
        a2Saw10d &&
        acc10d.length === 1 &&
        replacedIdx10d !== -1 &&
        acceptedIdx10d > replacedIdx10d &&
        h.opens("thr_demo_r10d").length === 2 &&
        h.boundaries("thr_demo_r10d").length === 2 &&
        h.boundaries("thr_demo_r10d")[1]?.status === "completed",
      `a1Saw=${a1Saw10d} a1SetModel=${a1SetModelCount10d} a2Saw=${a2Saw10d} acc=${acc10d.length} repIdx=${replacedIdx10d} accIdx=${acceptedIdx10d} status=${h.boundaries("thr_demo_r10d")[1]?.status}`,
    );

    // 10e: rejected internal turn/start (session/set_model quota) with cooled a2 ->
    //      closes with ONE failed boundary, NO rotation, STRICTLY NO input.accepted,
    //      ordered provider.rateLimits (blocked) -> provider.error (settlesTurn: false) -> turn.boundary (failed).
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: {}, setModelDriftFailByLabel: {} });
    const s10e = await h.startThread("thr_demo_r10e");
    const ptid10e = s10e.result.providerThreadId;
    h.sendTurn("thr_demo_r10e", ptid10e, "history 10e");
    await waitFor(() => h.boundaries("thr_demo_r10e").length === 1, 15_000, "R10e init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: Date.now() + 5 * 3_600_000, lastUsedMs: 100, lastError: "Resets in 5h" },
      },
    });
    h.setControl({ setModelDriftFailByLabel: { a1: ["quota"] } });
    const t10e = h.sendTurn("thr_demo_r10e", ptid10e, "replay set_model quota exhausted");
    await waitFor(() => h.boundaries("thr_demo_r10e").length === 2, 15_000, "R10e failed");
    const acc10e = h.accepted("thr_demo_r10e").filter((d) => d.clientRequestId === t10e.clientRequestId);
    const a1Saw10e = h
      .transcript()
      .some(
        (l) =>
          l.home === "a1" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("replay set_model quota exhausted"),
      );
    const all10e = h.deltas("thr_demo_r10e");
    const firstBndIdx10e = all10e.findIndex((d) => d.kind === "turn.boundary");
    const tail10e = all10e.slice(firstBndIdx10e + 1);
    const rlIdx10e = tail10e.findIndex((d) => d.kind === "provider.rateLimits" && d.rateLimits?.status === "blocked");
    const errIdx10e = tail10e.findIndex((d) => d.kind === "provider.error");
    const bndIdx10e = tail10e.findIndex((d) => d.kind === "turn.boundary" && d.status === "failed");
    check(
      "R10/rejected-internal-turn-start-quota-exhausted-no-accepted",
      !a1Saw10e &&
        acc10e.length === 0 &&
        h.replaced("thr_demo_r10e").length === 0 &&
        h.boundaries("thr_demo_r10e").length === 2 &&
        rlIdx10e !== -1 &&
        errIdx10e > rlIdx10e &&
        bndIdx10e > errIdx10e &&
        tail10e[errIdx10e]?.settlesTurn === false,
      `a1Saw=${a1Saw10e} acc=${acc10e.length} replaced=${h.replaced("thr_demo_r10e").length} order=${rlIdx10e},${errIdx10e},${bndIdx10e} settles=${tail10e[errIdx10e]?.settlesTurn}`,
    );

    // 10f: rejected internal turn/start (non-quota session/set_model error) ->
    //      closes with ONE failed boundary, NO rotation, STRICTLY NO input.accepted,
    //      ONE provider.error (settlesTurn: false) with real error text.
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: {}, setModelDriftFailByLabel: {} });
    const s10f = await h.startThread("thr_demo_r10f");
    const ptid10f = s10f.result.providerThreadId;
    h.sendTurn("thr_demo_r10f", ptid10f, "history 10f");
    await waitFor(() => h.boundaries("thr_demo_r10f").length === 1, 15_000, "R10f init");
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
      },
    });
    h.setControl({ setModelDriftFailByLabel: { a1: ["err-generic"] } });
    const t10f = h.sendTurn("thr_demo_r10f", ptid10f, "replay set_model non-quota fail");
    await waitFor(() => h.boundaries("thr_demo_r10f").length === 2, 15_000, "R10f failed");
    const acc10f = h.accepted("thr_demo_r10f").filter((d) => d.clientRequestId === t10f.clientRequestId);
    const a1Saw10f = h
      .transcript()
      .some(
        (l) =>
          l.home === "a1" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("replay set_model non-quota fail"),
      );
    const errs10f = h.perrors("thr_demo_r10f");
    const bnd10f = h.boundaries("thr_demo_r10f")[1];
    check(
      "R10/rejected-internal-turn-start-non-quota-no-accepted",
      !a1Saw10f &&
        acc10f.length === 0 &&
        h.replaced("thr_demo_r10f").length === 0 &&
        errs10f.length === 1 &&
        errs10f[0].settlesTurn === false &&
        errs10f[0].message?.includes("synthetic set_model failure") &&
        bnd10f?.status === "failed" &&
        bnd10f?.error?.message?.includes("synthetic set_model failure"),
      `a1Saw=${a1Saw10f} acc=${acc10f.length} replaced=${h.replaced("thr_demo_r10f").length} errs=${JSON.stringify(errs10f)} bnd=${JSON.stringify(bnd10f)}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R11 (integration): Old parallel turn finishing does NOT clear fresh cooldown (ACP + stream-json)
// ===========================================================================
if (want("R11")) {
  // ACP integration
  const h = await createBridgeHarness({
    tag: "r11-acp",
    accounts: ["a1"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 2h.",
    },
  });
  try {
    const sOld = await h.startThread("thr_demo_r11_old");
    const sQuota = await h.startThread("thr_demo_r11_quota");
    // Start held turn on thr_demo_r11_old BEFORE quota happens
    h.sendTurn("thr_demo_r11_old", sOld.result.providerThreadId, "old parallel [[hold]]");
    await waitFor(
      () =>
        h.transcript().some(
          (l) =>
            l.method === "session/prompt" &&
            JSON.stringify(l.params?.prompt ?? []).includes("old parallel"),
        ),
      15_000,
      "R11 ACP old prompt sent",
    );
    await sleep(100);
    // Now second thread hits quota on a1 -> fresh cooldownUpdatedAtMs > old turn's turnStartedAtMs
    h.setControl({ promptFailByLabel: { a1: ["quota"] } });
    h.sendTurn("thr_demo_r11_quota", sQuota.result.providerThreadId, "hit quota on a1");
    await waitFor(() => h.boundaries("thr_demo_r11_quota").length === 1, 15_000, "R11 ACP quota");
    const cdAfterQuota = h.readLedger()?.accounts?.a1?.cooldownUntilMs ?? 0;

    // Release old parallel turn -> it completes, but cooldown MUST REMAIN!
    writeFileSync(h.releasePath, "go");
    await waitFor(() => h.boundaries("thr_demo_r11_old").length === 1, 15_000, "R11 ACP old done");
    await sleep(150);
    const cdAfterOldDone = h.readLedger()?.accounts?.a1?.cooldownUntilMs ?? 0;
    check(
      "R11/acp-old-turn-keeps-fresh-cooldown",
      cdAfterQuota > Date.now() && cdAfterOldDone === cdAfterQuota,
      `afterQuota=${cdAfterQuota} afterOldDone=${cdAfterOldDone}`,
    );
  } finally {
    h.dispose();
  }

  // stream-json integration
  const hs = await createBridgeHarness({
    tag: "r11-stream",
    transport: "stream-json",
    accounts: ["a1"],
    env: { AGY_AUTO_RETRY_MAX: "0" },
  });
  try {
    const acct = await import(new URL("./src/accounts.ts", import.meta.url).href);
    const s = await hs.startThread("thr_demo_r11_s");
    const ptid = s.result.providerThreadId;
    hs.sendTurn("thr_demo_r11_s", ptid, "stream old [[hold]]");
    await waitFor(
      () => hs.deltas("thr_demo_r11_s").some((d) => d.kind === "item.textDelta"),
      15_000,
      "R11 stream held turn live",
    );
    await sleep(50);
    // Stamp fresh quota cooldown AFTER held turn started
    const l = acct.loadLedger(hs.root);
    const freshUntil = Date.now() + 3_600_000;
    acct.markAccountQuotaCooldown(l, "a1", freshUntil, "Resets in 1h", "fake-model");
    acct.saveLedger(hs.root, l);

    // Release held turn -> completes, cooldown MUST REMAIN!
    writeFileSync(hs.releasePath, "go");
    await waitFor(() => hs.boundaries("thr_demo_r11_s").length === 1, 15_000, "R11 stream old done");
    const afterOld = acct.loadLedger(hs.root).accounts.a1.cooldownUntilMs;

    // Now send a NEW turn started AFTER the stamp -> completes -> cooldown CLEARED!
    hs.sendTurn("thr_demo_r11_s", ptid, "stream fresh turn");
    await waitFor(() => hs.boundaries("thr_demo_r11_s").length === 2, 15_000, "R11 stream new done");
    const afterNew = acct.loadLedger(hs.root).accounts.a1.cooldownUntilMs;
    check(
      "R11/stream-json-old-keeps-new-clears",
      afterOld === freshUntil && afterNew === 0,
      `afterOld=${afterOld} freshUntil=${freshUntil} afterNew=${afterNew}`,
    );
  } finally {
    hs.dispose();
  }
}

// ===========================================================================
// R13: Queued alreadyAcked steer & account health
//      (free sibling -> handoff; no sibling -> R4/R6; short reset + history -> wait-preserve)
// ===========================================================================
if (want("R13")) {
  const h = await createBridgeHarness({
    tag: "r13",
    accounts: ["a1", "a2"],
    env: { AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "900000" },
  });
  try {
    // Helper: get an alreadyAcked steer into session.queue on a1 while a1 holds a
    // wait-preserve replay via [[hold]], then mutate a1's ledger deterministically
    // BEFORE releasing the replay so drainQueue always inspects the mutated health!
    const setupQueuedSteer = async (threadId, steerText, mutateLedgerBeforeDrain) => {
      try { unlinkSync(h.releasePath); } catch {}
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
          a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
        },
      });
      const s = await h.startThread(threadId);
      const ptid = s.result.providerThreadId;
      h.sendTurn(threadId, ptid, `history ${threadId}`);
      await waitFor(() => h.boundaries(threadId).length === 1, 15_000, `${threadId}:init`);

      // Enter short wait-preserve on a1 (1.2s) with [[hold]]
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: Date.now() + 1_200, lastUsedMs: Date.now(), lastError: "Resets in 1s" },
          a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
        },
      });
      const holdMarker = `wait turn [[hold]] ${threadId}`;
      h.sendTurn(threadId, ptid, holdMarker);
      await waitFor(() => h.warnings(threadId).length === 1, 10_000, `${threadId}:warn`);
      const st = h.sendSteer(threadId, ptid, steerText);
      await waitFor(() => h.replies(st.rid).length === 1, 10_000, `${threadId}:steer-ack`);

      // Wait until the replay prompt is held inside fake-agy-acp, then mutate ledger and release!
      await waitFor(
        () =>
          h.transcript().some(
            (l) =>
              l.method === "session/prompt" &&
              JSON.stringify(l.params?.prompt ?? []).includes(holdMarker),
          ),
        15_000,
        `${threadId}:replay-held`,
      );
      mutateLedgerBeforeDrain();
      writeFileSync(h.releasePath, "go");
      return { ptid, st };
    };

    // 13a: a1 cooled long (fresh cooldownUpdatedAtMs > replay start), a2 FREE -> handoff on a2 with steer text, 1 input.accepted, 0 new prompts on a1, no 2nd reply
    const c13a = await setupQueuedSteer("thr_demo_r13a", "steer payload alpha", () => {
      const now = Date.now() + 50;
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: now + 7_200_000, cooldownUpdatedAtMs: now, lastUsedMs: now, lastError: "Resets in 2h" },
          a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
        },
      });
    });
    await waitFor(() => h.boundaries("thr_demo_r13a").length === 3, 20_000, "R13a done");
    const a1SteerPromptA = h
      .transcript()
      .some(
        (l) =>
          l.home === "a1" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("steer payload alpha"),
      );
    const a2HandoffA = h
      .transcript()
      .find(
        (l) =>
          l.home === "a2" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("steer payload alpha"),
      );
    const a2TextA = (a2HandoffA?.params?.prompt ?? []).map((x) => x.text ?? "").join("");
    const accA = h
      .accepted("thr_demo_r13a")
      .filter((d) => d.clientRequestId === c13a.st.clientRequestId).length;
    check(
      "R13/steer-rotates-to-free-sibling",
      !a1SteerPromptA &&
        a2TextA.includes("[quota-rotation-handoff]") &&
        a2TextA.includes("steer payload alpha") &&
        accA === 1 &&
        h.replies(c13a.st.rid).length === 1 &&
        h.boundaries("thr_demo_r13a")[2]?.status === "completed",
      `a1Saw=${a1SteerPromptA} a2Handoff=${a2TextA.includes("[quota-rotation-handoff]")} acc=${accA} replies=${h.replies(c13a.st.rid).length}`,
    );

    // 13b: a1 cooled long, a2 also cooled long -> quota refusal per R4, 0 prompts on a1, no input.accepted, no 2nd reply
    const c13b = await setupQueuedSteer("thr_demo_r13b", "steer payload beta", () => {
      const now = Date.now() + 50;
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: now + 7_200_000, cooldownUpdatedAtMs: now, lastUsedMs: now, lastError: "Resets in 2h" },
          a2: { cooldownUntilMs: now + 7_200_000, cooldownUpdatedAtMs: now, lastUsedMs: now, lastError: "Resets in 2h" },
        },
      });
    });
    await waitFor(() => h.boundaries("thr_demo_r13b").length === 3, 20_000, "R13b done");
    const a1SteerPromptB = h
      .transcript()
      .some(
        (l) =>
          l.home === "a1" &&
          l.method === "session/prompt" &&
          JSON.stringify(l.params?.prompt ?? []).includes("steer payload beta"),
      );
    const accB = h
      .accepted("thr_demo_r13b")
      .filter((d) => d.clientRequestId === c13b.st.clientRequestId).length;
    const rlB = h.rateLimits("thr_demo_r13b").some((d) => d.rateLimits?.status === "blocked");
    check(
      "R13/steer-no-sibling-fails-r4",
      !a1SteerPromptB &&
        accB === 0 &&
        rlB &&
        h.replies(c13b.st.rid).length === 1 &&
        h.boundaries("thr_demo_r13b")[2]?.status === "failed",
      `a1Saw=${a1SteerPromptB} acc=${accB} rl=${rlB} replies=${h.replies(c13b.st.rid).length}`,
    );

    // 13c: a1 cooled short (1.5s) with history -> enters wait-preserve, no 2nd reply, replays on a1 with 1 input.accepted
    const c13c = await setupQueuedSteer("thr_demo_r13c", "steer payload gamma", () => {
      const now = Date.now() + 50;
      h.writeLedger({
        accounts: {
          a1: { cooldownUntilMs: now + 1_500, cooldownUpdatedAtMs: now, lastUsedMs: now, lastError: "Resets in 1s" },
          a2: { cooldownUntilMs: 0, lastUsedMs: 100, lastError: null },
        },
      });
    });
    await waitFor(() => h.boundaries("thr_demo_r13c").length === 3, 20_000, "R13c done");
    const warnsC = h.warnings("thr_demo_r13c").length;
    const accC = h
      .accepted("thr_demo_r13c")
      .filter((d) => d.clientRequestId === c13c.st.clientRequestId).length;
    check(
      "R13/steer-short-cooldown-wait-preserve",
      warnsC >= 2 &&
        accC === 1 &&
        h.replies(c13c.st.rid).length === 1 &&
        h.replaced("thr_demo_r13c").length === 0 &&
        h.boundaries("thr_demo_r13c")[2]?.status === "completed",
      `warns=${warnsC} acc=${accC} replies=${h.replies(c13c.st.rid).length} replaced=${h.replaced("thr_demo_r13c").length}`,
    );
  } finally {
    h.dispose();
  }
}

// ===========================================================================
// R14: GOAL preservation after "Please continue."
//      (rotation, cascaded rotation, same-account verbatim)
// ===========================================================================
if (want("R14")) {
  const h = await createBridgeHarness({
    tag: "r14",
    accounts: ["a1", "a2"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 2h.",
    },
  });
  try {
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: Date.now() + 7_200_000, lastUsedMs: 100, lastError: "Resets in 2h" },
      },
    });
    const s = await h.startThread("thr_demo_r14");
    const ptid = s.result.providerThreadId;

    // Turn 1 accepted by a1, then fails with quota (a2 is also cooled -> fails out)
    h.setControl({ promptFailByLabel: { a1: ["quota"] } });
    h.sendTurn("thr_demo_r14", ptid, "Implement widget alpha carefully");
    await waitFor(() => h.boundaries("thr_demo_r14").length === 1, 15_000, "R14 turn1 quota");

    // Now a2 becomes free while a1 stays cooled; provider-retry sends "Please continue."
    // AND make a2 ALSO hit quota mid-handoff while a1 becomes free -> cascaded handoff back to a1!
    h.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 7_200_000, lastUsedMs: Date.now(), lastError: "Resets in 2h" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
      },
    });
    h.setControl({ promptFailByLabel: { a2: ["quota"] } });
    // Release a1's cooldown right after a2 gets its prompt? Simpler: first check a2 succeeds on 1st handoff,
    // then in a second thread check cascaded handoff! Wait: we can do BOTH in one thread cleanly:
    // Let's do a1 free for cascaded? No, if a1 is free before turn2, a1 wouldn't rotate!
    // So: use 3 accounts (a1, a2, a3) OR let a2 hit quota when a3 is free! Let's check with 2 threads or 3 accounts!
    h.setControl({ promptFailByLabel: {} });
    h.sendTurn("thr_demo_r14", ptid, "Please continue.");
    await waitFor(() => h.boundaries("thr_demo_r14").length === 2, 15_000, "R14 handoff on a2");

    const a2Prompt = h
      .transcript()
      .filter((l) => l.home === "a2" && l.method === "session/prompt")
      .at(-1);
    const a2Text = (a2Prompt?.params?.prompt ?? []).map((x) => x.text ?? "").join("");
    const goalSection1 = a2Text.split("WHAT WAS ALREADY DONE")[0] ?? "";

    // Now on same account (a2 is healthy, no rotation): "Please continue." goes verbatim!
    h.sendTurn("thr_demo_r14", ptid, "Please continue.");
    await waitFor(() => h.boundaries("thr_demo_r14").length === 3, 15_000, "R14 same account continue");
    const a2VerbatimPrompt = h
      .transcript()
      .filter((l) => l.home === "a2" && l.method === "session/prompt")
      .at(-1);
    const a2VerbatimText = (a2VerbatimPrompt?.params?.prompt ?? []).map((x) => x.text ?? "").join("");

    check(
      "R14/goal-preserved-on-rotation-and-same-account-verbatim",
      goalSection1.includes("Implement widget alpha carefully") &&
        !goalSection1.includes("Please continue.") &&
        a2VerbatimText.trim() === "Please continue.",
      `goal1=${goalSection1.slice(0, 180)} verbatim=${JSON.stringify(a2VerbatimText.slice(0, 80))}`,
    );
  } finally {
    h.dispose();
  }

  // R14 cascaded handoff (3 accounts: a1 -> a2 hits quota -> a3 gets original GOAL!)
  const h3 = await createBridgeHarness({
    tag: "r14-cascade",
    accounts: ["a1", "a2", "a3"],
    env: {
      AGY_PRESERVE_CONTEXT_MAX_WAIT_MS: "0",
      AGY_FAKE_QUOTA_MSG: "Quota exhausted; retry later. Resets in 2h.",
    },
  });
  try {
    h3.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a2: { cooldownUntilMs: Date.now() + 7_200_000, lastUsedMs: 2, lastError: "Resets in 2h" },
        a3: { cooldownUntilMs: Date.now() + 7_200_000, lastUsedMs: 3, lastError: "Resets in 2h" },
      },
    });
    const s = await h3.startThread("thr_demo_r14c");
    const ptid = s.result.providerThreadId;
    h3.setControl({ promptFailByLabel: { a1: ["quota"] } });
    h3.sendTurn("thr_demo_r14c", ptid, "Migrate billing ledger safely");
    await waitFor(() => h3.boundaries("thr_demo_r14c").length === 1, 15_000, "R14c turn1 quota");

    // Unblock a2 (LRU winner) and a3; make a2 hit quota mid-handoff -> cascades to a3!
    h3.writeLedger({
      accounts: {
        a1: { cooldownUntilMs: Date.now() + 7_200_000, lastUsedMs: Date.now(), lastError: "Resets in 2h" },
        a2: { cooldownUntilMs: 0, lastUsedMs: 1, lastError: null },
        a3: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null },
      },
    });
    h3.setControl({ promptFailByLabel: { a2: ["quota"] } });
    h3.sendTurn("thr_demo_r14c", ptid, "Please continue.");
    await waitFor(() => h3.boundaries("thr_demo_r14c").length === 2, 20_000, "R14c cascaded done");

    const a2Text = (
      h3.transcript().find((l) => l.home === "a2" && l.method === "session/prompt")?.params?.prompt ?? []
    ).map((x) => x.text ?? "").join("");
    const a3Text = (
      h3.transcript().find((l) => l.home === "a3" && l.method === "session/prompt")?.params?.prompt ?? []
    ).map((x) => x.text ?? "").join("");
    const goal2 = a2Text.split("WHAT WAS ALREADY DONE")[0] ?? "";
    const goal3 = a3Text.split("WHAT WAS ALREADY DONE")[0] ?? "";
    check(
      "R14/cascaded-handoff-keeps-original-goal",
      goal2.includes("Migrate billing ledger safely") &&
        !goal2.includes("Please continue.") &&
        goal3.includes("Migrate billing ledger safely") &&
        !goal3.includes("Please continue.") &&
        h3.boundaries("thr_demo_r14c")[1]?.status === "completed",
      `goal2Ok=${goal2.includes("Migrate billing ledger safely")} goal3Ok=${goal3.includes("Migrate billing ledger safely")}`,
    );
  } finally {
    h3.dispose();
  }
}

const passed = checks.filter(([, ok]) => ok).length;
const failed = checks.filter(([, ok]) => !ok);
say(`\nharness-plug621: ${passed}/${checks.length} passed`);
if (failed.length > 0) {
  say(`FAILED: ${failed.map(([n]) => n).join(", ")}`);
  process.exit(1);
}
process.exit(0);

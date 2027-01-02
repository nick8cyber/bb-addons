/**
 * Acceptance harness for PLUG-613 (spec rev 35 / recovery rev 14 / ADR-0030):
 *   L1  #3501 / SUBSCRIPTION_REQUIRED / valid license of this product across all error paths
 *   L2  Cause priority order (license > quota / auth-dead / model; ToS & validation > license; toolError ignored; #35012 ignored)
 *   L3  Exact single-line agent text license refusal (single-chunk, chunked, 2nd segment, compact summary/seed, no sibling)
 *   L4  False-positive protection (prose quote, multiline, no (#3501), >600 chars, marker followed by tool call)
 *   L5  Out-of-band `agy models` probe after #3501 (bypasses 30m throttle, 4 outcomes, 5m dedup, open breaker, no self-blocking)
 *   L6  Ordinary `agy models` probe parking (VALIDATION_REQUIRED, eligibility block + URL, ToS — after >400 char preamble)
 *   L7  No parking on unrecognized probe failures / bare accounts.google.com / location / #3501 / valid catalog + stderr / open breaker
 *   L8  Probe log format & redaction (>16 384 stderr, token crossing 400-char tail, token with .-+~ sliced at 16 384 left boundary, multiline)
 *   L9  Consecutive unrecognized probe failures (`probeFailure` streak, >=3 & >=30m, once per 24h, reset on success/park, preserved on unsupported, corrupted field)
 *   L9a Spawn error (`child.on('error')` increments count by 1, `exit spawn-error cause=unrecognized`) vs unavailable install (no spawn, `probeFailure` untouched)
 *   L10 Probe parking limit (`PROBE_PARK_LIMIT = 2` / `PROBE_PARK_WINDOW_MS = 6h`, merged `loadLedger` including satellite overlay scenario, hot turn uncapped)
 *
 * Strictly offline (fake-agy-acp.mjs & fake-agy-errors.mjs), zero-leak synthetic labels.
 * Usage: node harness-plug613.mjs
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const {
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
  PROBE_PARK_LIMIT,
  PROBE_PARK_WINDOW_MS,
  checkIneligibleBreaker,
  isAccountIneligible,
  isAgentLicenseMessage,
  isAgentMarkerCandidate,
  isLicenseRefusal,
  isProbeParkingLimitReached,
  loadAccountModels,
  loadLedger,
  markAccountModelUnsupported,
} = await import(new URL("./src/accounts.ts", import.meta.url).href);

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok), detail]);
  process.stderr.write(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}\n`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const root = trackedMkdtemp(join(tmpdir(), "agy-plug613-"));
const workspace = join(root, "ws");
mkdirSync(workspace, { recursive: true });

const acpShim = join(root, "fake-agy-acp-shim");
const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
writeFileSync(acpShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`);
chmodSync(acpShim, 0o755);

const errShim = join(root, "fake-agy-errors-shim");
const fakeErr = new URL("./fake-agy-errors.mjs", import.meta.url).pathname;
writeFileSync(errShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeErr}" "$@"\n`);
chmodSync(errShim, 0o755);

let envSeq = 0;
async function createAcpEnv(name, labels = ["a1", "a2"], opts = {}) {
  const dir = join(root, `${name}-${++envSeq}`);
  mkdirSync(dir, { recursive: true });
  const controlFile = join(dir, "control.json");
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(controlFile, JSON.stringify(opts.control ?? {}));
  writeFileSync(transcript, "");
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(
      join(cli, "antigravity-oauth-token"),
      '{"auth_method":"consumer"}\n',
    );
  }
  const initialAccounts = {};
  const now = Date.now();
  for (let i = 0; i < labels.length; i++) {
    initialAccounts[labels[i]] = {
      cooldownUntilMs: 0,
      lastUsedMs: 1_700_000_000_000 + i * 1000,
      lastError: null,
      ...(opts.accounts?.[labels[i]] ?? {}),
    };
  }
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({ accounts: initialAccounts }),
  );
  if (opts.seedFreshCatalog !== false) {
    const models = {};
    for (const label of labels) {
      models[label] = {
        raw: [{ id: "fake-model", displayName: "Fake Model" }],
        families: ["fake-model"],
        unsupported: {},
        atMs: now,
      };
    }
    writeFileSync(
      join(dir, "accounts-models.json"),
      JSON.stringify({ accounts: models }),
    );
  }

  process.env.AGY_TRANSPORT = "acp";
  process.env.AGY_PATH = opts.agyPath ?? acpShim;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_ACCOUNTS = "1";
  process.env.AGY_QUOTA_PROBE = "0";
  process.env.AGY_FAKE_CONTROL = controlFile;
  process.env.AGY_FAKE_TRANSCRIPT = transcript;
  delete process.env.AGY_FAKE_ERROR_MODE;
  delete process.env.AGY_FAKE_MODE_BY_LABEL;
  delete process.env.AGY_FAKE_MODELS_BY_LABEL;

  const messages = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  let buf = "";
  process.stdout.write = (chunk, encoding, cb) => {
    const callback = typeof encoding === "function" ? encoding : cb;
    buf += typeof chunk === "string" ? chunk : chunk.toString();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        try {
          messages.push(JSON.parse(line));
        } catch {}
      }
    }
    callback?.();
    return true;
  };

  const tag = `${name}-${envSeq}`;
  const mod = await import(new URL(`./dist/host.js?${tag}`, import.meta.url).href);
  const bridge = mod.experimental_providerBridge;
  bridge.start({ pluginId: "provider-agy", dataDir: dir, tempDir: dir });

  const startedThreads = new Set();
  let rpcId = 1;
  let creqN = 0;
  const creq = () =>
    `creq_${"aaaaaaaaaa".slice(0, 9)}${"abcdefghjkmnpqrstuvwxyz"[creqN++ % 24]}`;
  const send = (method, params = {}) => {
    if (
      (method === "thread/start" || method === "thread/resume") &&
      typeof params.threadId === "string"
    ) {
      startedThreads.add(params.threadId);
    }
    const id = rpcId++;
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  send("initialize", {
    protocolVersion: 2,
    client: { name: "harness-plug613", version: "1" },
    grammarVersions: [2, 3],
  });
  const replyOf = (id) => messages.find((m) => m.id === id);
  const ptidOf = (tid) =>
    messages
      .filter((m) => m.method === "thread/identity" && m.params?.threadId === tid)
      .at(-1)?.params?.providerThreadId ??
    messages.find((m) => m.result?.providerThreadId && startedThreads.has(tid))
      ?.result?.providerThreadId ??
    "fake-conv";
  const baseOptions = {
    model: "fake-model",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  const compactMention = {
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
  };
  const sendTurn = (tid, text, optsOverride = baseOptions) =>
    send("turn/start", {
      threadId: tid,
      providerThreadId: ptidOf(tid),
      input: [{ type: "text", text, mentions: [] }],
      clientRequestId: creq(),
      options: optsOverride,
    });
  const sendCompact = (tid, optsOverride = baseOptions) =>
    send("turn/start", {
      threadId: tid,
      providerThreadId: ptidOf(tid),
      input: [{ type: "text", text: "/compact", mentions: [compactMention] }],
      clientRequestId: creq(),
      options: optsOverride,
    });
  const deltasOf = (tid) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params.deltas ?? []);
  const notifications = (method, tid) =>
    messages.filter(
      (m) => m.method === method && (tid === undefined || m.params?.threadId === tid),
    );
  const setControl = (patch) => {
    const cur = JSON.parse(readFileSync(controlFile, "utf8"));
    writeFileSync(controlFile, JSON.stringify({ ...cur, ...patch }));
  };
  const readLog = () => {
    const p = join(dir, "acp-wrapper.log");
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  };
  const readTranscript = () =>
    readFileSync(transcript, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  const probeCount = (label) =>
    readTranscript().filter((r) => r.__models === true && r.home === label).length;
  const readLedger = () => loadLedger(dir);
  const readModels = () => loadAccountModels(dir);
  const close = async () => {
    for (const tid of startedThreads) {
      try {
        bridge.handleLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId++,
            method: "thread/stop",
            params: { threadId: tid, intent: "release", activeTurnId: null },
          }),
        );
      } catch {}
    }
    startedThreads.clear();
    process.stdout.write = origWrite;
  };

  return {
    dir,
    controlFile,
    transcript,
    messages,
    bridge,
    baseOptions,
    send,
    sendTurn,
    sendCompact,
    replyOf,
    deltasOf,
    notifications,
    setControl,
    readLog,
    readTranscript,
    probeCount,
    readLedger,
    readModels,
    close,
  };
}

// ============================================================================
// L1 & L2 unit checks: forms, priority, toolError, #35012
// ============================================================================
{
  check("L1/unit/subscription-required", isLicenseRefusal("SUBSCRIPTION_REQUIRED") && isAccountIneligible("SUBSCRIPTION_REQUIRED"));
  check("L1/unit/subscription-required-lower", isLicenseRefusal("error: subscription_required"));
  check("L1/unit/hash-3501", isLicenseRefusal("Failure (#3501)") && isAccountIneligible("Failure (#3501)"));
  check("L1/unit/valid-license-phrase", isLicenseRefusal("You do not have a valid license of this product.") && isAccountIneligible("You do not have a valid license of this product."));
  check("L2/unit/hash-35012-not-license", !isLicenseRefusal("issue #35012") && !isAccountIneligible("issue #35012"));
  check(
    "L3/unit/isAgentLicenseMessage-exact",
    isAgentLicenseMessage("\n⚠ You do not have a valid license of this product. Please upgrade (#3501)\n") === true &&
      isAgentLicenseMessage("⚠ You do not have a valid license of this product (#3501)") === true,
  );
  check(
    "L4/unit/isAgentLicenseMessage-rejects-fp",
    !isAgentLicenseMessage("Quoted: You do not have a valid license of this product (#3501)") &&
      !isAgentLicenseMessage("⚠ You do not have a valid license of this product (#3501)\nLine 2") &&
      !isAgentLicenseMessage("⚠ You do not have a valid license of this product.") &&
      !isAgentLicenseMessage(`⚠ You do not have a valid license of this product. ${"a".repeat(580)} (#3501)`) &&
      !isAgentMarkerCandidate("⚠ You do not have a valid license of this product (#3501)\nLine 2") &&
      !isAgentMarkerCandidate(`⚠ You do not have a valid license of this product. ${"a".repeat(580)} (#3501)`),
  );
  {
    const samples = [
      "\n⚠ You do not have a valid license of this product. Please check your plan (#3501)\n",
      "\n⚠ You do not have a valid license of this product (#3501)\n",
    ];
    const failedPrefixes = [];
    for (const sample of samples) {
      for (let i = 1; i <= sample.length; i++) {
        const prefix = sample.slice(0, i);
        if (!isAgentMarkerCandidate(prefix)) {
          failedPrefixes.push(JSON.stringify(prefix));
        }
      }
    }
    check(
      "L3/unit/isAgentMarkerCandidate-prefixes",
      isAgentMarkerCandidate("\n") &&
        isAgentMarkerCandidate("⚠") &&
        isAgentMarkerCandidate("⚠ You do not have ") &&
        isAgentMarkerCandidate("⚠ You do not have a valid license of this product. Please check") &&
        isAgentMarkerCandidate("⚠ You do not have a valid license of this product ") &&
        failedPrefixes.length === 0,
      failedPrefixes.length > 0 ? `failed=${failedPrefixes.slice(0, 5).join(", ")}` : "",
    );
    check(
      "L3/unit/isAgentMarkerCandidate-rejects-edge-cases",
      !isAgentMarkerCandidate("⚠ You do not have a valid license of this product\n") &&
        !isAgentMarkerCandidate("⚠ You do not have a valid license of this product\r") &&
        !isAgentMarkerCandidate(`⚠ You do not have a valid license of this product${" ".repeat(600)}`) &&
        isAgentMarkerCandidate(`⚠ You do not have a valid license of this product (#3501)${" ".repeat(600)}`),
    );
  }
}

// ============================================================================
// L1: #3501 across all ACP error paths
// ============================================================================
// L1.1: thread/start + sibling rotation
{
  const env = await createAcpEnv("l1-start", ["a1", "a2"], {
    control: { startFailByLabel: { a1: "license" } },
  });
  try {
    const id = env.send("thread/start", {
      threadId: "t-l1-start",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L1 start reply");
    const r = env.replyOf(id);
    const a1 = env.readLedger().accounts.a1;
    const coolMs = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "L1/thread-start-rotates-and-cools-2h",
      r?.error === undefined &&
        coolMs > 60 * 60_000 &&
        coolMs <= 2 * 60 * 60_000 + 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("#3501") &&
        a1?.parkedReason === undefined,
      `err=${r?.error?.message} coolMin=${Math.round(coolMs / 60_000)} parked=${a1?.parkedReason}`,
    );
  } finally {
    await env.close();
  }
}

// L1.2: thread/resume
{
  const env = await createAcpEnv("l1-resume", ["a1", "a2"], {
    control: {
      loadFailByLabel: { a1: "license" },
      startFailByLabel: { a1: "license" },
    },
  });
  try {
    writeFileSync(
      join(env.dir, "conversations-state.json"),
      JSON.stringify({ conversations: { "fake-conv-l1": "a1" } }),
    );
    const id = env.send("thread/resume", {
      threadId: "t-l1-resume",
      cwd: workspace,
      providerThreadId: "fake-conv-l1",
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L1 resume reply");
    const r = env.replyOf(id);
    const a1 = env.readLedger().accounts.a1;
    check(
      "L1/thread-resume-rotates-and-cools-2h",
      r?.error === undefined &&
        (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("#3501") &&
        a1?.parkedReason === undefined &&
        env.notifications("session/replaced", "t-l1-resume").length >= 1,
      `err=${r?.error?.message} parked=${a1?.parkedReason}`,
    );
  } finally {
    await env.close();
  }
}

// L1.3: JSON-RPC prompt error & provider.error (with sibling + without sibling)
{
  const env = await createAcpEnv("l1-prompt", ["a1", "a2"]);
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l1-prompt",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L1 prompt start");
    env.setControl({ modeByLabel: { a1: "license-error" } });
    env.sendTurn("t-l1-prompt", "do work");
    await waitFor(
      () => env.deltasOf("t-l1-prompt").some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      "L1 prompt completed on sibling",
    );
    const a1 = env.readLedger().accounts.a1;
    check(
      "L1/prompt-error-rotates-and-cools-2h",
      (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("SUBSCRIPTION_REQUIRED") &&
        a1?.parkedReason === undefined &&
        env.notifications("session/replaced", "t-l1-prompt").length >= 1,
      `parked=${a1?.parkedReason} lastErr=${a1?.lastError}`,
    );
  } finally {
    await env.close();
  }
}

// L1.3b: JSON-RPC prompt error without sibling -> honest error
{
  const env = await createAcpEnv("l1-prompt-nosib", ["a1"]);
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l1-nosib",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L1 nosib start");
    env.setControl({ modeByLabel: { a1: "license-error" } });
    env.sendTurn("t-l1-nosib", "hello");
    await waitFor(
      () => env.deltasOf("t-l1-nosib").some((d) => d.kind === "turn.boundary" && d.status === "failed"),
      15_000,
      "L1 nosib failed honestly",
    );
    const a1 = env.readLedger().accounts.a1;
    const errDelta = env
      .deltasOf("t-l1-nosib")
      .find((d) => d.kind === "provider.error");
    check(
      "L1/prompt-error-no-sibling-fails-honestly",
      (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        a1?.parkedReason === undefined &&
        errDelta !== undefined &&
        errDelta.errorInfo?.category === "unauthorized",
      `parked=${a1?.parkedReason} errCat=${errDelta?.errorInfo?.category}`,
    );
  } finally {
    await env.close();
  }
}

// L1.4: early exit of agy with #3501 in stderr
{
  const env = await createAcpEnv("l1-early-exit", ["a1", "a2"]);
  try {
    writeFileSync(
      join(env.dir, "accounts", "a1", ".gemini", ".fake-acp-early-exit"),
      "Error: You do not have a valid license of this product (#3501)\n",
    );
    const id = env.send("thread/start", {
      threadId: "t-l1-early",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L1 early exit start");
    const r = env.replyOf(id);
    const a1 = env.readLedger().accounts.a1;
    check(
      "L1/early-exit-rotates-and-cools-2h",
      r?.error === undefined &&
        (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("valid license of this product") &&
        a1?.parkedReason === undefined,
      `err=${r?.error?.message} parked=${a1?.parkedReason}`,
    );
  } finally {
    await env.close();
  }
}

// L1.5: /compact error + compact seed start/settle + compact restore
{
  // /compact direct error
  const env = await createAcpEnv("l1-compact", ["a1", "a2"]);
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l1-compact",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L1 compact start");
    env.setControl({ compactMode: "license" });
    env.sendCompact("t-l1-compact");
    await waitFor(
      () => env.deltasOf("t-l1-compact").some((d) => d.kind === "turn.boundary" && d.status === "failed"),
      15_000,
      "L1 /compact failed boundary",
    );
    await waitFor(
      () => (env.readLedger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000,
      10_000,
      "L1 /compact cooled a1",
    );
    // Subsequent normal turn rotates off cooled a1 to a2 and completes
    env.sendTurn("t-l1-compact", "after compact license refusal");
    await waitFor(
      () => env.deltasOf("t-l1-compact").some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      "L1 post-/compact turn rotated to a2",
    );
    const a1 = env.readLedger().accounts.a1;
    check(
      "L1/compact-error-cools-2h-and-rotates",
      (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("#3501") &&
        a1?.parkedReason === undefined &&
        env.notifications("session/replaced", "t-l1-compact").length >= 1,
      `parked=${a1?.parkedReason}`,
    );
  } finally {
    await env.close();
  }

  // compact seed start & settle
  const env2 = await createAcpEnv("l1-compact-seed", ["a1", "a2"]);
  try {
    const sId = env2.send("thread/start", {
      threadId: "t-l1-seed",
      cwd: workspace,
      options: env2.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env2.replyOf(sId) !== undefined, 15_000, "L1 seed start");
    // /compact fails 500 -> summary succeeds -> seed start fails with license on a1 -> moves seed to a2!
    env2.setControl({ compactMode: "fail", startFailByLabel: { a1: "license" } });
    env2.sendCompact("t-l1-seed");
    await waitFor(
      () => (env2.readLedger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000,
      15_000,
      "L1 seed start cooled a1",
    );
    // Send follow-up turn to prove queue is not stuck after seed moved to a2
    env2.sendTurn("t-l1-seed", "after seed");
    await waitFor(
      () => env2.deltasOf("t-l1-seed").some((d) => d.kind === "item.textDelta" && String(d.text).includes("after seed")),
      15_000,
      "L1 follow-up after seed start",
    );
    const a1 = env2.readLedger().accounts.a1;
    check(
      "L1/compact-seed-start-cools-2h-and-moves",
      a1?.parkedReason === undefined && (a1?.lastError ?? "").includes("#3501"),
      `parked=${a1?.parkedReason} lastErr=${a1?.lastError}`,
    );
  } finally {
    await env2.close();
  }

  // compact seed settle (seed prompt errors with #3501)
  const env3 = await createAcpEnv("l1-compact-seed-settle", ["a1", "a2"]);
  try {
    const sId = env3.send("thread/start", {
      threadId: "t-l1-seed-settle",
      cwd: workspace,
      options: env3.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env3.replyOf(sId) !== undefined, 15_000, "L1 seed settle start");
    env3.setControl({ compactMode: "fail", seedFailByLabel: { a1: "license-error" } });
    env3.sendCompact("t-l1-seed-settle");
    await waitFor(
      () => (env3.readLedger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000,
      15_000,
      "L1 seed settle cooled a1",
    );
    env3.sendTurn("t-l1-seed-settle", "after seed settle");
    await waitFor(
      () => env3.deltasOf("t-l1-seed-settle").some((d) => d.kind === "item.textDelta" && String(d.text).includes("after seed settle")),
      15_000,
      "L1 follow-up after seed settle",
    );
    const a1 = env3.readLedger().accounts.a1;
    check(
      "L1/compact-seed-settle-cools-2h-and-moves",
      a1?.parkedReason === undefined && (a1?.lastError ?? "").includes("#3501"),
      `parked=${a1?.parkedReason}`,
    );
  } finally {
    await env3.close();
  }

  // compact restore (seed start fails generic -> restore loadFailByLabel license -> moves to a2)
  const env4 = await createAcpEnv("l1-compact-restore", ["a1", "a2"]);
  try {
    const sId = env4.send("thread/start", {
      threadId: "t-l1-restore",
      cwd: workspace,
      options: env4.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env4.replyOf(sId) !== undefined, 15_000, "L1 restore start");
    env4.setControl({
      compactMode: "fail",
      startFailByLabel: { a1: ["generic", "license"] },
      loadFailByLabel: { a1: "generic" },
    });
    env4.sendCompact("t-l1-restore");
    await waitFor(
      () => (env4.readLedger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000,
      15_000,
      "L1 restore cooled a1",
    );
    env4.sendTurn("t-l1-restore", "after restore");
    await waitFor(
      () => env4.deltasOf("t-l1-restore").some((d) => d.kind === "item.textDelta" && String(d.text).includes("after restore")),
      15_000,
      "L1 follow-up after restore",
    );
    const a1 = env4.readLedger().accounts.a1;
    check(
      "L1/compact-restore-cools-2h-and-moves",
      a1?.parkedReason === undefined && (a1?.lastError ?? "").includes("#3501"),
      `parked=${a1?.parkedReason}`,
    );
  } finally {
    await env4.close();
  }
}

// L1.6: queryAcpSessionModels
{
  const env = await createAcpEnv("l1-acp-models", ["a1", "a2"], {
    seedFreshCatalog: false,
    control: {
      modelsFailByLabel: { a1: "unrecognized", a2: "unrecognized" },
      startFailByLabel: { a1: "license" },
    },
  });
  try {
    const id = env.send("model/list", {});
    await waitFor(() => env.replyOf(id) !== undefined, 20_000, "L1 model/list");
    const a1 = env.readLedger().accounts.a1;
    check(
      "L1/queryAcpSessionModels-cools-2h",
      (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        (a1?.lastError ?? "").includes("#3501") &&
        a1?.parkedReason === undefined,
      `parked=${a1?.parkedReason} lastErr=${a1?.lastError}`,
    );
  } finally {
    await env.close();
  }
}

// L1.7 + L2 (stream-json): #3501 with "try again later" & "login", and tool-step #3501
{
  const sjDir = join(root, "l1-stream-json");
  mkdirSync(sjDir, { recursive: true });
  for (const label of ["a1", "a2"]) {
    const cli = join(sjDir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  }
  writeFileSync(
    join(sjDir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_001_000, lastError: null },
      },
    }),
  );
  const sjTranscript = join(sjDir, "transcript.ndjson");
  writeFileSync(sjTranscript, "");

  process.env.AGY_TRANSPORT = "stream-json";
  process.env.AGY_PATH = errShim;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_ACCOUNTS = "1";
  process.env.AGY_FAKE_TRANSCRIPT = sjTranscript;
  process.env.AGY_FAKE_MODE_BY_LABEL = JSON.stringify({ a1: "license-result", a2: "ok" });
  process.env.FAKE_LICENSE_MSG = "Please login and try again later (#3501)";
  process.env.AGY_AUTO_RETRY_MAX = "2";
  process.env.AGY_AUTO_RETRY_MAX_WAIT_MS = "10000";

  const sjMsgs = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  let buf = "";
  process.stdout.write = (chunk, encoding, cb) => {
    const callback = typeof encoding === "function" ? encoding : cb;
    buf += typeof chunk === "string" ? chunk : chunk.toString();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        try {
          sjMsgs.push(JSON.parse(line));
        } catch {}
      }
    }
    callback?.();
    return true;
  };
  try {
    const sjMod = await import(new URL("./dist/host.js?l1-stream-json", import.meta.url).href);
    const sjBridge = sjMod.experimental_providerBridge;
    sjBridge.start({ pluginId: "provider-agy", dataDir: sjDir, tempDir: sjDir });
    const sjOpts = {
      model: "fake-model",
      permissionMode: "full",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    };
    sjBridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: 2, grammarVersions: [3, 3], client: { name: "plug613", version: "1" } },
      }),
    );
    sjBridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "thread/start",
        params: { threadId: "t-sj-l1", cwd: workspace, options: sjOpts, instructionMode: "append" },
      }),
    );
    await waitFor(() => sjMsgs.some((m) => m.id === 1), 10_000, "sj start");
    sjBridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "turn/start",
        params: {
          threadId: "t-sj-l1",
          providerThreadId: "fake-conv-errors",
          input: [{ type: "text", text: "go", mentions: [] }],
          clientRequestId: "creq_sjaaaaaaaa",
          options: sjOpts,
        },
      }),
    );
    await waitFor(
      () =>
        sjMsgs.some(
          (m) =>
            m.method === "thread/delta" &&
            m.params?.threadId === "t-sj-l1" &&
            (m.params?.deltas ?? []).some((d) => d.kind === "turn.boundary" && d.status === "completed"),
        ),
      15_000,
      "sj rotated turn completed",
    );
    const a1 = loadLedger(sjDir).accounts.a1;
    const coolMs = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "L1+L2/stream-json-license-beats-quota-and-cools-2h",
      coolMs > 60 * 60_000 &&
        coolMs <= 2 * 60 * 60_000 + 60_000 &&
        typeof a1?.ineligibleAtMs === "number" &&
        a1?.parkedReason === undefined &&
        (a1?.lastError ?? "").includes("#3501"),
      `coolMin=${Math.round(coolMs / 60_000)} parked=${a1?.parkedReason} lastErr=${a1?.lastError}`,
    );

    // L2: tool error with #3501 in stream-json must NOT touch a2
    process.env.AGY_FAKE_MODE_BY_LABEL = JSON.stringify({ a2: "tool-license" });
    sjBridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "thread/start",
        params: { threadId: "t-sj-tool", cwd: workspace, options: sjOpts, instructionMode: "append" },
      }),
    );
    await waitFor(() => sjMsgs.some((m) => m.id === 3), 10_000, "sj tool start");
    sjBridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "turn/start",
        params: {
          threadId: "t-sj-tool",
          providerThreadId: "fake-conv-errors",
          input: [{ type: "text", text: "run tool", mentions: [] }],
          clientRequestId: "creq_sjbbbbbbbb",
          options: sjOpts,
        },
      }),
    );
    await waitFor(
      () =>
        sjMsgs.some(
          (m) =>
            m.method === "thread/delta" &&
            m.params?.threadId === "t-sj-tool" &&
            (m.params?.deltas ?? []).some((d) => d.kind === "turn.boundary" && d.status === "failed"),
        ),
      10_000,
      "sj tool failed",
    );
    await sleep(300);
    const a2 = loadLedger(sjDir).accounts.a2;
    const toolErrDelta = sjMsgs
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === "t-sj-tool")
      .flatMap((m) => m.params?.deltas ?? [])
      .find((d) => d.kind === "provider.error");
    check(
      "L2/stream-json-tool-error-does-not-touch-account",
      (a2?.cooldownUntilMs ?? 0) === 0 &&
        a2?.ineligibleAtMs === undefined &&
        a2?.parkedReason === undefined &&
        toolErrDelta?.errorInfo === undefined,
      `cd=${a2?.cooldownUntilMs} inel=${a2?.ineligibleAtMs} parked=${a2?.parkedReason} errInfo=${JSON.stringify(toolErrDelta?.errorInfo)}`,
    );
    await sjBridge.onClose?.();
  } finally {
    process.stdout.write = origWrite;
    delete process.env.FAKE_LICENSE_MSG;
    delete process.env.AGY_FAKE_MODE_BY_LABEL;
  }
}

// ============================================================================
// L2: Priority order in live ACP
// ============================================================================
{
  // (a) #3501 + try again later + login + auth_required + Unknown model ID -> license (2h, not quota, not auth-dead, not unsupported)
  const env = await createAcpEnv("l2-priority-license", ["a1", "a2"], {
    control: {
      startFailByLabel: {
        a1: { error: "Authentication required; Unknown model ID; please login and try again later (#3501)" },
      },
    },
  });
  try {
    const id = env.send("thread/start", {
      threadId: "t-l2-prio",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L2 prio start");
    const a1 = env.readLedger().accounts.a1;
    const a1Models = env.readModels().a1;
    const coolMs = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "L2/acp-license-beats-quota-auth-model",
      env.replyOf(id)?.error === undefined &&
        coolMs > 60 * 60_000 &&
        coolMs <= 2 * 60 * 60_000 + 60_000 &&
        a1?.parkedReason === undefined &&
        a1?.quotaCooldowns === undefined &&
        Object.keys(a1Models?.unsupported ?? {}).length === 0,
      `coolMin=${Math.round(coolMs / 60_000)} parked=${a1?.parkedReason} unsup=${JSON.stringify(a1Models?.unsupported)}`,
    );
  } finally {
    await env.close();
  }

  // (b) #3501 + accounts.google.com -> validation-required (far-future cooldownUntilMs via parkAccountPermanently per rev 38)
  const env2 = await createAcpEnv("l2-priority-url", ["a1", "a2"], {
    control: {
      startFailByLabel: {
        a1: { error: "You do not have a valid license of this product (#3501). https://accounts.google.com/v3/signin/continue?fake=1" },
      },
    },
  });
  try {
    const id = env2.send("thread/start", {
      threadId: "t-l2-url",
      cwd: workspace,
      options: env2.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env2.replyOf(id) !== undefined, 15_000, "L2 url start");
    const a1 = env2.readLedger().accounts.a1;
    check(
      "L2/acp-license-with-google-url-parks-validation-required",
      a1?.parkedReason === "validation-required" &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs}`,
    );
  } finally {
    await env2.close();
  }

  // (c) #3501 + VALIDATION_REQUIRED -> validation-required (permanent far future)
  const env3 = await createAcpEnv("l2-priority-val", ["a1", "a2"], {
    control: {
      startFailByLabel: {
        a1: { error: "VALIDATION_REQUIRED: You do not have a valid license of this product (#3501)" },
      },
    },
  });
  try {
    const id = env3.send("thread/start", {
      threadId: "t-l2-val",
      cwd: workspace,
      options: env3.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env3.replyOf(id) !== undefined, 15_000, "L2 val start");
    const a1 = env3.readLedger().accounts.a1;
    check(
      "L2/acp-license-with-validation-required-parks-permanently",
      a1?.parkedReason === "validation-required" &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs}`,
    );
  } finally {
    await env3.close();
  }
}

// ============================================================================
// L3: #3501 in agent text (single, chunked, 2nd segment, compact summary/seed, no sibling)
// ============================================================================
for (const variant of [
  { name: "single", mode: "license-text" },
  { name: "chunked", mode: "license-text-chunked" },
  { name: "chunked-space", mode: "license-text-chunked-space" },
  { name: "second-segment", mode: "license-second-segment" },
]) {
  const env = await createAcpEnv(`l3-${variant.name}`, ["a1", "a2"]);
  try {
    const sId = env.send("thread/start", {
      threadId: `t-l3-${variant.name}`,
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, `L3 ${variant.name} start`);
    env.setControl({ modeByLabel: { a1: variant.mode } });
    env.sendTurn(`t-l3-${variant.name}`, "do task");
    await waitFor(
      () =>
        env
          .deltasOf(`t-l3-${variant.name}`)
          .some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      `L3 ${variant.name} completed on a2`,
    );
    const leaked = env
      .deltasOf(`t-l3-${variant.name}`)
      .filter((d) => d.kind === "item.textDelta" && typeof d.text === "string")
      .map((d) => d.text)
      .join("");
    const a1 = env.readLedger().accounts.a1;
    check(
      `L3/agent-text-${variant.name}-swallowed-and-rotated`,
      !leaked.includes("⚠") &&
        !leaked.includes("#3501") &&
        !leaked.includes("valid license") &&
        (variant.name !== "second-segment" || leaked.includes("working before license refusal")) &&
        (a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000 &&
        a1?.parkedReason === undefined &&
        env.notifications("session/replaced", `t-l3-${variant.name}`).length >= 1 &&
        env.readLog().includes("agent text carried a license refusal on a1; cooling and rotating"),
      `leaked=${JSON.stringify(leaked.slice(0, 120))} parked=${a1?.parkedReason}`,
    );
  } finally {
    await env.close();
  }
}

// L3: compact summary & seed stages + follow-up turn drains
for (const stage of ["summary", "seed"]) {
  const env = await createAcpEnv(`l3-compact-${stage}`, ["a1", "a2"]);
  try {
    const sId = env.send("thread/start", {
      threadId: `t-l3-c-${stage}`,
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, `L3 compact ${stage} start`);
    env.setControl(
      stage === "summary"
        ? { compactMode: "fail", summaryMode: "license-text" }
        : { compactMode: "fail", seedFailByLabel: { a1: "license-text" } },
    );
    env.sendCompact(`t-l3-c-${stage}`);
    await waitFor(
      () => (env.readLedger().accounts.a1?.cooldownUntilMs ?? 0) > Date.now() + 60 * 60_000,
      15_000,
      `L3 compact ${stage} cooled a1`,
    );
    env.sendTurn(`t-l3-c-${stage}`, "queued after compact");
    await waitFor(
      () =>
        env
          .deltasOf(`t-l3-c-${stage}`)
          .some((d) => d.kind === "item.textDelta" && String(d.text).includes("queued after compact")),
      15_000,
      `L3 compact ${stage} follow-up`,
    );
    const leaked = env
      .deltasOf(`t-l3-c-${stage}`)
      .filter((d) => d.kind === "item.textDelta" && typeof d.text === "string")
      .map((d) => d.text)
      .join("");
    check(
      `L3/compact-${stage}-license-text-swallowed-and-unblocked`,
      !leaked.includes("⚠") && !leaked.includes("#3501"),
      `leaked=${JSON.stringify(leaked.slice(0, 120))}`,
    );
  } finally {
    await env.close();
  }
}

// L3: agent text without free sibling -> honest error, no leak
{
  const env = await createAcpEnv("l3-nosib", ["a1"]);
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l3-nosib",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L3 nosib start");
    env.setControl({ modeByLabel: { a1: "license-text" } });
    env.sendTurn("t-l3-nosib", "hello");
    await waitFor(
      () => env.deltasOf("t-l3-nosib").some((d) => d.kind === "turn.boundary" && d.status === "failed"),
      15_000,
      "L3 nosib failed",
    );
    const leaked = env
      .deltasOf("t-l3-nosib")
      .filter((d) => d.kind === "item.textDelta" && typeof d.text === "string")
      .map((d) => d.text)
      .join("");
    check(
      "L3/agent-text-no-sibling-honest-error-no-leak",
      !leaked.includes("⚠") &&
        !leaked.includes("#3501") &&
        env.deltasOf("t-l3-nosib").some((d) => d.kind === "provider.error"),
      `leaked=${JSON.stringify(leaked)}`,
    );
  } finally {
    await env.close();
  }
}

// ============================================================================
// L4: False positives — MUST deliver byte-for-byte with zero pool side effects
// ============================================================================
{
  const env = await createAcpEnv("l4-fp", ["a1", "a2"]);
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l4",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L4 start");
    const cases = [
      {
        name: "quote-prose",
        prompt: "[[license-quote-prose]]",
        expected: 'Users reported "You do not have a valid license of this product (#3501)" when #3501 happens.',
      },
      {
        name: "marker-multiline",
        prompt: "[[license-marker-multiline]]",
        expected: "⚠ You do not have a valid license of this product (#3501)\nHere is why this error happens.",
      },
      {
        name: "marker-no-code",
        prompt: "[[license-marker-no-code]]",
        expected: "⚠ You do not have a valid license of this product. Please check your plan.",
      },
      {
        name: "marker-over600",
        prompt: "[[license-marker-over600]]",
        expected: `⚠ You do not have a valid license of this product. ${"x".repeat(580)} (#3501)`,
      },
      {
        name: "marker-followed-by-tool",
        prompt: "[[license-marker-followed-by-tool]]",
        expected: "⚠ You do not have a valid license of this product (#3501) AFTER-TOOL-OK",
      },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const beforeBoundaryCount = env
        .deltasOf("t-l4")
        .filter((d) => d.kind === "turn.boundary").length;
      const beforeDeltaCount = env.deltasOf("t-l4").length;
      const beforeState = JSON.parse(
        readFileSync(join(env.dir, "accounts-state.json"), "utf8"),
      ).accounts.a1;
      env.sendTurn("t-l4", c.prompt);
      await waitFor(
        () =>
          env.deltasOf("t-l4").filter((d) => d.kind === "turn.boundary").length >
          beforeBoundaryCount,
        15_000,
        `L4 ${c.name} boundary`,
      );
      await sleep(150);
      const turnDeltas = env.deltasOf("t-l4").slice(beforeDeltaCount);
      const delivered = turnDeltas
        .filter((d) => d.kind === "item.textDelta" && typeof d.text === "string")
        .map((d) => d.text)
        .join("");
      const afterState = JSON.parse(
        readFileSync(join(env.dir, "accounts-state.json"), "utf8"),
      ).accounts.a1;
      const { lastUsedMs: _lu1, ...beforeRest } = beforeState;
      const { lastUsedMs: _lu2, ...afterRest } = afterState;
      check(
        `L4/false-positive-${c.name}`,
        delivered === c.expected &&
          env.notifications("session/replaced", "t-l4").length === 0 &&
          env.probeCount("a1") === 0 &&
          JSON.stringify(beforeRest) === JSON.stringify(afterRest),
        `match=${delivered === c.expected} probes=${env.probeCount("a1")} replaced=${env.notifications("session/replaced", "t-l4").length} state=${JSON.stringify(afterRest)}`,
      );
    }
  } finally {
    await env.close();
  }
}

// ============================================================================
// L5: Out-of-band `agy models` probe after #3501
// ============================================================================
// L5.1: bypasses 30m throttle, turn retry does NOT wait for slow probe, promotes to validation-required
{
  const env = await createAcpEnv("l5-val", ["a1", "a2"], {
    seedFreshCatalog: false,
  });
  try {
    // First trigger a normal probe on a1 (starts < 30 min ago!)
    const mId = env.send("model/list", {});
    await waitFor(() => env.replyOf(mId) !== undefined, 15_000, "L5 initial models");
    const probesBefore = env.probeCount("a1");
    // Now make a1's probe hold on a release file and return VALIDATION_REQUIRED
    const l5Release = join(env.dir, "l5-probe-release");
    env.setControl({
      modelsFailByLabel: {
        a1: {
          releaseFile: l5Release,
          exitCode: 1,
          stderr: "Fetching available models...\nPERMISSION_DENIED: VALIDATION_REQUIRED\n",
        },
      },
      modeByLabel: { a1: "license-text" },
    });
    const sId = env.send("thread/start", {
      threadId: "t-l5-val",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L5 val start");
    const t0 = Date.now();
    env.sendTurn("t-l5-val", "go");
    await waitFor(
      () => env.deltasOf("t-l5-val").some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      "L5 val turn completed on a2",
    );
    const turnMs = Date.now() - t0;
    const probeStillPendingAtTurnComplete =
      env.readLedger().accounts.a1?.parkedReason === undefined;
    // Release the out-of-band probe now that turn completed on a2 without waiting
    writeFileSync(l5Release, "go\n");
    // Wait for out-of-band probe to finish and promote a1 to validation-required
    await waitFor(
      () => env.readLedger().accounts.a1?.parkedReason === "validation-required",
      10_000,
      "L5 val probe promoted",
    );
    const a1 = env.readLedger().accounts.a1;
    check(
      "L5/out-of-band-bypasses-30m-async-and-promotes-validation",
      probesBefore >= 1 &&
        env.probeCount("a1") === probesBefore + 1 &&
        probeStillPendingAtTurnComplete &&
        a1?.parkedReason === "validation-required" &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `turnMs=${turnMs} probes=${probesBefore}->${env.probeCount("a1")} async=${probeStillPendingAtTurnComplete} cd=${a1?.cooldownUntilMs}`,
    );
  } finally {
    await env.close();
  }
}

// L5.2: promotes to tos-disabled
{
  const env = await createAcpEnv("l5-tos", ["a1", "a2"], {
    control: {
      startFailByLabel: { a1: "license" },
      modelsFailByLabel: {
        a1: {
          exitCode: 1,
          stderr: "Fetching available models...\nThis service has been disabled in this account for violation of Terms of Service.\n",
        },
      },
    },
  });
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l5-tos",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L5 tos start");
    await waitFor(
      () => env.readLedger().accounts.a1?.parkedReason === "tos-disabled",
      10_000,
      "L5 tos promoted",
    );
    const a1 = env.readLedger().accounts.a1;
    check(
      "L5/out-of-band-promotes-tos-disabled",
      a1?.parkedReason === "tos-disabled" &&
        a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS,
      `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs}`,
    );
  } finally {
    await env.close();
  }
}

// L5.3: exit 1 without recognized cause keeps 2h cooldown and #3501 lastError
{
  const env = await createAcpEnv("l5-exit1", ["a1", "a2"], {
    control: {
      startFailByLabel: { a1: "license" },
      modelsFailByLabel: { a1: { exitCode: 1, stderr: "Fetching available models...\nnetwork hiccup\n" } },
    },
  });
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l5-exit1",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L5 exit1 start");
    await waitFor(() => env.probeCount("a1") >= 1, 10_000, "L5 exit1 probe ran");
    await sleep(250);
    const a1 = env.readLedger().accounts.a1;
    const coolMs = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "L5/out-of-band-exit1-keeps-2h-and-3501-lastError",
      a1?.parkedReason === undefined &&
        coolMs > 60 * 60_000 &&
        coolMs <= 2 * 60 * 60_000 + 60_000 &&
        (a1?.lastError ?? "").includes("#3501"),
      `parked=${a1?.parkedReason} coolMin=${Math.round(coolMs / 60_000)} lastErr=${a1?.lastError}`,
    );
  } finally {
    await env.close();
  }
}

// L5.4: successful catalog keeps 2h cooldown and #3501 lastError
{
  const env = await createAcpEnv("l5-ok-catalog", ["a1", "a2"], {
    control: { startFailByLabel: { a1: "license" } },
  });
  try {
    const sId = env.send("thread/start", {
      threadId: "t-l5-okcat",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(sId) !== undefined, 15_000, "L5 okcat start");
    await waitFor(() => env.probeCount("a1") >= 1, 10_000, "L5 okcat probe ran");
    await sleep(250);
    const a1 = env.readLedger().accounts.a1;
    const coolMs = (a1?.cooldownUntilMs ?? 0) - Date.now();
    check(
      "L5/out-of-band-success-keeps-2h-and-3501-lastError",
      a1?.parkedReason === undefined &&
        coolMs > 60 * 60_000 &&
        coolMs <= 2 * 60 * 60_000 + 60_000 &&
        (a1?.lastError ?? "").includes("#3501"),
      `parked=${a1?.parkedReason} coolMin=${Math.round(coolMs / 60_000)} lastErr=${a1?.lastError}`,
    );
  } finally {
    await env.close();
  }
}

// L5.5: two consecutive #3501 refusals -> only ONE probe
{
  const env = await createAcpEnv("l5-dedup", ["a1", "a2"]);
  try {
    // Start two threads both pinned to a1 before any refusal
    const s1 = env.send("thread/start", {
      threadId: "t-l5-d1",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(s1) !== undefined, 15_000, "L5 d1 start");
    writeFileSync(
      join(env.dir, "conversations-state.json"),
      JSON.stringify({ conversations: { "fake-conv-d2": "a1" } }),
    );
    const s2 = env.send("thread/resume", {
      threadId: "t-l5-d2",
      cwd: workspace,
      providerThreadId: "fake-conv-d2",
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(s2) !== undefined, 15_000, "L5 d2 resume");
    env.setControl({ modeByLabel: { a1: "license-error" } });
    env.sendTurn("t-l5-d1", "first");
    await waitFor(
      () => env.deltasOf("t-l5-d1").some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      "L5 d1 done",
    );
    await waitFor(() => env.probeCount("a1") === 1, 10_000, "L5 first probe");
    // Uncool a1 manually so d2 hits a1 again within 5m
    const l = JSON.parse(readFileSync(join(env.dir, "accounts-state.json"), "utf8"));
    l.accounts.a1.cooldownUntilMs = 0;
    l.accounts.a1.lastUsedMs = Date.now() + 5000;
    writeFileSync(join(env.dir, "accounts-state.json"), JSON.stringify(l));
    env.sendTurn("t-l5-d2", "second");
    await waitFor(
      () => env.deltasOf("t-l5-d2").some((d) => d.kind === "turn.boundary" && d.status === "completed"),
      15_000,
      "L5 d2 done",
    );
    await sleep(300);
    check(
      "L5/two-refusals-run-one-probe",
      env.probeCount("a1") === 1,
      `probes=${env.probeCount("a1")}`,
    );
  } finally {
    await env.close();
  }
}

// L5.6: breaker open before refusal -> ZERO probes
{
  const now = Date.now();
  const env = await createAcpEnv("l5-breaker-open", ["a1", "a2", "a3", "a4"], {
    accounts: {
      a1: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 30_000, lastError: "location" },
      a2: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 20_000, lastError: "location" },
      a3: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 10_000, lastError: "location" },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
    },
    control: { startFailByLabel: { a4: "license" } },
  });
  try {
    const id = env.send("thread/start", {
      threadId: "t-l5-bopen",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L5 breaker open reply");
    await sleep(300);
    check(
      "L5/open-breaker-no-probe",
      env.replyOf(id)?.error !== undefined && env.probeCount("a4") === 0,
      `err=${env.replyOf(id)?.error?.message} probes=${env.probeCount("a4")}`,
    );
  } finally {
    await env.close();
  }
}

// L5.7: NO SELF-BLOCKING (2 already cooled in 10m window, 3rd gets #3501, probe returns VALIDATION_REQUIRED -> parked!)
{
  const now = Date.now();
  const env = await createAcpEnv("l5-no-self-block", ["a1", "a2", "a3", "a4"], {
    accounts: {
      a1: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 30_000, lastError: "location" },
      a2: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 20_000, lastError: "location" },
      a3: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_005_000, lastError: null },
    },
    control: {
      startFailByLabel: { a3: "license" },
      modelsFailByLabel: {
        a3: {
          exitCode: 1,
          stderr: "Fetching available models...\n403 PERMISSION_DENIED VALIDATION_REQUIRED\n",
        },
      },
    },
  });
  try {
    const id = env.send("thread/start", {
      threadId: "t-l5-self",
      cwd: workspace,
      options: env.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => env.replyOf(id) !== undefined, 15_000, "L5 no-self-block start");
    await waitFor(
      () => env.readLedger().accounts.a3?.parkedReason === "validation-required",
      10_000,
      "L5 a3 promoted without self-blocking",
    );
    const logText = env.readLog();
    check(
      "L5/no-self-blocking-on-third-account",
      env.readLedger().accounts.a3?.parkedReason === "validation-required" &&
        !logText.includes("breaker open"),
      `parked=${env.readLedger().accounts.a3?.parkedReason} hasBreaker=${logText.includes("breaker open")}`,
    );
  } finally {
    await env.close();
  }
}

// ============================================================================
// L6: Parking by ordinary `agy models` probe (each case on its own dataDir)
// ============================================================================
{
  const preamble = `Fetching available models...\n${"loading config line\n".repeat(30)}`;
  const cases = [
    {
      name: "validation-required",
      stderr: `${preamble}ERROR 403 PERMISSION_DENIED: VALIDATION_REQUIRED token=ya29.fakeSecretTokenValue0123456789ABCDEF\n`,
      expectedReason: "validation-required",
    },
    {
      name: "eligibility-block-with-url",
      stderr: `${preamble}error: Eligibility check failed: Your current account is not eligible for Antigravity.\nPlease check your account:\nhttps://accounts.google.com/v3/signin/continue?plt=ya29.fakeSecretTokenValue0123456789ABCDEF\n`,
      expectedReason: "validation-required",
    },
    {
      name: "tos-disabled",
      stderr: `${preamble}This service has been disabled in this account for violation of Terms of Service.\n`,
      expectedReason: "tos-disabled",
    },
  ];
  for (const c of cases) {
    const env = await createAcpEnv(`l6-${c.name}`, ["a1", "a2"], {
      seedFreshCatalog: false,
      control: {
        modelsFailByLabel: {
          a1: { exitCode: 1, stderr: c.stderr },
        },
      },
    });
    try {
      const mId = env.send("model/list", {});
      await waitFor(() => env.replyOf(mId) !== undefined, 15_000, `L6 ${c.name} model/list`);
      const a1 = env.readLedger().accounts.a1;
      const logText = env.readLog();
      const probesAfter = env.probeCount("a1");
      // Second thread/start must pick a2 and never re-probe a1
      const sId = env.send("thread/start", {
        threadId: `t-l6-${c.name}`,
        cwd: workspace,
        options: env.baseOptions,
        instructionMode: "append",
      });
      await waitFor(() => env.replyOf(sId) !== undefined, 15_000, `L6 ${c.name} start`);
      const pinnedToA2 = env
        .readTranscript()
        .some((r) => r.method === "session/new" && r.home === "a2");
      const neverPickedA1 = !env
        .readTranscript()
        .some((r) => r.method === "session/new" && r.home === "a1");
      check(
        `L6/ordinary-probe-parks-${c.name}`,
        a1?.parkedReason === c.expectedReason &&
          typeof a1?.ineligibleAtMs === "number" &&
          typeof a1?.lastError === "string" &&
          a1.lastError.length > 0 &&
          !a1.lastError.includes("ya29.fakeSecretTokenValue") &&
          a1?.cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS &&
          logText.includes(`models probe: account a1 parked (${c.expectedReason}) on agy models refusal`) &&
          env.probeCount("a1") === probesAfter &&
          pinnedToA2 &&
          neverPickedA1,
        `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs} lastErr=${a1?.lastError}`,
      );
    } finally {
      await env.close();
    }
  }
}

// ============================================================================
// L7: No parking on unrecognized probe errors, bare URL, location, #3501,
//     valid catalog with stderr, and open breaker (3 other accounts)
// ============================================================================
{
  const noParkCases = [
    { name: "network-error", fail: { exitCode: 1, stderr: "dial tcp: lookup example.invalid: no such host\n" } },
    { name: "signal-timeout", fail: { signal: "SIGKILL", stderr: "Fetching available models...\n" } },
    { name: "empty-stderr-exit1", fail: { exitCode: 1, stderr: "" } },
    { name: "bare-accounts-url", fail: { exitCode: 1, stderr: "Please sign in at https://accounts.google.com/o/oauth2/auth to continue\n" } },
    { name: "location-refusal", fail: { exitCode: 1, stderr: "Your current account is not eligible for Antigravity, because it is not currently available in your location.\n" } },
    { name: "license-3501-no-verify", fail: { exitCode: 1, stderr: "You do not have a valid license of this product (#3501)\n" } },
  ];
  for (const c of noParkCases) {
    const env = await createAcpEnv(`l7-${c.name}`, ["a1", "a2"], {
      seedFreshCatalog: false,
      control: { modelsFailByLabel: { a1: c.fail } },
    });
    try {
      const mId = env.send("model/list", {});
      await waitFor(() => env.replyOf(mId) !== undefined, 15_000, `L7 ${c.name}`);
      const a1 = env.readLedger().accounts.a1;
      check(
        `L7/no-park-${c.name}`,
        a1?.parkedReason === undefined && (a1?.cooldownUntilMs ?? 0) === 0,
        `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs}`,
      );
    } finally {
      await env.close();
    }
  }

  // Successful catalog stdout + VALIDATION_REQUIRED in stderr -> no parking!
  {
    const env = await createAcpEnv("l7-ok-with-val-stderr", ["a1", "a2"], {
      seedFreshCatalog: false,
      control: {
        modelsStderrByLabel: {
          a1: "warning: VALIDATION_REQUIRED Verify your account to continue\n",
        },
      },
    });
    try {
      const mId = env.send("model/list", {});
      await waitFor(() => env.replyOf(mId) !== undefined, 15_000, "L7 ok-with-val-stderr");
      const a1 = env.readLedger().accounts.a1;
      check(
        "L7/no-park-valid-catalog-with-validation-stderr",
        a1?.parkedReason === undefined && (a1?.cooldownUntilMs ?? 0) === 0,
        `parked=${a1?.parkedReason} cd=${a1?.cooldownUntilMs}`,
      );
    } finally {
      await env.close();
    }
  }

  // Open breaker (3 OTHER accounts cooled in 10m window) blocks both validation-required & tos-disabled, probeFailure unchanged
  for (const causeCase of [
    { name: "validation-required", stderr: "Fetching available models...\nVALIDATION_REQUIRED\n" },
    { name: "tos-disabled", stderr: "Fetching available models...\nThis service has been disabled in this account for violation of Terms of Service.\n" },
  ]) {
    const now = Date.now();
    const env = await createAcpEnv(`l7-breaker-${causeCase.name}`, ["a1", "a2", "a3", "a4"], {
      seedFreshCatalog: false,
      accounts: {
        a1: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 30_000, lastError: "location" },
        a2: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 20_000, lastError: "location" },
        a3: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 10_000, lastError: "location" },
        a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
      },
      control: { modelsFailByLabel: { a4: { exitCode: 1, stderr: causeCase.stderr } } },
    });
    try {
      const mId = env.send("model/list", {});
      await waitFor(() => env.replyOf(mId) !== undefined, 15_000, `L7 breaker ${causeCase.name}`);
      const a4 = env.readLedger().accounts.a4;
      const logText = env.readLog();
      check(
        `L7/open-breaker-blocks-probe-${causeCase.name}`,
        a4?.parkedReason === undefined &&
          (a4?.cooldownUntilMs ?? 0) === 0 &&
          logText.includes(`breaker open; not parking a4 (${causeCase.name})`) &&
          env.readModels().a4?.probeFailure === undefined,
        `parked=${a4?.parkedReason} pf=${JSON.stringify(env.readModels().a4?.probeFailure)}`,
      );
    } finally {
      await env.close();
    }
  }
}

// ============================================================================
// L8: Probe log (>16 384 stderr, token across 400-char tail, token with .-+~
//     sliced at 16 384 left boundary with <24 chars inside, multiline)
// ============================================================================
{
  const leftRunHead = "a".repeat(24);
  const leftRunTail = "a.b-c+d~z9q7x5"; // 14 chars (<24) with . - + ~
  const leftSlicedRun = `${leftRunHead}${leftRunTail}`;
  const tailCrossRun = `fakeprefix.${"b".repeat(16)}_${"c".repeat(12)}_${"d".repeat(10)}`;
  // Construct stderr > 16384 so that leftSlicedRun is cut right between leftRunHead and leftRunTail:
  // Total chars AFTER leftRunHead must be exactly 16384!
  const afterLeftRun = ` middle-marker\n${"line-fill ".repeat(1585)}\npre ${tailCrossRun} post\nline-two\nEND_REASON_MARKER_XYZ\n`;
  // Pad so leftRunTail.length + pad.length + afterLeftRun.length === 16384
  const needed = 16384 - leftRunTail.length - afterLeftRun.length;
  const pad = needed > 0 ? "p".repeat(needed - 1) + " " : "";
  const bigStderr = `Fetching available models...\n${"head ".repeat(200)}${leftRunHead}${leftRunTail} ${pad}${afterLeftRun}`;
  // Adjust exact alignment so cut lands strictly inside leftSlicedRun leaving <= 14 chars inside
  const totalLen = bigStderr.length;
  const cutPos = totalLen - 16384;
  const tokStart = bigStderr.indexOf(leftSlicedRun);
  const exactBigStderr =
    cutPos > tokStart && cutPos < tokStart + leftSlicedRun.length
      ? bigStderr
      : (() => {
          const tailBody = ` after-sliced\n${"w ".repeat(7950)}\nbefore-tail ${tailCrossRun} ${"z".repeat(340)}\nline-b\nEND_REASON_MARKER_XYZ\n`;
          const tailLen = tailBody.length;
          const keepFromTok = 16384 - tailLen; // aim for 14 chars of run inside buffer
          const extraFill = keepFromTok > 14 ? " ".repeat(keepFromTok - 14) : "";
          const trimTailBody =
            keepFromTok < 14
              ? tailBody.slice(14 - keepFromTok)
              : `${extraFill}${tailBody}`;
          return `Fetching available models...\n${"lead ".repeat(100)} ${leftRunHead}${leftRunTail}${trimTailBody}`;
        })();

  const env = await createAcpEnv("l8-log", ["a1", "a2"], {
    seedFreshCatalog: false,
    control: {
      modelsFailByLabel: {
        a1: { exitCode: 7, stderr: exactBigStderr },
      },
    },
  });
  try {
    const mId = env.send("model/list", {});
    await waitFor(() => env.replyOf(mId) !== undefined, 15_000, "L8 model/list");
    const logLines = env
      .readLog()
      .split("\n")
      .filter((l) => l.includes("models probe for a1 failed:"));
    const line = logLines[0] ?? "";
    check(
      "L8/probe-log-tail-redaction-and-left-boundary",
      logLines.length === 1 &&
        line.includes("exit 7 cause=unrecognized") &&
        line.includes("END_REASON_MARKER_XYZ") &&
        !line.includes("Fetching available models...") &&
        !line.includes("fakeprefix.") &&
        !line.includes("dddddddddd") &&
        !line.includes(leftRunTail) &&
        !line.includes("z9q7x5") &&
        line.includes(" | "),
      `line=${line.slice(0, 260)}`,
    );
  } finally {
    await env.close();
  }

  // Also explicitly verify the 16 384 left-boundary sliced run lands inside the 400-char tail:
  // A single 16 370+ char run sliced at left boundary -> dropped up to space -> remaining buffer is ONLY 23 chars -> shows directly in the 400-char tail!
  const giantHead = "G".repeat(40);
  const giantTail = "x.y-z+w~mark9988"; // 16 chars (<24)
  const giantRun = `${giantHead}${"a".repeat(16350)}${giantTail}`;
  const leftBoundaryStderr = `Fetching available models...\n${giantRun} SHORT_TAIL_AFTER_GIANT\n`;
  const env2 = await createAcpEnv("l8-left-boundary-direct", ["a1", "a2"], {
    seedFreshCatalog: false,
    control: {
      modelsFailByLabel: {
        a1: { exitCode: 9, stderr: leftBoundaryStderr },
      },
    },
  });
  try {
    const mId = env2.send("model/list", {});
    await waitFor(() => env2.replyOf(mId) !== undefined, 15_000, "L8 left direct");
    const line =
      env2
        .readLog()
        .split("\n")
        .find((l) => l.includes("models probe for a1 failed:")) ?? "";
    check(
      "L8/left-boundary-sliced-dot-dash-plus-tilde-token-dropped-completely",
      line.includes("exit 9 cause=unrecognized") &&
        line.includes("SHORT_TAIL_AFTER_GIANT") &&
        !line.includes("mark9988") &&
        !line.includes("x.y-z+w~"),
      `line=${line}`,
    );
  } finally {
    await env2.close();
  }
}

// ============================================================================
// L9: Consecutive unrecognized probe failures (`probeFailure`)
// ============================================================================
{
  const l9Dir = join(root, "l9-streak");
  mkdirSync(l9Dir, { recursive: true });
  for (const label of ["a1", "a2"]) {
    const cli = join(l9Dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
  }
  writeFileSync(
    join(l9Dir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
        a2: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_001_000, lastError: null },
      },
    }),
  );
  const l9Ctl = join(l9Dir, "control.json");
  const l9Transcript = join(l9Dir, "transcript.ndjson");
  writeFileSync(l9Transcript, "");

  async function runOneL9Probe(tag, ctlObj) {
    const cachePath = join(l9Dir, "acp-models-cache.json");
    if (existsSync(cachePath)) {
      unlinkSync(cachePath);
    }
    const modelsPath = join(l9Dir, "accounts-models.json");
    if (existsSync(modelsPath)) {
      const m = JSON.parse(readFileSync(modelsPath, "utf8"));
      delete m.lastGlobalProbeAtMs;
      if (m.accounts && typeof m.accounts === "object") {
        for (const rec of Object.values(m.accounts)) {
          if (rec && typeof rec === "object") {
            delete rec.probeState;
          }
        }
      }
      writeFileSync(modelsPath, JSON.stringify(m));
    }
    writeFileSync(l9Ctl, JSON.stringify(ctlObj));
    process.env.AGY_TRANSPORT = "acp";
    process.env.AGY_PATH = acpShim;
    process.env.AGY_CLIPROXY = "0";
    process.env.AGY_ACCOUNTS = "1";
    process.env.AGY_QUOTA_PROBE = "0";
    process.env.AGY_FAKE_CONTROL = l9Ctl;
    process.env.AGY_FAKE_TRANSCRIPT = l9Transcript;
    const msgs = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let buf = "";
    process.stdout.write = (chunk, enc, cb) => {
      const callback = typeof enc === "function" ? enc : cb;
      buf += typeof chunk === "string" ? chunk : chunk.toString();
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) {
          try {
            msgs.push(JSON.parse(line));
          } catch {}
        }
      }
      callback?.();
      return true;
    };
    try {
      const mod = await import(new URL(`./dist/host.js?l9-${tag}`, import.meta.url).href);
      const bridge = mod.experimental_providerBridge;
      bridge.start({ pluginId: "provider-agy", dataDir: l9Dir, tempDir: l9Dir });
      bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "model/list", params: {} }));
      await waitFor(() => msgs.some((m) => m.id === 1), 15_000, `l9-${tag} model/list`);
      await waitFor(
        () => {
          const ps = loadAccountModels(l9Dir).a1?.probeState;
          return ps !== undefined && ps.lastOutcome !== "in-flight";
        },
        15_000,
        `l9-${tag} a1 probe outcome`,
      );
    } finally {
      process.stdout.write = origWrite;
    }
  }

  const keepsFailingCount = () =>
    (existsSync(join(l9Dir, "acp-wrapper.log"))
      ? readFileSync(join(l9Dir, "acp-wrapper.log"), "utf8")
      : ""
    )
      .split("\n")
      .filter((l) => l.includes("models probe for a1 keeps failing")).length;

  const failCtl = { modelsFailByLabel: { a1: { exitCode: 1, stderr: "transient boom\n" } } };

  // 1) Three failures faster than 30 min -> no keeps failing
  await runOneL9Probe("f1", failCtl);
  await runOneL9Probe("f2", failCtl);
  await runOneL9Probe("f3", failCtl);
  check(
    "L9/three-failures-under-30m-no-alert",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 3 &&
      keepsFailingCount() === 0 &&
      loadLedger(l9Dir).accounts.a1?.parkedReason === undefined,
    `count=${loadAccountModels(l9Dir).a1?.probeFailure?.count} alerts=${keepsFailingCount()}`,
  );

  // 2) Two failures > 30 min apart -> no keeps failing
  {
    const mPath = join(l9Dir, "accounts-models.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    m.accounts.a1.probeFailure = { count: 1, sinceMs: Date.now() - 35 * 60_000 };
    writeFileSync(mPath, JSON.stringify(m));
  }
  await runOneL9Probe("f2-aged", failCtl);
  check(
    "L9/two-failures-over-30m-no-alert",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 2 && keepsFailingCount() === 0,
    `count=${loadAccountModels(l9Dir).a1?.probeFailure?.count} alerts=${keepsFailingCount()}`,
  );

  // 3) Third failure with streak >= 30 min -> ONE keeps failing alert!
  const expectedSinceIso = new Date(loadAccountModels(l9Dir).a1.probeFailure.sinceMs).toISOString();
  await runOneL9Probe("f3-aged", failCtl);
  const logAfter3 = readFileSync(join(l9Dir, "acp-wrapper.log"), "utf8");
  check(
    "L9/third-failure-over-30m-emits-one-alert",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 3 &&
      keepsFailingCount() === 1 &&
      logAfter3.includes(`3 in a row since ${expectedSinceIso}`) &&
      loadLedger(l9Dir).accounts.a1?.parkedReason === undefined,
    `alerts=${keepsFailingCount()}`,
  );

  // 4) Fourth failure immediately -> still only 1 alert
  await runOneL9Probe("f4-immediate", failCtl);
  check(
    "L9/fourth-failure-within-24h-suppressed",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 4 && keepsFailingCount() === 1,
    `count=${loadAccountModels(l9Dir).a1?.probeFailure?.count} alerts=${keepsFailingCount()}`,
  );

  // 5) markAccountModelUnsupported mid-streak preserves probeFailure
  markAccountModelUnsupported(l9Dir, "a1", "other-model");
  check(
    "L9/markAccountModelUnsupported-preserves-probeFailure",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 4,
    `pf=${JSON.stringify(loadAccountModels(l9Dir).a1?.probeFailure)}`,
  );

  // 6) Fifth failure with loggedAtMs > 24h ago -> second alert
  {
    const mPath = join(l9Dir, "accounts-models.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    m.accounts.a1.probeFailure.loggedAtMs = Date.now() - 25 * 60 * 60_000;
    writeFileSync(mPath, JSON.stringify(m));
  }
  await runOneL9Probe("f5-after-24h", failCtl);
  check(
    "L9/fifth-failure-after-24h-emits-second-alert",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 5 && keepsFailingCount() === 2,
    `count=${loadAccountModels(l9Dir).a1?.probeFailure?.count} alerts=${keepsFailingCount()}`,
  );

  // 7) Successful probe removes probeFailure
  await runOneL9Probe("ok-reset", {});
  check(
    "L9/success-clears-probeFailure",
    loadAccountModels(l9Dir).a1?.probeFailure === undefined,
    `pf=${JSON.stringify(loadAccountModels(l9Dir).a1?.probeFailure)}`,
  );

  // 8) Corrupted probeFailure is read as absent and resets cleanly on next failure
  {
    const mPath = join(l9Dir, "accounts-models.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    m.accounts.a1.atMs = 0;
    m.accounts.a1.probeFailure = { count: "corrupt", sinceMs: -1 };
    writeFileSync(mPath, JSON.stringify(m));
  }
  check(
    "L9/corrupted-probeFailure-reads-absent",
    loadAccountModels(l9Dir).a1?.probeFailure === undefined,
  );
  await runOneL9Probe("after-corrupt", failCtl);
  check(
    "L9/failure-after-corrupt-starts-at-1",
    loadAccountModels(l9Dir).a1?.probeFailure?.count === 1,
    `pf=${JSON.stringify(loadAccountModels(l9Dir).a1?.probeFailure)}`,
  );

  // 9) Parking by probe removes probeFailure
  await runOneL9Probe("park-clears", {
    modelsFailByLabel: { a1: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" } },
  });
  check(
    "L9/probe-parking-clears-probeFailure",
    loadLedger(l9Dir).accounts.a1?.parkedReason === "validation-required" &&
      loadAccountModels(l9Dir).a1?.probeFailure === undefined,
    `parked=${loadLedger(l9Dir).accounts.a1?.parkedReason} pf=${JSON.stringify(loadAccountModels(l9Dir).a1?.probeFailure)}`,
  );
}

// ============================================================================
// L9a: Spawn error vs unavailable install (unlaunched probe)
// ============================================================================
{
  // (1) Executable file with nonexistent interpreter -> child.on('error') ENOENT
  const badBin = join(root, "bad-interp-agy");
  writeFileSync(badBin, "#!/nonexistent/plug613-missing-interp\necho hi\n");
  chmodSync(badBin, 0o755);

  const env1 = await createAcpEnv("l9a-spawn-err", ["a1", "a2"], {
    seedFreshCatalog: false,
    accounts: {
      a1: { install: "broken-interp" },
      a2: { install: "good" },
    },
  });
  writeFileSync(
    join(env1.dir, "agy-installs.json"),
    JSON.stringify({
      default: "good",
      installs: {
        good: { bin: acpShim },
        "broken-interp": { bin: badBin },
      },
    }),
  );
  try {
    const mId = env1.send("model/list", {});
    await waitFor(() => env1.replyOf(mId) !== undefined, 15_000, "L9a(1) model/list");
    await sleep(200);
    const pf = env1.readModels().a1?.probeFailure;
    const logText = env1.readLog();
    check(
      "L9a/1-spawn-error-increments-count-by-1-and-logs",
      pf?.count === 1 &&
        logText.includes("models probe for a1 failed: exit spawn-error cause=unrecognized") &&
        env1.readLedger().accounts.a1?.parkedReason === undefined,
      `pf=${JSON.stringify(pf)} logMatch=${logText.includes("exit spawn-error cause=unrecognized")}`,
    );
  } finally {
    await env1.close();
  }

  // (2) Account bound to missing/unavailable install -> spawn is NOT called, probeFailure does NOT appear/change.
  //     Also test an install whose binary disappears while queued behind MAX_MODEL_PROBES=2
  //     so `runModelProbe` itself hits the `unavailable` branch directly before `spawn`.
  const vanishingBin = join(root, "vanishing-agy-bin");
  writeFileSync(vanishingBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`);
  chmodSync(vanishingBin, 0o755);
  const l9a2Release = join(root, "l9a2-release");
  const env2 = await createAcpEnv("l9a-unavail", ["a1", "a2", "a3", "a4"], {
    seedFreshCatalog: false,
    accounts: {
      a1: { install: "missing-install" },
      a2: { install: "good" },
      a3: { install: "good" },
      a4: { install: "vanishing" },
    },
    control: {
      modelsFailByLabel: {
        a2: { releaseFile: l9a2Release, exitCode: 1, stderr: "hold a2\n" },
        a3: { releaseFile: l9a2Release, exitCode: 1, stderr: "hold a3\n" },
      },
    },
  });
  writeFileSync(
    join(env2.dir, "agy-installs.json"),
    JSON.stringify({
      default: "good",
      installs: {
        good: { bin: acpShim },
        "missing-install": { bin: join(root, "does-not-exist-agy-bin") },
        vanishing: { bin: vanishingBin },
      },
    }),
  );
  try {
    const mId = env2.send("model/list", {});
    // Wait until a2 has started (occupying MAX_MODEL_PROBES=1) while a3/a4 are queued
    await waitFor(() => env2.probeCount("a2") >= 1, 10_000, "L9a(2) a2 active");
    // Remove a4's binary before it is dequeued into runModelProbe -> hits unavailable inside runModelProbe!
    unlinkSync(vanishingBin);
    writeFileSync(l9a2Release, "go\n");
    await waitFor(() => env2.replyOf(mId) !== undefined, 15_000, "L9a(2) model/list");
    await sleep(200);
    check(
      "L9a/2-unavailable-install-leaves-probeFailure-absent",
      env2.readModels().a1?.probeFailure === undefined &&
        env2.readModels().a4?.probeFailure === undefined &&
        env2.readLedger().accounts.a1?.parkedReason === undefined &&
        env2.readLedger().accounts.a4?.parkedReason === undefined,
      `a1pf=${JSON.stringify(env2.readModels().a1?.probeFailure)} a4pf=${JSON.stringify(env2.readModels().a4?.probeFailure)}`,
    );
  } finally {
    await env2.close();
  }
}

// ============================================================================
// L10: Probe parking limit (PROBE_PARK_LIMIT = 2, PROBE_PARK_WINDOW_MS = 6h)
// ============================================================================
{
  check(
    "L10/constants",
    PROBE_PARK_LIMIT === 2 && PROBE_PARK_WINDOW_MS === 6 * 60 * 60 * 1000,
    `limit=${PROBE_PARK_LIMIT} window=${PROBE_PARK_WINDOW_MS}`,
  );

  // (a) Three accounts with VALIDATION_REQUIRED -> first two parked, 3rd NOT parked, pre-existing cooldown & probeFailure preserved
  const now = Date.now();
  const existingCooldown = now + 3_600_000;
  const envA = await createAcpEnv("l10a-val", ["a1", "a2", "a3", "a4"], {
    seedFreshCatalog: false,
    accounts: {
      a1: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_000_000, lastError: null },
      a2: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_001_000, lastError: null },
      a3: { cooldownUntilMs: existingCooldown, lastUsedMs: 1_700_000_002_000, lastError: "kept-error" },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_003_000, lastError: null },
    },
    control: {
      modelsFailByLabel: {
        a1: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
        a2: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
        a3: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
      },
    },
  });
  try {
    const mId = envA.send("model/list", {});
    await waitFor(() => envA.replyOf(mId) !== undefined, 15_000, "L10a model/list");
    const accs = envA.readLedger().accounts;
    const parkedLabels = ["a1", "a2", "a3"].filter((l) => accs[l]?.parkedReason === "validation-required");
    const unparked = ["a1", "a2", "a3"].filter((l) => accs[l]?.parkedReason === undefined);
    const logText = envA.readLog();
    check(
      "L10/a-two-parked-third-capped-validation",
      parkedLabels.length === 2 &&
        unparked.length === 1 &&
        logText.includes(`models probe: parking limit reached; not parking ${unparked[0]} (validation-required)`) &&
        envA.readModels()[unparked[0]]?.probeFailure === undefined &&
        (unparked[0] !== "a3" || accs.a3.cooldownUntilMs === existingCooldown),
      `parked=${parkedLabels.join(",")} unparked=${unparked.join(",")}`,
    );

    // Also test ToS on 3rd account when 2 already parked in window (using fresh wrapper on same dir? Or fresh dir!)
  } finally {
    await envA.close();
  }

  // (a2) Two parked (validation-required), 3rd has tos-disabled -> also capped!
  const envATos = await createAcpEnv("l10a-tos", ["a1", "a2", "a3", "a4"], {
    seedFreshCatalog: false,
    accounts: {
      a1: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: now - 60_000, parkedReason: "validation-required", lastError: "val" },
      a2: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: now - 30_000, parkedReason: "validation-required", lastError: "val" },
      a3: { cooldownUntilMs: existingCooldown, lastUsedMs: 1_700_000_002_000, lastError: "kept-3501" },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_003_000, lastError: null },
    },
    control: {
      modelsFailByLabel: {
        a3: { exitCode: 1, stderr: "This service has been disabled in this account for violation of Terms of Service.\n" },
      },
    },
  });
  try {
    const mId = envATos.send("model/list", {});
    await waitFor(() => envATos.replyOf(mId) !== undefined, 15_000, "L10a-tos model/list");
    const a3 = envATos.readLedger().accounts.a3;
    check(
      "L10/a-third-capped-tos-disabled-and-keeps-cooldown",
      a3?.parkedReason === undefined &&
        a3?.cooldownUntilMs === existingCooldown &&
        envATos.readModels().a3?.probeFailure === undefined &&
        envATos.readLog().includes("models probe: parking limit reached; not parking a3 (tos-disabled)"),
      `parked=${a3?.parkedReason} cd=${a3?.cooldownUntilMs}`,
    );
  } finally {
    await envATos.close();
  }

  // (b) Marks older than 6h fall outside window -> 3rd IS parked!
  const oldStamp = now - PROBE_PARK_WINDOW_MS - 60_000;
  const envB = await createAcpEnv("l10b-aged", ["a1", "a2", "a3", "a4"], {
    seedFreshCatalog: false,
    accounts: {
      a1: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: oldStamp, parkedReason: "validation-required", lastError: "val" },
      a2: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: oldStamp, parkedReason: "validation-required", lastError: "val" },
      a3: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_002_000, lastError: null },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_003_000, lastError: null },
    },
    control: {
      modelsFailByLabel: {
        a3: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
      },
    },
  });
  try {
    const mId = envB.send("model/list", {});
    await waitFor(() => envB.replyOf(mId) !== undefined, 15_000, "L10b model/list");
    check(
      "L10/b-aged-marks-allow-third-park",
      envB.readLedger().accounts.a3?.parkedReason === "validation-required",
      `parked=${envB.readLedger().accounts.a3?.parkedReason}`,
    );
  } finally {
    await envB.close();
  }

  // (c) Satellite overlay scenario:
  //     1) Hot turn marks a1 as validation-required (lands in accounts-overlay.json + accounts-state.json)
  //     2) Owner keeper overwrites accounts-state.json WITHOUT a1's parkedReason and with a1.lastUsedMs <= overlay.writtenMs
  //     3) Probe marks a2 as validation-required
  //     4) Probe of a3 sees BOTH a1 (from overlay!) and a2 in merged loadLedger -> a3 is NOT parked!
  const envC = await createAcpEnv("l10c-overlay", ["a1", "a2", "a3", "a4"], {
    seedFreshCatalog: true,
    control: { startFailByLabel: { a1: "validation" } },
  });
  try {
    // Step 1: Hot turn on a1 parks a1 permanently (writes overlay + shared)
    const sId = envC.send("thread/start", {
      threadId: "t-l10c-hot",
      cwd: workspace,
      options: envC.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => envC.replyOf(sId) !== undefined, 15_000, "L10c hot turn start");
    const overlayAfterHot = JSON.parse(
      readFileSync(join(envC.dir, "accounts-overlay.json"), "utf8"),
    );
    const a1WrittenMs = overlayAfterHot.accounts.a1?.writtenMs ?? Date.now();
    // Step 2: Simulate keeper overwriting accounts-state.json with owner version lacking a1's parkedReason,
    //         and a1.lastUsedMs <= a1WrittenMs (so satellite shadow still applies!).
    const sharedBefore = JSON.parse(
      readFileSync(join(envC.dir, "accounts-state.json"), "utf8"),
    );
    sharedBefore.accounts.a1 = {
      cooldownUntilMs: 0,
      lastUsedMs: a1WrittenMs - 1000,
      lastError: null,
    };
    writeFileSync(join(envC.dir, "accounts-state.json"), JSON.stringify(sharedBefore));
    // Verify raw shared has NO parkedReason on a1, while merged loadLedger DOES!
    const rawSharedA1 = JSON.parse(
      readFileSync(join(envC.dir, "accounts-state.json"), "utf8"),
    ).accounts.a1;
    const mergedA1 = envC.readLedger().accounts.a1;
    check(
      "L10/c-overlay-setup-verified",
      rawSharedA1.parkedReason === undefined &&
        mergedA1.parkedReason === "validation-required",
      `raw=${rawSharedA1.parkedReason} merged=${mergedA1.parkedReason}`,
    );
    // Close first instance, clear models so a2 and a3 get probed on a fresh wrapper instance
    await envC.close();
    unlinkSync(join(envC.dir, "accounts-models.json"));
    if (existsSync(join(envC.dir, "acp-models-cache.json"))) {
      unlinkSync(join(envC.dir, "acp-models-cache.json"));
    }

    // Step 3 & 4: Fresh wrapper instance on SAME satellite dir probes a2 (parks!) and a3 (hits limit 2 -> NOT parked!)
    writeFileSync(
      envC.controlFile,
      JSON.stringify({
        modelsFailByLabel: {
          a2: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
          a3: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
        },
      }),
    );
    process.env.AGY_FAKE_CONTROL = envC.controlFile;
    process.env.AGY_FAKE_TRANSCRIPT = envC.transcript;
    const msgs2 = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let buf2 = "";
    process.stdout.write = (chunk, enc, cb) => {
      const callback = typeof enc === "function" ? enc : cb;
      buf2 += typeof chunk === "string" ? chunk : chunk.toString();
      for (;;) {
        const nl = buf2.indexOf("\n");
        if (nl === -1) break;
        const line = buf2.slice(0, nl);
        buf2 = buf2.slice(nl + 1);
        if (line.trim()) {
          try {
            msgs2.push(JSON.parse(line));
          } catch {}
        }
      }
      callback?.();
      return true;
    };
    try {
      const mod2 = await import(new URL("./dist/host.js?l10c-sat-probe", import.meta.url).href);
      const b2 = mod2.experimental_providerBridge;
      b2.start({ pluginId: "provider-agy", dataDir: envC.dir, tempDir: envC.dir });
      b2.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "model/list", params: {} }));
      await waitFor(() => msgs2.some((m) => m.id === 1), 15_000, "L10c probe round");
    } finally {
      process.stdout.write = origWrite;
    }
    const mergedAfter = loadLedger(envC.dir).accounts;
    const logAfter = readFileSync(join(envC.dir, "acp-wrapper.log"), "utf8");
    const parkedFromProbe = ["a2", "a3"].filter((l) => mergedAfter[l]?.parkedReason === "validation-required");
    const cappedFromProbe = ["a2", "a3"].filter((l) => mergedAfter[l]?.parkedReason === undefined);
    check(
      "L10/c-overlay-hot-turn-counts-toward-probe-limit",
      mergedAfter.a1?.parkedReason === "validation-required" &&
        parkedFromProbe.length === 1 &&
        cappedFromProbe.length === 1 &&
        logAfter.includes(`models probe: parking limit reached; not parking ${cappedFromProbe[0]} (validation-required)`),
      `a1=${mergedAfter.a1?.parkedReason} parked=${parkedFromProbe.join(",")} capped=${cappedFromProbe.join(",")}`,
    );
  } finally {
    await envC.close();
  }

  // (d) Two permanent marks already in 6h window, hot turn receives VALIDATION_REQUIRED on a3 -> a3 IS parked!
  const envD = await createAcpEnv("l10d-hot-uncapped", ["a1", "a2", "a3", "a4"], {
    accounts: {
      a1: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: now - 60_000, parkedReason: "validation-required", lastError: "val" },
      a2: { cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS, ineligibleAtMs: now - 30_000, parkedReason: "tos-disabled", lastError: "tos" },
      a3: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_002_000, lastError: null },
      a4: { cooldownUntilMs: 0, lastUsedMs: 1_700_000_003_000, lastError: null },
    },
    control: { startFailByLabel: { a3: "validation" } },
  });
  try {
    const id = envD.send("thread/start", {
      threadId: "t-l10d",
      cwd: workspace,
      options: envD.baseOptions,
      instructionMode: "append",
    });
    await waitFor(() => envD.replyOf(id) !== undefined, 15_000, "L10d start");
    check(
      "L10/d-hot-turn-not-restricted-by-probe-limit",
      envD.replyOf(id)?.error === undefined &&
        envD.readLedger().accounts.a3?.parkedReason === "validation-required",
      `err=${envD.replyOf(id)?.error?.message} a3=${envD.readLedger().accounts.a3?.parkedReason}`,
    );
  } finally {
    await envD.close();
  }
}

// ============================================================================
// Summary
// ============================================================================
const passed = checks.filter((c) => c[1]).length;
const failed = checks.filter((c) => !c[1]);
process.stderr.write(
  `\nharness-plug613: ${passed}/${checks.length} passed, ${failed.length} failed\n`,
);
if (failed.length > 0) {
  for (const [name, , detail] of failed) {
    process.stderr.write(`  FAILED: ${name} ${detail}\n`);
  }
  process.exit(1);
}
process.exit(0);

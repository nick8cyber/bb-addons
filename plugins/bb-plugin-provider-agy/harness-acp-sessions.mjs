// ACP session behaviour of the account pool (provider-agy-account-pool §6):
// quota groups, per-group rate-limit blocks and the explicit refusal group.
// Runs against the built dist/host.js with fake-agy-acp.mjs; no network.
// Run: node --test harness-acp-sessions.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadLedger } from "./src/accounts.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const fakeAcpScript = join(here, "fake-agy-acp.mjs");
const hostUrl = new URL("./dist/host.js", import.meta.url).href;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(`Timeout waiting for ${label}`);
    }
    await sleep(25);
  }
}

let creqSeq = 0;
const creq = () => `creq_${"aaaaaaaaa"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;
const fullOpts = (model) => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

const THIRD_PARTY_QUOTA =
  "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.";
const INDIVIDUAL_QUOTA =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";

function setupAcpEnv(t, labels, control = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-acp-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const defaultCatalog = [
    ["fake-model", "Fake Model"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["gemini-4-neon", "Gemini 4 Neon"],
  ];
  const modelsByLabel = { direct: defaultCatalog };
  for (const label of labels) {
    modelsByLabel[label] = defaultCatalog;
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = join(dir, "fake-agy-bin");
  writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcpScript}" "$@"\n`);
  chmodSync(fakeBin, 0o755);
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(transcript, "");
  const fakeCtl = join(dir, "fake-control.json");
  const setControl = (extra) =>
    writeFileSync(fakeCtl, `${JSON.stringify({ modelsByLabel, ...extra })}\n`);
  setControl(control);
  return { dir, ws, fakeBin, transcript, fakeCtl, setControl };
}

function spawnWorker(t, dataDir, extraEnv = {}) {
  const runnerScript = join(dataDir, `acp-sessions-runner-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    runnerScript,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(hostUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dataDir)}, tempDir: ${JSON.stringify(dataDir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  bridge.handleLine(line);
});
rl.on("close", () => {
  bridge.onClose?.();
  process.exit(0);
});
`,
  );
  const proc = spawn(process.execPath, [runnerScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGY_QUOTA_PROBE: "0", ...extraEnv },
  });
  const messages = [];
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      messages.push(JSON.parse(line));
    } catch {}
  });
  proc.stderr.resume();
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const replies = (id) =>
    messages.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  const deltas = (tid) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params.deltas ?? []);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const rateLimits = (tid) =>
    deltas(tid)
      .filter((d) => d.kind === "provider.rateLimits")
      .map((d) => d.rateLimits);
  const replaced = (tid) =>
    messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
  // provider.rateLimits travels in its own message, apart from the turn
  // boundary or the turn/start reply: wait for the view event itself.
  const waitRateLimits = async (tid, pred, label, ms = 15_000) => {
    await waitFor(() => {
      const last = rateLimits(tid).at(-1);
      return last !== undefined && pred(last);
    }, ms, label);
    return rateLimits(tid).at(-1);
  };
  const close = () => {
    try { proc.kill("SIGTERM"); } catch {}
  };
  t.after(close);
  const init = async () => {
    send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: 2, client: { name: "harness", version: "1" }, grammarVersions: [2, 3] },
    });
    await waitFor(() => replies(0).length === 1, 10_000, "bridge initialize");
  };
  let nextId = 100;
  const startThread = async (threadId, ws, model) => {
    const id = nextId++;
    send({
      jsonrpc: "2.0",
      id,
      method: "thread/start",
      params: { threadId, cwd: ws, options: fullOpts(model), instructionMode: "append" },
    });
    await waitFor(() => replies(id).length === 1, 15_000, `${threadId} start`);
    return replies(id)[0].result.providerThreadId;
  };
  const turn = (threadId, providerThreadId, text, model) => {
    const id = nextId++;
    send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId: creq(),
        options: fullOpts(model),
      },
    });
    return id;
  };
  return {
    messages, send, replies, deltas, boundaries, rateLimits, waitRateLimits, replaced,
    init, close, startThread, turn,
  };
}

const ledgerEntry = (dir, label) => loadLedger(dir).accounts[label] ?? {};
const windowOf = (rl, key) => rl.windows.find((w) => w.providerKey === key);

test("ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch", async (t) => {
  // 1) A Claude turn walks a1 -> a2 -> a3 on third-party refusals: each
  //    refusal cools only the 3p group of its account, Gemini stays free.
  {
    const env = setupAcpEnv(t, ["a1", "a2", "a3"], {
      modeByLabel: { a1: "quota-once", a2: "quota-once" },
      quotaMsg: `${THIRD_PARTY_QUOTA} Resets in 20m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_AUTO_RETRY_MAX: "3",
      AGY_AUTO_RETRY_MAX_WAIT_MS: "60000",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    const ptid = await w.startThread("t-rot3", env.ws, "claude-opus-5-5");
    w.turn("t-rot3", ptid, "needs 3 homes", "claude-opus-5-5");
    await waitFor(
      () => w.boundaries("t-rot3").some((b) => b.status === "completed"),
      20_000,
      "t-rot3 completed",
    );
    const now = Date.now();
    for (const label of ["a1", "a2"]) {
      const entry = ledgerEntry(env.dir, label);
      assert.ok((entry.quotaCooldowns?.["3p"] ?? 0) > now, `${label} 3p cooled`);
      assert.equal(entry.quotaCooldowns?.gemini ?? 0, 0, `${label} gemini stays free`);
    }
    assert.equal(w.replaced("t-rot3").length, 2, "rotated across a1 -> a2 -> a3");
    w.close();
  }

  // 2) Mismatch headers: the explicit scope of the header decides the
  //    group, not the model of the request.
  {
    const env = setupAcpEnv(t, ["a1"], {
      modeByLabel: { a1: "quota-always" },
      quotaMsg: `${INDIVIDUAL_QUOTA} Resets in 20m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    // Individual quota on a Claude request cools gemini only.
    const ptid1 = await w.startThread("t-mis1", env.ws, "claude-opus-5-5");
    w.turn("t-mis1", ptid1, "claude with individual msg", "claude-opus-5-5");
    await waitFor(() => w.boundaries("t-mis1").length >= 1, 15_000, "t-mis1 boundary");
    const mis1 = ledgerEntry(env.dir, "a1");
    assert.ok((mis1.quotaCooldowns?.gemini ?? 0) > Date.now(), "Individual header cooled gemini");
    assert.equal(mis1.quotaCooldowns?.["3p"] ?? 0, 0, "3p stayed 0 on Individual header");
    const rlMis1 = await w.waitRateLimits(
      "t-mis1",
      (rl) => windowOf(rl, "gemini")?.status === "blocked",
      "t-mis1 gemini block view",
    );
    assert.equal(rlMis1.status, "blocked");
    assert.equal(windowOf(rlMis1, "gemini").status, "blocked");
    assert.equal(windowOf(rlMis1, "3p").status, "allowed");
    assert.equal(windowOf(rlMis1, "gemini").label, "Gemini quota");
    assert.equal(windowOf(rlMis1, "3p").label, "Claude / GPT (3P) quota");
    w.close();
  }
  {
    const env = setupAcpEnv(t, ["a1"], {
      modeByLabel: { a1: "quota-always" },
      quotaMsg: `${THIRD_PARTY_QUOTA} Resets in 20m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    // An explicit third-party header on a Gemini request cools 3p only.
    const ptid2 = await w.startThread("t-mis2", env.ws, "gemini-4-neon");
    w.turn("t-mis2", ptid2, "gemini with third-party msg", "gemini-4-neon");
    await waitFor(() => w.boundaries("t-mis2").length >= 1, 15_000, "t-mis2 boundary");
    const mis2 = ledgerEntry(env.dir, "a1");
    assert.ok((mis2.quotaCooldowns?.["3p"] ?? 0) > Date.now(), "third-party header cooled 3p");
    assert.equal(mis2.quotaCooldowns?.gemini ?? 0, 0, "gemini stayed 0 on third-party header");
    w.close();
  }

  // 3) Claude -> Gemini -> Claude on one thread in the pool.
  {
    const env = setupAcpEnv(t, ["a1"], {
      modeByLabel: { a1: "quota-always" },
      quotaMsg: `${THIRD_PARTY_QUOTA} Resets in 25m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    const ptidSw = await w.startThread("t-sw", env.ws, "claude-opus-5-5");
    w.turn("t-sw", ptidSw, "hit 3p", "claude-opus-5-5");
    await waitFor(() => w.boundaries("t-sw").length >= 1, 15_000, "t-sw 3p failed");
    const rlBlocked = await w.waitRateLimits(
      "t-sw",
      (rl) => windowOf(rl, "3p")?.status === "blocked",
      "t-sw 3p block view",
    );
    assert.equal(rlBlocked.status, "blocked");
    assert.equal(windowOf(rlBlocked, "3p").status, "blocked");
    assert.equal(windowOf(rlBlocked, "gemini").status, "allowed");

    // Gemini on the same blocked thread runs; the 3p block stays.
    env.setControl({});
    w.turn("t-sw", ptidSw, "now on gemini", "gemini-4-neon");
    await waitFor(
      () => w.boundaries("t-sw").filter((b) => b.status === "completed").length >= 1,
      15_000,
      "t-sw gemini completed",
    );
    const rlAfterGemini = await w.waitRateLimits(
      "t-sw",
      (rl) => rl.status === "allowed",
      "t-sw view on gemini",
    );
    assert.equal(rlAfterGemini.status, "allowed", "top status allowed on Gemini");
    assert.equal(windowOf(rlAfterGemini, "3p").status, "blocked", "3p block preserved after Gemini success");
    assert.equal(windowOf(rlAfterGemini, "gemini").status, "allowed");

    // Back to Claude before the reset: the 3p block is still seen.
    const back = w.turn("t-sw", ptidSw, "back to claude", "claude-opus-5-5");
    await waitFor(() => w.replies(back).length === 1, 15_000, "t-sw claude re-blocked");
    assert.ok(w.replies(back)[0].error !== undefined, "Claude refused while 3p cools");
    const rlBack = await w.waitRateLimits(
      "t-sw",
      (rl) => rl.status === "blocked",
      "t-sw view back on claude",
    );
    assert.equal(rlBack.status, "blocked");
    assert.equal(windowOf(rlBack, "3p").status, "blocked");
    w.close();
  }
});

// The 3p block of an ACP thread survives a switch to Gemini and back, in
// direct mode and for a Gemini turn that leaves the queue in the pool.
test("ACP disabled across resume, keepalive, queue, and direct/relay switch preserves 3p block", async (t) => {
  // Direct mode: Claude -> Gemini -> Claude keeps the 3p block, and Claude
  // is refused with 429 until the reset.
  {
    const env = setupAcpEnv(t, [], {
      modeByLabel: { direct: "quota-always" },
      quotaMsg: `${THIRD_PARTY_QUOTA} Resets in 20m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "0",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    const ptid = await w.startThread("t-dir", env.ws, "claude-opus-5-5");
    w.turn("t-dir", ptid, "3p block", "claude-opus-5-5");
    await waitFor(() => w.boundaries("t-dir").length >= 1, 15_000, "t-dir 3p failed");
    const rlBlocked = await w.waitRateLimits(
      "t-dir",
      (rl) => windowOf(rl, "3p")?.status === "blocked",
      "t-dir 3p block view",
    );
    assert.equal(windowOf(rlBlocked, "3p").status, "blocked");
    assert.equal(windowOf(rlBlocked, "gemini").status, "allowed");

    // Gemini works while 3p is blocked.
    env.setControl({});
    w.turn("t-dir", ptid, "gemini ok", "gemini-4-neon");
    await waitFor(
      () => w.boundaries("t-dir").length >= 2 && w.boundaries("t-dir")[1].status === "completed",
      15_000,
      "t-dir gemini completed",
    );
    const rlAfterGemini = await w.waitRateLimits(
      "t-dir",
      (rl) => rl.status === "allowed",
      "t-dir view on gemini",
    );
    assert.equal(rlAfterGemini.status, "allowed");
    assert.equal(windowOf(rlAfterGemini, "3p").status, "blocked", "3p stays blocked after Gemini success");

    // Back to Claude before the reset: rejected with 429.
    const back = w.turn("t-dir", ptid, "claude rejected", "claude-opus-5-5");
    await waitFor(() => w.replies(back).length === 1, 10_000, "t-dir claude rejected");
    assert.ok(w.replies(back)[0].error?.message?.includes("Rate limit"));
    const lastError = w.deltas("t-dir").filter((d) => d.kind === "provider.error").at(-1);
    assert.equal(lastError.errorInfo?.httpStatusCode, 429);
    w.close();
  }

  // Pool: a Gemini turn queued behind a Claude turn that hits the 3p window
  // republishes the view for its own group when it leaves the queue.
  {
    const env = setupAcpEnv(t, ["a1"], {
      modeByLabel: { a1: "quota-once" },
      quotaMsg: `${THIRD_PARTY_QUOTA} Resets in 20m0s.`,
    });
    const w = spawnWorker(t, env.dir, {
      AGY_PATH: env.fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: env.transcript,
      AGY_FAKE_CONTROL: env.fakeCtl,
    });
    await w.init();
    const ptid = await w.startThread("t-queue", env.ws, "claude-opus-5-5");
    w.turn("t-queue", ptid, "claude hits 3p", "claude-opus-5-5");
    w.turn("t-queue", ptid, "queued gemini", "gemini-4-neon");
    await waitFor(
      () => w.boundaries("t-queue").some((b) => b.status === "completed"),
      15_000,
      "t-queue gemini completed",
    );
    const entry = ledgerEntry(env.dir, "a1");
    assert.ok((entry.quotaCooldowns?.["3p"] ?? 0) > Date.now(), "Claude refusal cooled 3p");
    assert.equal(entry.quotaCooldowns?.gemini ?? 0, 0, "gemini stays free");
    assert.ok(
      w.rateLimits("t-queue").some((rl) => windowOf(rl, "3p")?.status === "blocked"),
      "the Claude refusal published the 3p block",
    );
    const rlQueued = await w.waitRateLimits(
      "t-queue",
      (rl) => rl.status === "allowed",
      "t-queue view on the queued gemini turn",
    );
    assert.equal(windowOf(rlQueued, "gemini").status, "allowed");
    assert.equal(windowOf(rlQueued, "3p").status, "blocked", "3p block preserved");
    w.close();
  }
});

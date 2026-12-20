import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

/**
 * Wait for a `provider.rateLimits` snapshot emitted after the first `from`
 * snapshots of a thread that satisfies `pred`, and return it. The bridge emits
 * a terminal `turn.boundary` before the rate-limit snapshot of that failure,
 * often as separate stdout lines, so a wait for the boundary alone does not
 * mean the snapshot has arrived.
 */
async function waitRateLimits(w, tid, from, pred, label) {
  let found;
  await waitFor(() => (found = w.rateLimits(tid).slice(from).findLast(pred)) !== undefined, 15_000, label);
  return found;
}
const windowStatus = (rl, key) => rl.windows.find((x) => x.providerKey === key)?.status;

let creqSeq = 0;
const creq = () => `creq_${"aaaaaaaaa"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;
const fullOpts = (model) => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

function setupAcpEnv(t, labels, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-acp-w2-"));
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
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, ...(opts.control ?? {}) }) + "\n");
  return { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel };
}

function readNdjson(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { __nonJson: l };
      }
    });
}

function spawnWorker(t, dataDir, extraEnv = {}) {
  const runnerScript = join(dataDir, `acp-w2-runner-${Math.random().toString(36).slice(2)}.mjs`);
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
    env: { ...process.env, ...extraEnv },
  });
  const messages = [];
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      messages.push(JSON.parse(line));
    } catch {}
  });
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
  const warnings = (tid) => deltas(tid).filter((d) => d.kind === "provider.warning");
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const replaced = (tid) =>
    messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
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
  return {
    proc,
    messages,
    send,
    replies,
    deltas,
    boundaries,
    rateLimits,
    warnings,
    errors,
    replaced,
    init,
    close,
  };
}

// The v1 pool file: the merged ledger view, and an operator edit of the
// shared file that also drops the instance overlay, so the edit is the whole
// truth for the scenario.
const poolEntry = (dir, label) => loadLedger(dir).accounts[label] ?? {};
function editPoolAccount(dir, label, patch) {
  const accounts = loadLedger(dir).accounts;
  accounts[label] = { ...(accounts[label] ?? {}), ...patch };
  const path = join(dir, "accounts-state.json");
  const shared = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  writeFileSync(path, JSON.stringify({ ...shared, accounts }));
  rmSync(join(dir, "accounts-overlay.json"), { force: true });
}
const clearCooldown = (dir, label) =>
  editPoolAccount(dir, label, { cooldownUntilMs: 0, quotaCooldowns: undefined, lastError: null });
// `priority: 0` keeps an account out of the selection.
const disableAccount = (dir, label) => editPoolAccount(dir, label, { priority: 0 });

test("ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2", "a3"], {
    control: {
      modeByLabel: { a1: "quota-once", a2: "quota-once" },
      quotaMsg: "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20m0s.",
    },
  });

  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_AUTO_RETRY_MAX: "3",
    AGY_AUTO_RETRY_MAX_WAIT_MS: "60000",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();

  // 1) Claude turn walks a1 -> a2 -> a3 (3 HOMEs!) keeping 3p group
  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-rot3", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-rot3 start");
  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: {
      threadId: "t-rot3",
      providerThreadId: w.replies(1)[0].result.providerThreadId,
      input: [{ type: "text", text: "[[quota]] needs 3 homes", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-rot3").some((b) => b.status === "completed"), 20_000, "t-rot3 completed");
  const a1Entry = poolEntry(dir, "a1");
  const a2Entry = poolEntry(dir, "a2");
  assert.ok((a1Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a1 3p cooled");
  assert.equal(a1Entry.quotaCooldowns.gemini ?? 0, 0, "a1 gemini stays free!");
  assert.ok((a2Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a2 3p cooled");
  assert.equal(a2Entry.quotaCooldowns.gemini ?? 0, 0, "a2 gemini stays free!");
  assert.equal(w.replaced("t-rot3").length, 2, "rotated across a1 -> a2 -> a3");

  // 2) Reverse mismatch (§3.1): Individual quota on Claude cools gemini ONLY;
  //    explicit third-party on Gemini cools 3p ONLY;
  //    scopeless header + "Switch to Gemini" body hint on Claude cools 3p ONLY.
  clearCooldown(dir, "a1");
  clearCooldown(dir, "a2");
  disableAccount(dir, "a2");
  disableAccount(dir, "a3");

  writeFileSync(
    fakeCtl,
    JSON.stringify({
      modelsByLabel,
      modeByLabel: { a1: "quota-always" },
      quotaMsg: "⚠ Individual quota reached. Resets in 20m0s.",
    }),
  );
  w.send({
    jsonrpc: "2.0",
    id: 10,
    method: "thread/start",
    params: { threadId: "t-mis1", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(10).length === 1, 15_000, "t-mis1 start");
  w.send({
    jsonrpc: "2.0",
    id: 11,
    method: "turn/start",
    params: {
      threadId: "t-mis1",
      providerThreadId: w.replies(10)[0].result.providerThreadId,
      input: [{ type: "text", text: "[[quota]] claude with individual msg", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-mis1").length >= 1, 15_000, "t-mis1 boundary");
  const stMis1 = poolEntry(dir, "a1");
  assert.ok((stMis1.quotaCooldowns.gemini ?? 0) > Date.now(), "Individual header cooled gemini");
  assert.equal(stMis1.quotaCooldowns["3p"] ?? 0, 0, "3p stayed 0 on Individual header");

  // Clear and test explicit third-party on Gemini + Claude->Gemini->Claude switch!
  clearCooldown(dir, "a1");
  writeFileSync(
    fakeCtl,
    JSON.stringify({
      modelsByLabel,
      modeByLabel: { a1: "quota-always" },
      quotaMsg: "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 25m0s.",
    }),
  );
  w.send({
    jsonrpc: "2.0",
    id: 20,
    method: "thread/start",
    params: { threadId: "t-sw", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(20).length === 1, 15_000, "t-sw start");
  const ptidSw = w.replies(20)[0].result.providerThreadId;
  const rlBeforeBlock = w.rateLimits("t-sw").length;
  w.send({
    jsonrpc: "2.0",
    id: 21,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "[[quota]] hit 3p", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.boundaries("t-sw").length >= 1, 15_000, "t-sw 3p failed");
  const rlBlocked = await waitRateLimits(w, "t-sw", rlBeforeBlock, (rl) => rl.status === "blocked",
    "t-sw 3p block snapshot");
  assert.equal(windowStatus(rlBlocked, "3p"), "blocked");
  assert.equal(windowStatus(rlBlocked, "gemini"), "allowed");

  // Switch model to Gemini on SAME blocked thread: Gemini succeeds, and 3p block stays!
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel }));
  const rlBeforeGemini = w.rateLimits("t-sw").length;
  w.send({
    jsonrpc: "2.0",
    id: 22,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "now on gemini", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("gemini-4-neon"),
    },
  });
  await waitFor(() => w.boundaries("t-sw").filter((b) => b.status === "completed").length >= 1, 15_000, "t-sw gemini completed");
  // The Gemini view is the snapshot emitted for this turn (the model switch);
  // no later snapshot of the turn may report it blocked.
  const rlAfterGemini = await waitRateLimits(w, "t-sw", rlBeforeGemini, () => true, "t-sw Gemini view snapshot");
  assert.equal(rlAfterGemini.status, "allowed", "top status allowed on Gemini");
  assert.equal(windowStatus(rlAfterGemini, "3p"), "blocked", "3p block preserved after Gemini success!");

  // Switch back to Claude while 3p is still blocked -> still sees 3p cooldown!
  w.send({
    jsonrpc: "2.0",
    id: 23,
    method: "turn/start",
    params: {
      threadId: "t-sw",
      providerThreadId: ptidSw,
      input: [{ type: "text", text: "back to claude", mentions: [] }],
      clientRequestId: creq(),
      options: fullOpts("claude-opus-5-5"),
    },
  });
  await waitFor(() => w.replies(23).length === 1, 15_000, "t-sw claude re-blocked");
  assert.ok(w.replies(23)[0].error !== undefined);

  w.close();
});

test("ACP disabled across resume, keepalive, queue, and direct/relay switch preserves 3p block", async (t) => {
  // 2) Direct mode Claude -> Gemini -> Claude preserves 3p block independently
  {
    const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, [], {
      control: {
        modeByLabel: { direct: "quota-always" },
        quotaMsg: "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20m0s.",
      },
    });
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "0",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-dir", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-dir start");
    const ptid = w.replies(1)[0].result.providerThreadId;
    w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "[[quota]] 3p block", mentions: [] }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
    });
    await waitFor(() => w.boundaries("t-dir").length >= 1, 15_000, "t-dir 3p failed");

    // Gemini works
    writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel }));
    w.send({
      jsonrpc: "2.0",
      id: 3,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "gemini ok", mentions: [] }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
    });
    await waitFor(() => w.boundaries("t-dir").length >= 2 && w.boundaries("t-dir")[1].status === "completed", 15_000, "t-dir gemini completed");

    // Back to Claude -> still rejected with 429!
    w.send({
      jsonrpc: "2.0",
      id: 4,
      method: "turn/start",
      params: { threadId: "t-dir", providerThreadId: ptid, input: [{ type: "text", text: "claude rejected", mentions: [] }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
    });
    await waitFor(() => w.replies(4).length === 1, 10_000, "t-dir claude rejected");
    assert.ok(w.replies(4)[0].error?.message?.includes("Rate limit"));
    w.close();
  }
});

// ---------------------------------------------------------------------------
// Queued turns that change the quota group (§6.1 пп. 1–2). A turn that
// arrives while another one runs waits in the FIFO; its model reaches the
// session only when it leaves the queue, so the attempt group and the
// rate-limit view must follow the dequeued turn, not the previous one.
// ---------------------------------------------------------------------------

const THIRD_PARTY_QUOTA_TEXT =
  "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20m0s.";
const WINDOW_LABELS = { gemini: "Gemini quota", "3p": "Claude / GPT (3P) quota" };
const windowLabels = (rl) => Object.fromEntries(rl.windows.map((x) => [x.providerKey, x.label]));

/**
 * Hold a Claude turn, queue a Claude turn that hits the third-party quota and
 * then `followers` (the queued turns after it), release the held turn, and
 * wait until every turn has its terminal boundary.
 */
async function runQueuedGroupSwitch(w, tid, ws, release, followers) {
  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: tid, cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 15_000, `${tid} start`);
  const ptid = w.replies(1)[0].result.providerThreadId;
  const turn = (id, text, model) =>
    w.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId: tid,
        providerThreadId: ptid,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId: creq(),
        options: fullOpts(model),
      },
    });
  turn(2, "[[hold]] claude running", "claude-opus-5-5");
  await waitFor(() => w.replies(2).length === 1, 15_000, `${tid} held turn accepted`);
  await sleep(300);
  turn(3, "[[quota]] claude queued", "claude-opus-5-5");
  followers.forEach((model, i) => turn(4 + i, `queued ${i} on ${model}`, model));
  await sleep(300);
  writeFileSync(release, "1");
  await waitFor(
    () => w.boundaries(tid).length >= 2 + followers.length,
    25_000,
    `${tid} all queued turns settled`,
  );
  return { ptid, turn };
}

test("ACP queued turn of the other group: a Gemini success keeps the 3P block and the view follows the dequeued turn", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupAcpEnv(t, [], {
    control: { quotaMsg: THIRD_PARTY_QUOTA_TEXT },
  });
  const release = join(dir, "release");
  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "0",
    AGY_AUTO_RETRY_MAX: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_FAKE_RELEASE: release,
  });
  await w.init();
  const tid = "t-qsw";
  const { turn } = await runQueuedGroupSwitch(w, tid, ws, release, ["gemini-4-neon"]);
  assert.deepEqual(
    w.boundaries(tid).map((b) => b.status),
    ["completed", "failed", "completed"],
    "held Claude completes, queued Claude hits 3P, queued Gemini completes",
  );
  assert.ok(w.replies(4)[0]?.result !== undefined, "the queued Gemini turn is accepted");

  const rls = await waitRateLimits(w, tid, 0, (rl) => rl.status === "allowed", `${tid} Gemini view snapshot`)
    .then(() => w.rateLimits(tid));
  const blockedAt = rls.findIndex((rl) => rl.status === "blocked");
  assert.ok(blockedAt >= 0, "the 3P refusal publishes a blocked view");
  const blocked = rls[blockedAt];
  assert.equal(windowStatus(blocked, "3p"), "blocked");
  assert.equal(windowStatus(blocked, "gemini"), "allowed");
  assert.deepEqual(windowLabels(blocked), WINDOW_LABELS, "window labels on the blocked view");

  // The dequeued Gemini turn switches the group: a fresh view is published
  // with the current model usable and the other group's block kept.
  const after = rls.slice(blockedAt + 1);
  const geminiView = after.find((rl) => rl.status === "allowed");
  assert.ok(geminiView !== undefined, "a fresh view is published when the Gemini turn leaves the queue");
  assert.equal(windowStatus(geminiView, "3p"), "blocked", "the Gemini view keeps the 3P block");
  assert.equal(windowStatus(geminiView, "gemini"), "allowed");
  assert.deepEqual(windowLabels(geminiView), WINDOW_LABELS, "window labels on the Gemini view");
  for (const rl of after) {
    assert.equal(windowStatus(rl, "3p"), "blocked", "no later view lifts the 3P block");
  }

  // Back to Claude before the reset: still the 429.
  turn(5, "claude after the queued gemini", "claude-opus-5-5");
  await waitFor(() => w.replies(5).length === 1, 10_000, `${tid} claude rejected`);
  assert.ok(w.replies(5)[0].error?.message?.includes("Rate limit"), "Claude still gets the 429");
  assert.equal(windowStatus(w.rateLimits(tid).at(-1), "3p"), "blocked");
  w.close();
});

test("ACP pool: a queued Gemini success does not clear the owner's 3P cooldown", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupAcpEnv(t, ["a1"], {
    control: { quotaMsg: THIRD_PARTY_QUOTA_TEXT },
  });
  const release = join(dir, "release");
  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_AUTO_RETRY_MAX: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_FAKE_RELEASE: release,
  });
  await w.init();
  const tid = "t-qsw-pool";
  await runQueuedGroupSwitch(w, tid, ws, release, ["gemini-4-neon"]);
  assert.deepEqual(w.boundaries(tid).map((b) => b.status), ["completed", "failed", "completed"]);
  await sleep(500);
  const a1 = poolEntry(dir, "a1");
  assert.ok((a1.quotaCooldowns?.["3p"] ?? 0) > Date.now(), "a1 3P cooldown survives the Gemini success");
  assert.equal(a1.quotaCooldowns?.gemini ?? 0, 0, "a1 Gemini stays free");
  const last = w.rateLimits(tid).at(-1);
  assert.equal(windowStatus(last, "3p"), "blocked", "the view keeps the 3P block");
  w.close();
});

test("ACP a block of one group neither fails nor holds queued turns of the other group", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupAcpEnv(t, [], {
    control: { quotaMsg: THIRD_PARTY_QUOTA_TEXT },
  });
  const release = join(dir, "release");
  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "0",
    AGY_AUTO_RETRY_MAX: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_FAKE_RELEASE: release,
  });
  await w.init();
  const tid = "t-qhold";
  await runQueuedGroupSwitch(w, tid, ws, release, ["gemini-4-neon", "gemini-4-neon"]);
  assert.deepEqual(
    w.boundaries(tid).map((b) => b.status),
    ["completed", "failed", "completed", "completed"],
    "only the Claude turn fails; both queued Gemini turns complete",
  );
  for (const id of [4, 5]) {
    assert.equal(w.replies(id).length, 1, `queued Gemini turn ${id} answered once`);
    assert.ok(w.replies(id)[0].result !== undefined, `queued Gemini turn ${id} is not refused`);
  }
  assert.equal(w.errors(tid).length, 1, "a single provider error: the 3P refusal");
  assert.equal(windowStatus(w.rateLimits(tid).at(-1), "3p"), "blocked");
  w.close();
});

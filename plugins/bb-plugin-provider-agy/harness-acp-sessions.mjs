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
import { mutatePoolState, readPoolState } from "./src/pool-state.ts";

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
  if (labels.length > 0 && opts.v1 !== true) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: opts.strategy ?? "first",
    });
  }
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

test("ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2", "a3"], {
    strategy: "first",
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
  const st1 = readPoolState(dir);
  const a1Entry = st1.accounts.find((x) => x.label === "a1").entry;
  const a2Entry = st1.accounts.find((x) => x.label === "a2").entry;
  assert.ok((a1Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a1 3p cooled");
  assert.equal(a1Entry.quotaCooldowns.gemini ?? 0, 0, "a1 gemini stays free!");
  assert.ok((a2Entry.quotaCooldowns["3p"] ?? 0) > Date.now(), "a2 3p cooled");
  assert.equal(a2Entry.quotaCooldowns.gemini ?? 0, 0, "a2 gemini stays free!");
  assert.equal(w.replaced("t-rot3").length, 2, "rotated across a1 -> a2 -> a3");

  // 2) Reverse mismatch (§3.1): Individual quota on Claude cools gemini ONLY;
  //    explicit third-party on Gemini cools 3p ONLY;
  //    scopeless header + "Switch to Gemini" body hint on Claude cools 3p ONLY.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  mutatePoolState(dir, { kind: "clearCooldown", label: "a2", group: "all" });
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a3", enabled: false });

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
  const stMis1 = readPoolState(dir).accounts.find((x) => x.label === "a1").entry;
  assert.ok((stMis1.quotaCooldowns.gemini ?? 0) > Date.now(), "Individual header cooled gemini");
  assert.equal(stMis1.quotaCooldowns["3p"] ?? 0, 0, "3p stayed 0 on Individual header");

  // Clear and test explicit third-party on Gemini + Claude->Gemini->Claude switch!
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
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
  // 1) Pool disabled across keepalive + turn/start + thread/resume
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupAcpEnv(t, ["d1", "d2"]);
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-dis", cwd: ws, options: fullOpts("fake-model"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-dis start");
    const ptid = w.replies(1)[0].result.providerThreadId;

    // Seed conversation history so thread has pin
    w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "hello", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 1, 15_000, "t-dis turn 1");

    // Disable d1: keepalive must warn without launching, replacing, or cooling
    mutatePoolState(dir, { kind: "setEnabled", label: "d1", enabled: false });
    const d1SpawnsBefore = readNdjson(transcript).filter((l) => l.home === "d1").length;
    w.send({
      jsonrpc: "2.0",
      id: 3,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "[orchestrator:keepalive] warm", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 2, 10_000, "t-dis keepalive boundary");
    assert.equal(readNdjson(transcript).filter((l) => l.home === "d1").length, d1SpawnsBefore);
    assert.equal(w.replaced("t-dis").length, 0);
    assert.ok(w.warnings("t-dis").some((wn) => wn.summary.includes("disabled")));

    // Regular turn rotates to d2
    w.send({
      jsonrpc: "2.0",
      id: 4,
      method: "turn/start",
      params: { threadId: "t-dis", providerThreadId: ptid, input: [{ type: "text", text: "regular after disabled", mentions: [] }], clientRequestId: creq(), options: fullOpts("fake-model") },
    });
    await waitFor(() => w.boundaries("t-dis").length >= 3 && w.boundaries("t-dis")[2].status === "completed", 15_000, "t-dis move to d2");
    assert.equal(w.replaced("t-dis").length, 1);

    // Disable d2 as well -> resume old pin (d1) with both d1 & d2 disabled -> AGY_ACCOUNT_DISABLED
    mutatePoolState(dir, { kind: "setEnabled", label: "d2", enabled: false });
    w.send({
      jsonrpc: "2.0",
      id: 5,
      method: "thread/resume",
      params: { threadId: "t-dis-res", cwd: ws, providerThreadId: ptid, options: fullOpts("fake-model"), instructionMode: "append" },
    });
    await waitFor(() => w.replies(5).length === 1, 10_000, "t-dis-res error");
    assert.equal(w.replies(5)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
    assert.ok(w.replies(5)[0].error?.message?.includes("disabled"));

    w.close();
  }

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
  const a1 = readPoolState(dir).accounts.find((x) => x.label === "a1").entry;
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

// ---------------------------------------------------------------------------
// Sibling choice on a real auth-dead at session start and wake-up (account
// pool spec §6.3 пп. 1, 3; ADR-0082). The owner answers `auth_required` on
// session/new or session/load and the fake writes an `invalid_grant` log, so
// the refusal is a genuine auth-dead: the owner parks and the sibling comes
// from the shared pool selection (§5) with the session's model and group.
// With no sibling left the answers stay main's: the re-login command on
// thread/start and thread/resume, the compactParked message on the
// compaction fallback; no wait for the nearest reopening.
// ---------------------------------------------------------------------------

const GEMINI = "gemini-4-neon";
const AUTH_QUOTA_TEXT = "⚠ Individual quota reached. Resets in 1h0m0s.";
const LOGIN_HINT = /agy --gemini-dir .* login --no-browser/u;
const STANDARD_POOL_ERRORS = /parked|not offered|cooling|reopens|no enabled account/iu;

function setupAuthDeadEnv(t, accounts, opts = {}) {
  const labels = Object.keys(accounts);
  const env = setupAcpEnv(t, labels, { v1: true });
  writeFileSync(
    join(env.dir, "accounts-state.json"),
    JSON.stringify({ accounts, conversations: opts.conversations ?? {} }, null, 1),
  );
  const now = Date.now();
  const models = {};
  const modelsByLabel = { direct: env.modelsByLabel.direct };
  for (const label of labels) {
    const ids = (opts.withoutModel ?? []).includes(label)
      ? ["fake-model", "claude-opus-5-5"]
      : ["fake-model", "claude-opus-5-5", GEMINI];
    models[label] = {
      raw: ids.map((id) => ({ id, displayName: id })),
      families: ids,
      unsupported: {},
      atMs: now,
    };
    modelsByLabel[label] = ids.map((id) => [id, id]);
  }
  writeFileSync(join(env.dir, "accounts-models.json"), JSON.stringify({ accounts: models }));
  const setControl = (control) =>
    writeFileSync(env.fakeCtl, JSON.stringify({ modelsByLabel, ...control }) + "\n");
  setControl(opts.control ?? {});
  const w = spawnWorker(t, env.dir, {
    AGY_PATH: env.fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: env.transcript,
    AGY_FAKE_CONTROL: env.fakeCtl,
  });
  const lines = () => readNdjson(env.transcript);
  const news = (label) => lines().filter((l) => l.method === "session/new" && l.home === label);
  const loads = (label) => lines().filter((l) => l.method === "session/load" && l.home === label);
  const state = () => JSON.parse(readFileSync(join(env.dir, "accounts-state.json"), "utf8"));
  /**
   * Labels the wrapper's sibling pick ever named, even ones a later barrier
   * (the launch admission) turned away before any agy run.
   */
  const picked = () => {
    const file = join(env.dir, "acp-wrapper.log");
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    return [...text.matchAll(/ → (\S+) \(|compaction sibling (\S+) refused by admission/gu)].map((m) => m[1] ?? m[2]);
  };
  return { ...env, w, setControl, news, loads, state, picked };
}

const authStart = (w, id, tid, ws) =>
  w.send({
    jsonrpc: "2.0",
    id,
    method: "thread/start",
    params: { threadId: tid, cwd: ws, options: fullOpts(GEMINI), instructionMode: "append" },
  });
const authResume = (w, id, tid, ws, providerThreadId) =>
  w.send({
    jsonrpc: "2.0",
    id,
    method: "thread/resume",
    params: { threadId: tid, cwd: ws, providerThreadId, options: fullOpts(GEMINI), instructionMode: "append" },
  });

/**
 * The tiered v1 fixture of §6.3 п. 1: only `c3` is a free sibling of the
 * senior tier 10. `z0` (`priority: 0`, read as `enabled: false` in the default
 * tier 10) is the least recently used account of that tier: without the
 * `enabled` check the selection would take it instead of `c3`.
 */
function tieredAccounts(now) {
  const quotaOn = (group) => ({
    quotaCooldowns: { [group]: now + 3_600_000 },
    cooldownUntilMs: now + 3_600_000,
    lastError: AUTH_QUOTA_TEXT,
  });
  return {
    own: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
    // `priority: 0` reads as `enabled: false` in tier 10; it is the least recently used.
    z0: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 0 },
    pk: { cooldownUntilMs: now + 86_400_000, lastUsedMs: 0, lastError: "dead", parkedReason: "tos-disabled", priority: 10 },
    nm: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 10 },
    cg: { lastUsedMs: 0, priority: 10, ...quotaOn("gemini") },
    // Cooled for the other group (3P) only: still a Gemini candidate.
    c3: { lastUsedMs: 40, priority: 10, ...quotaOn("3p") },
    lo: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
  };
}

test("ACP auth-dead at session init picks the sibling through the pool selection", async (t) => {
  const skipped = ["z0", "pk", "nm", "cg", "lo"];

  // (2) thread/resume of a conversation pinned to the auth-dead owner: the
  // owner parks, the conversation moves to the tier-10 sibling the pool
  // selection picks, and the skipped accounts get no session at all.
  {
    const e = setupAuthDeadEnv(t, tieredAccounts(Date.now()), {
      conversations: { "conv-own": "own" },
      withoutModel: ["nm"],
      control: { loadFailByLabel: { own: ["auth-dead"] } },
    });
    await e.w.init();
    authResume(e.w, 1, "t-res", e.ws, "conv-own");
    await waitFor(() => e.w.replies(1).length === 1, 20_000, "resume answered");
    const reply = e.w.replies(1)[0];
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    assert.equal(e.state().accounts.own.parkedReason, "auth-dead", "the owner parks auth-dead");
    assert.equal(e.loads("own").length, 1, "the owner's session/load ran once");
    assert.equal(e.news("c3").length, 1, "the conversation moved to c3");
    for (const label of skipped) {
      assert.equal(e.news(label).length + e.loads(label).length, 0, `${label} is skipped by the pool selection`);
    }
    assert.deepEqual(e.picked(), ["c3"], "the selection names c3 only");
    e.w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: {
        threadId: "t-res",
        providerThreadId: reply.result.providerThreadId,
        input: [{ type: "text", text: "after the owner's sign-in died", mentions: [] }],
        clientRequestId: creq(),
        options: fullOpts(GEMINI),
      },
    });
    await waitFor(() => e.w.boundaries("t-res").some((b) => b.status === "completed"), 20_000, "turn on c3");
    assert.ok(
      e.w.replaced("t-res").some((m) => m.params?.contextLost === true && /auth_required/u.test(m.params?.reason ?? "")),
      "session/replaced names the lost sign-in",
    );
    e.w.close();
  }

  // (2) thread/start: the selection's first pick is the tier-20 owner; its
  // auth-dead start parks it and the same selection lands on c3.
  {
    const e = setupAuthDeadEnv(t, tieredAccounts(Date.now()), {
      withoutModel: ["nm"],
      control: { startFailByLabel: { own: ["auth-dead"] } },
    });
    await e.w.init();
    authStart(e.w, 1, "t-start", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 20_000, "start answered");
    assert.equal(e.w.replies(1)[0].error, undefined, JSON.stringify(e.w.replies(1)[0].error));
    assert.equal(e.state().accounts.own.parkedReason, "auth-dead");
    assert.equal(e.news("own").length, 1);
    assert.equal(e.news("c3").length, 1, "the new session lands on c3");
    for (const label of skipped) {
      assert.equal(e.news(label).length, 0, `${label} is skipped by the pool selection`);
    }
    assert.deepEqual(e.picked(), ["c3"], "the selection names c3 only");
    e.w.close();
  }

  // (2) The same over v2: `zd` is `enabled: false` in the senior tier 15 and
  // the least recently used account there, so only the `enabled` check keeps
  // the selection off it; the session lands on `c3` of the same tier.
  for (const leg of ["resume", "start"]) {
    const e = setupAuthDeadEnv(t, {
      own: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
      zd: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 15 },
      c3: { cooldownUntilMs: 0, lastUsedMs: 40, lastError: null, priority: 15 },
      lo: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
    }, {
      conversations: { "conv-own": "own" },
      control: leg === "resume"
        ? { loadFailByLabel: { own: ["auth-dead"] } }
        : { startFailByLabel: { own: ["auth-dead"] } },
    });
    // The first mutation commits v2 with the same tiers (§3.2).
    mutatePoolState(e.dir, { kind: "setEnabled", label: "zd", enabled: false });
    const zd = readPoolState(e.dir).accounts.find((a) => a.label === "zd").entry;
    assert.equal(e.state().schemaVersion, 2, `${leg}: v2 fixture`);
    assert.deepEqual([zd.priority, zd.enabled], [15, false], `${leg}: zd is disabled in tier 15`);
    await e.w.init();
    if (leg === "resume") authResume(e.w, 1, "t-v2", e.ws, "conv-own");
    else authStart(e.w, 1, "t-v2", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 20_000, `v2 ${leg} answered`);
    assert.equal(e.w.replies(1)[0].error, undefined, `v2 ${leg}: ${JSON.stringify(e.w.replies(1)[0].error)}`);
    assert.equal(readPoolState(e.dir).accounts.find((a) => a.label === "own").entry.parkedReason, "auth-dead");
    assert.equal(e.news("c3").length, 1, `v2 ${leg}: the session lands on c3`);
    assert.equal(e.news("zd").length + e.loads("zd").length, 0, `v2 ${leg}: the disabled zd is skipped`);
    assert.deepEqual(e.picked(), ["c3"], `v2 ${leg}: the selection never names zd`);
    assert.equal(e.news("lo").length, 0, `v2 ${leg}: the lower tier stays reserve`);
    e.w.close();
  }

  // (3) An explicit `first` strategy takes the lowest position of the
  // highest free tier, not the least recently used account.
  {
    const e = setupAuthDeadEnv(t, {
      own: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
      f1: { cooldownUntilMs: 0, lastUsedMs: 30, lastError: null, priority: 15 },
      f2: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 15 },
    }, { control: { startFailByLabel: { own: ["auth-dead"] } } });
    mutatePoolState(e.dir, { kind: "reorder", labels: ["own", "f1", "f2"] });
    mutatePoolState(e.dir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });
    await e.w.init();
    authStart(e.w, 1, "t-first", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 20_000, "start answered");
    assert.equal(e.w.replies(1)[0].error, undefined, JSON.stringify(e.w.replies(1)[0].error));
    assert.equal(readPoolState(e.dir).accounts.find((a) => a.label === "own").entry.parkedReason, "auth-dead");
    assert.equal(e.news("f1").length, 1, "first takes position 1 of tier 15");
    assert.equal(e.news("f2").length, 0, "the least recently used f2 is not taken");
    e.w.close();
  }

  // (4) A sibling that answers a real auth-dead on the internal thread/start
  // parks too; the selection goes on without it and never comes back to it
  // in the same cycle. Both on thread/resume and on thread/start.
  for (const leg of ["resume", "start"]) {
    const e = setupAuthDeadEnv(t, {
      own: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
      s1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 15 },
      s2: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null, priority: 15 },
      lo: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
    }, {
      conversations: { "conv-own": "own" },
      control: leg === "resume"
        ? { loadFailByLabel: { own: ["auth-dead"] }, startFailByLabel: { s1: ["auth-dead", "auth-dead"] } }
        : { startFailByLabel: { own: ["auth-dead"], s1: ["auth-dead", "auth-dead"] } },
    });
    await e.w.init();
    if (leg === "resume") authResume(e.w, 1, "t-chain", e.ws, "conv-own");
    else authStart(e.w, 1, "t-chain", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 20_000, `${leg} answered`);
    assert.equal(e.w.replies(1)[0].error, undefined, `${leg}: ${JSON.stringify(e.w.replies(1)[0].error)}`);
    const accounts = e.state().accounts;
    assert.equal(accounts.own.parkedReason, "auth-dead", `${leg}: owner parked`);
    assert.equal(accounts.s1.parkedReason, "auth-dead", `${leg}: the auth-dead sibling parked`);
    assert.equal(e.news("s1").length, 1, `${leg}: s1 tried exactly once`);
    assert.equal(e.news("s2").length, 1, `${leg}: the session lands on s2`);
    assert.equal(e.news("lo").length, 0, `${leg}: the lower tier stays reserve`);
    e.w.close();
  }

  // (5) No sibling after the owner parks (the others are parked, lack the
  // model, or are cooled for its group — the conditions of the three
  // standard pool errors — or are disabled): thread/start and thread/resume
  // answer with ADR-0082's re-login command, at once, with no wait for the
  // cooled one.
  const noSiblingAccounts = (now) => ({
    own: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
    z0: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 0 },
    pk: { cooldownUntilMs: now + 86_400_000, lastUsedMs: 0, lastError: "dead", parkedReason: "validation-required", priority: 15 },
    nm: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 15 },
    cg: { quotaCooldowns: { gemini: now + 120_000 }, cooldownUntilMs: now + 120_000, lastUsedMs: 0, lastError: AUTH_QUOTA_TEXT, priority: 15 },
  });
  for (const leg of ["resume", "start"]) {
    const setupAt = Date.now();
    const cgReopensAt = setupAt + 120_000;
    const e = setupAuthDeadEnv(t, noSiblingAccounts(setupAt), {
      conversations: { "conv-own": "own" },
      withoutModel: ["nm"],
      control: leg === "resume"
        ? { loadFailByLabel: { own: ["auth-dead"] } }
        : { startFailByLabel: { own: ["auth-dead"] } },
    });
    await e.w.init();
    if (leg === "resume") authResume(e.w, 1, "t-none", e.ws, "conv-own");
    else authStart(e.w, 1, "t-none", e.ws);
    // A wait for the cooled cg would last until its window opens; the answer
    // must come before that, however slow process start is under load.
    await waitFor(() => e.w.replies(1).length === 1 || Date.now() >= cgReopensAt, cgReopensAt - Date.now() + 1_000, `${leg} answered`);
    assert.ok(Date.now() < cgReopensAt, `${leg}: answered before cg's window opens — no wait for the cooled sibling`);
    assert.equal(e.w.replies(1).length, 1, `${leg} answered`);
    const message = e.w.replies(1)[0].error?.message ?? "";
    assert.match(message, LOGIN_HINT, `${leg}: the re-login command`);
    assert.match(message, /account own lost its Google sign-in/u, `${leg}: names the owner`);
    assert.doesNotMatch(message, /acp-shim\.mjs/u, `${leg}: no shim argv`);
    assert.doesNotMatch(message, STANDARD_POOL_ERRORS, `${leg}: not a standard pool error`);
    assert.equal(e.state().accounts.own.parkedReason, "auth-dead");
    for (const label of ["z0", "pk", "nm", "cg"]) {
      assert.equal(e.news(label).length + e.loads(label).length, 0, `${leg}: ${label} never launched`);
    }
    assert.deepEqual(e.picked(), [], `${leg}: the selection names no sibling`);
    e.w.close();
  }

  // (5) The compaction fallback keeps compactParked's message, without the
  // re-login command.
  {
    const e = setupAuthDeadEnv(t, noSiblingAccounts(Date.now()), { withoutModel: ["nm"] });
    await e.w.init();
    authStart(e.w, 1, "t-compact", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 20_000, "compact thread start");
    assert.equal(e.w.replies(1)[0].error, undefined);
    e.setControl({ compactMode: "fail", startFailByLabel: { own: ["auth-dead", "auth-dead", "auth-dead"] } });
    e.w.send({
      jsonrpc: "2.0",
      id: 2,
      method: "turn/start",
      params: {
        threadId: "t-compact",
        providerThreadId: e.w.replies(1)[0].result.providerThreadId,
        clientRequestId: creq(),
        options: fullOpts(GEMINI),
        input: [{
          type: "text",
          text: "/compact",
          mentions: [{
            start: 0,
            end: 8,
            resource: {
              kind: "command", trigger: "/", name: "compact", source: "command",
              origin: "builtin", label: "/compact", argumentHint: null,
            },
          }],
        }],
      },
    });
    const fallbackFailed = (m) => typeof m === "string" && m.includes("no free pool account can take over the compaction fallback");
    await waitFor(() => e.w.errors("t-compact").some((x) => fallbackFailed(x.message)), 30_000, "compaction fallback fails");
    const message = e.w.errors("t-compact").find((x) => fallbackFailed(x.message)).message;
    assert.equal(
      message,
      "account own lost its Google sign-in (auth_required) and no free pool account can take over the compaction fallback",
    );
    assert.doesNotMatch(message, LOGIN_HINT);
    assert.equal(e.state().accounts.own.parkedReason, "auth-dead");
    for (const label of ["z0", "pk", "nm", "cg"]) {
      assert.equal(e.news(label).length, 0, `compaction: ${label} never launched`);
    }
    assert.deepEqual(e.picked(), [], "compaction: the selection names no sibling");
    e.w.close();
  }
});

// §5 п.1: the labels rejected in one turn's rotation cycle exclude themselves for
// that cycle only. Turn 1 walks a1 -> a2 -> a3, every one refuses on quota,
// and the turn fails out; a2's quota then comes back. Turn 2 must move to a2,
// as in main, which kept no rejected list across turns.
test("ACP after an exhausted rotation cycle a recovered sibling is a candidate again for the next turn", async (t) => {
  const quotaMsg = "⚠ Individual quota reached. Resets in 20m0s.";
  const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2", "a3"], {
    strategy: "first",
    control: { modeByLabel: { a1: "quota-always", a2: "quota-always", a3: "quota-always" }, quotaMsg },
  });
  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();
  const promptsOn = (home) =>
    readNdjson(transcript).filter((l) => l.method === "session/prompt" && l.home === home);
  w.send({ jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId: "t-cycle", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-cycle start");
  const ptid = w.replies(1)[0].result.providerThreadId;

  w.send({ jsonrpc: "2.0", id: 2, method: "turn/start",
    params: { threadId: "t-cycle", providerThreadId: ptid, input: [{ type: "text", text: "cycle one", mentions: [] }],
      clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => w.boundaries("t-cycle").length >= 1, 20_000, "turn 1 settled");
  assert.equal(w.boundaries("t-cycle").at(-1).status, "failed", "turn 1 fails out");
  assert.deepEqual(["a1", "a2", "a3"].map((l) => promptsOn(l).length), [1, 1, 1], "turn 1 tried a1, a2 and a3 once each");
  const st = readPoolState(dir).accounts;
  for (const label of ["a1", "a2", "a3"]) {
    const entry = st.find((x) => x.label === label).entry;
    assert.ok((entry.quotaCooldowns?.gemini ?? 0) > Date.now(), `${label} cools for Gemini`);
  }

  // a2's quota comes back.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a2", group: "all" });
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, modeByLabel: { a1: "quota-always", a3: "quota-always" }, quotaMsg }));
  w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
    params: { threadId: "t-cycle", providerThreadId: ptid, input: [{ type: "text", text: "cycle two", mentions: [] }],
      clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => w.boundaries("t-cycle").length >= 2, 20_000, "turn 2 settled");
  const last = w.boundaries("t-cycle").at(-1);
  assert.equal(last.status, "completed",
    `turn 2 completes on the recovered a2 (${JSON.stringify(w.errors("t-cycle").at(-1)?.message ?? null)})`);
  assert.equal(promptsOn("a2").length, 2, "turn 2 ran on a2");
  w.close();
});

// §5 п.1, the new-turn reset on its own: a rotation cycle that agy ends by
// itself with a cancelled turn (an ordinary, non-quota end) is neither a
// completed turn nor a terminal pool failure, so nothing clears the rejected
// labels there. Turn 1 moves a1 -> a2 on quota and a2 cancels; a1's quota
// then comes back and a2 starts refusing. Turn 2 is a new user turn: it
// starts its own cycle, so a1 is a candidate again and the turn completes.
// "idle": turn 2 arrives on an idle session and goes out at once, a2
// refuses it; "idle, owner cooled": a2 already cools when turn 2 arrives, so
// the turn rotates before it is dispatched; "queued": turn 2 arrives while
// turn 1 still runs on a2 and waits in the queue until that cycle is over.
for (const arrival of ["idle", "idle, owner cooled", "queued"]) {
  test(`ACP a new user turn starts its own rotation cycle after a cycle that ended without a pool failure (${arrival})`, async (t) => {
    const quotaMsg = "⚠ Individual quota reached. Resets in 20m0s.";
    const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2"], {
      strategy: "first",
      control: { modeByLabel: { a1: "quota-always", a2: "turn-cancelled" }, quotaMsg },
    });
    const releaseFile = join(dir, "release");
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_FAKE_RELEASE: releaseFile,
    });
    await w.init();
    const promptsOn = (home) =>
      readNdjson(transcript).filter((l) => l.method === "session/prompt" && l.home === home);
    const currentPtid = () =>
      w.messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === "t-newturn").at(-1)?.params.providerThreadId;
    const recover = async () => {
      // a1's quota comes back; a2 now refuses on quota.
      mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
      writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, modeByLabel: { a2: "quota-always" }, quotaMsg }));
      if (arrival === "idle, owner cooled") {
        const { loadLedger, markAccountQuotaCooldown, saveLedger } = await import("./src/accounts.ts");
        const ledger = loadLedger(dir);
        markAccountQuotaCooldown(ledger, "a2", Date.now() + 7_200_000, "⚠ Individual quota reached. Resets in 2h.", "gemini-4-neon");
        saveLedger(dir, ledger);
      }
    };
    const sendTurn2 = () =>
      w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
        params: { threadId: "t-newturn", providerThreadId: currentPtid(), input: [{ type: "text", text: "cycle two", mentions: [] }],
          clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
    w.send({ jsonrpc: "2.0", id: 1, method: "thread/start",
      params: { threadId: "t-newturn", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-newturn start");

    const turn1Text = arrival === "queued" ? "cycle one [[hold]]" : "cycle one";
    w.send({ jsonrpc: "2.0", id: 2, method: "turn/start",
      params: { threadId: "t-newturn", providerThreadId: currentPtid(), input: [{ type: "text", text: turn1Text, mentions: [] }],
        clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
    if (arrival === "queued") {
      // Turn 1 runs on a2 and holds; turn 2 lands behind it.
      await waitFor(() => promptsOn("a2").length === 1, 20_000, "turn 1 reached a2");
      await recover();
      sendTurn2();
      await sleep(300);
      assert.equal(w.boundaries("t-newturn").length, 0, "turn 1 still runs while turn 2 waits");
      assert.equal(promptsOn("a2").length, 1, "turn 2 waits in the queue, not on a2");
      writeFileSync(releaseFile, "1");
    }
    await waitFor(() => w.boundaries("t-newturn").length >= 1, 20_000, "turn 1 settled");
    assert.equal(w.boundaries("t-newturn")[0].status, "interrupted", "turn 1 ends cancelled on a2");
    assert.equal(promptsOn("a1").length, 1, "turn 1 tried a1 once");
    assert.equal(w.errors("t-newturn").filter((x) => !String(x.message).includes("quota")).length, 0,
      `turn 1 is not a pool failure: ${JSON.stringify(w.errors("t-newturn").map((x) => x.message))}`);
    if (arrival !== "queued") {
      assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [1, 1], "turn 1 tried a1, then a2");
      const a1Entry = readPoolState(dir).accounts.find((x) => x.label === "a1").entry;
      assert.ok((a1Entry.quotaCooldowns?.gemini ?? 0) > Date.now(), "a1 cools for Gemini");
      await recover();
      sendTurn2();
    }
    await waitFor(() => w.boundaries("t-newturn").length >= 2, 20_000, "turn 2 settled");
    const last = w.boundaries("t-newturn").at(-1);
    assert.equal(last.status, "completed",
      `turn 2 completes on the recovered a1 (${JSON.stringify(w.errors("t-newturn").at(-1)?.message ?? null)})`);
    if (arrival === "idle, owner cooled") {
      assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [2, 1], "turn 2 skipped the cooled a2 and ran on a1");
    } else {
      assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [2, 2], "turn 2 refused on a2, then ran on a1");
    }
    w.close();
  });
}

// The cycles ended by a disabled owner's terminal paths. A turn/steer on an
// idle session whose owner is disabled rotates (or, for a keepalive, skips)
// straight from the steer, without the new-turn reset of turn/start or the
// queue head; the steer opens its own cycle (§5 п. 1), and the terminal
// paths clear their cycle's labels as well, so the next steer starts clean.
// Turn 1 moves a1 -> a2 on quota and a2 cancels, leaving a1 and a2 in the
// cycle; a2 is then disabled. "honest refusal": a steer finds no sibling (a1
// still cools) and gets the honest AGY_ACCOUNT_DISABLED refusal
// (failOutDisabled); "keepalive": a keepalive steer is skipped with a
// warning (skipKeepaliveOnDisabled). a1's quota then comes back, and the
// next steer must move to a1 and complete.
for (const ending of ["honest refusal", "keepalive"]) {
  test(`ACP a cycle ended by the disabled owner's ${ending} leaves no rejected labels for the next steer`, async (t) => {
    const quotaMsg = "⚠ Individual quota reached. Resets in 20m0s.";
    const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2"], {
      strategy: "first",
      control: { modeByLabel: { a1: "quota-always", a2: "turn-cancelled" }, quotaMsg },
    });
    const w = spawnWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_AUTO_RETRY_MAX: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    const tid = "t-dis-end";
    const promptsOn = (home) =>
      readNdjson(transcript).filter((l) => l.method === "session/prompt" && l.home === home);
    const currentPtid = () =>
      w.messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid).at(-1)?.params.providerThreadId;
    const steer = (id, text) =>
      w.send({ jsonrpc: "2.0", id, method: "turn/steer",
        params: { threadId: tid, providerThreadId: currentPtid(), input: [{ type: "text", text, mentions: [] }],
          clientRequestId: creq(), expectedTurnId: "turn_x", options: fullOpts("gemini-4-neon") } });
    w.send({ jsonrpc: "2.0", id: 1, method: "thread/start",
      params: { threadId: tid, cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
    await waitFor(() => w.replies(1).length === 1, 15_000, `${tid} start`);
    w.send({ jsonrpc: "2.0", id: 2, method: "turn/start",
      params: { threadId: tid, providerThreadId: currentPtid(), input: [{ type: "text", text: "cycle one", mentions: [] }],
        clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
    await waitFor(() => w.boundaries(tid).length >= 1, 20_000, "turn 1 settled");
    assert.equal(w.boundaries(tid)[0].status, "interrupted", "turn 1 ends cancelled on a2");
    assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [1, 1], "turn 1 tried a1, then a2");

    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
    if (ending === "honest refusal") {
      steer(3, "steer while a1 cools");
      await waitFor(() => w.replies(3).length === 1, 15_000, "refused steer reply");
      assert.equal(w.replies(3)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED",
        `the steer gets the honest disabled refusal: ${JSON.stringify(w.replies(3)[0])}`);
    } else {
      steer(3, "[orchestrator:keepalive] warm");
      await waitFor(() => w.boundaries(tid).length >= 2, 15_000, "keepalive steer boundary");
      assert.ok(w.replies(3)[0]?.result !== undefined, "the keepalive steer is answered, not failed");
      assert.equal(w.boundaries(tid).at(-1).status, "completed", "the skipped keepalive completes");
      assert.ok(w.warnings(tid).some((x) => /pinned account is disabled/u.test(x.summary ?? "")),
        "the keepalive is skipped with the disabled warning");
    }
    assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [1, 1], "nothing was sent for the refused or skipped steer");

    // a1's quota comes back.
    mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
    writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, modeByLabel: {}, quotaMsg }));
    const before = w.boundaries(tid).length;
    steer(4, "steer after a1 recovered");
    await waitFor(() => w.replies(4).length === 1, 20_000, "steer after recovery answered");
    assert.equal(w.replies(4)[0].error, undefined,
      `the steer is not refused: ${JSON.stringify(w.replies(4)[0].error ?? null)}`);
    await waitFor(() => w.boundaries(tid).length > before, 20_000, "steer after recovery settled");
    assert.equal(w.boundaries(tid).at(-1).status, "completed", "the steer completes");
    assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [2, 1], "the steer moved off the disabled a2 and ran on a1");
    w.close();
  });
}

// A steer on an idle session is a new turn, so it opens a new rotation cycle
// (§5 п. 1). Turn 1 moves a1 -> a2 on quota and a2 cancels the turn: neither
// a completed turn nor a terminal pool failure, so the labels a1 and a2 stay
// in the finished cycle. a2 is then disabled and a1's quota comes back; the
// steer rotates off the disabled owner straight from turn/steer, and must
// find a1 rather than refuse with "no enabled account is available".
test("ACP a steer on an idle session starts a new cycle: rejected labels of the previous cycle do not carry over", async (t) => {
  const quotaMsg = "⚠ Individual quota reached. Resets in 20m0s.";
  const { dir, ws, fakeBin, transcript, fakeCtl, modelsByLabel } = setupAcpEnv(t, ["a1", "a2"], {
    strategy: "first",
    control: { modeByLabel: { a1: "quota-always", a2: "turn-cancelled" }, quotaMsg },
  });
  const w = spawnWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();
  const tid = "t-steer-cycle";
  const promptsOn = (home) =>
    readNdjson(transcript).filter((l) => l.method === "session/prompt" && l.home === home);
  const currentPtid = () =>
    w.messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid).at(-1)?.params.providerThreadId;
  w.send({ jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId: tid, cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(1).length === 1, 15_000, `${tid} start`);
  w.send({ jsonrpc: "2.0", id: 2, method: "turn/start",
    params: { threadId: tid, providerThreadId: currentPtid(), input: [{ type: "text", text: "cycle one", mentions: [] }],
      clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => w.boundaries(tid).length >= 1, 20_000, "turn 1 settled");
  assert.equal(w.boundaries(tid)[0].status, "interrupted", "turn 1 ends cancelled on a2");
  assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [1, 1], "turn 1 tried a1, then a2");

  // a2 is disabled and a1's quota comes back.
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  writeFileSync(fakeCtl, JSON.stringify({ modelsByLabel, modeByLabel: {}, quotaMsg }));

  w.send({ jsonrpc: "2.0", id: 3, method: "turn/steer",
    params: { threadId: tid, providerThreadId: currentPtid(), input: [{ type: "text", text: "steer on idle", mentions: [] }],
      clientRequestId: creq(), expectedTurnId: "turn_x", options: fullOpts("gemini-4-neon") } });
  await waitFor(() => w.replies(3).length === 1, 20_000, "steer answered");
  assert.equal(w.replies(3)[0].error, undefined,
    `the steer is not refused with AGY_ACCOUNT_DISABLED: ${JSON.stringify(w.replies(3)[0].error ?? null)}`);
  await waitFor(() => w.boundaries(tid).length >= 2, 20_000, "steer settled");
  assert.equal(w.boundaries(tid).at(-1).status, "completed", "the steer completes");
  assert.equal(w.errors(tid).filter((x) => /AGY_ACCOUNT_DISABLED|no enabled account/u.test(JSON.stringify(x))).length, 0,
    `no disabled refusal reaches the thread: ${JSON.stringify(w.errors(tid).map((x) => x.message))}`);
  assert.deepEqual(["a1", "a2"].map((l) => promptsOn(l).length), [2, 1], "the steer moved off the disabled a2 and ran on a1");
  w.close();
});

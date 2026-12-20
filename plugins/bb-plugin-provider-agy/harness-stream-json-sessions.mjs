import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mutatePoolState, readPoolState } from "./src/pool-state.ts";
import { readAccountsRouting } from "./src/pool-routing.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const bridgeUrl = new URL("./dist/host.js", import.meta.url).href;
let creqSeq = 0;
const creq = () => `creq_${"bbbbbbbbb"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;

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

function makeFakeStreamJsonBin(dir) {
  const script = join(dir, "fake-sj-bin.mjs");
  const wrapper = join(dir, "fake-sj-agy");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const txFile = process.env.SJ_FAKE_TRANSCRIPT;
const ctlFile = process.env.SJ_FAKE_CONTROL;
const homeLabel = basename(process.env.HOME || "") || "direct";
const convArgIdx = process.argv.indexOf("--conversation");
const convId = convArgIdx !== -1 ? process.argv[convArgIdx + 1] : "conv-" + homeLabel + "-" + process.pid;
const tx = (obj) => {
  if (txFile) appendFileSync(txFile, JSON.stringify({ home: homeLabel, argv: process.argv.slice(2), env: { HOME: process.env.HOME, HTTPS_PROXY: process.env.HTTPS_PROXY ?? null }, ...obj }) + "\\n");
};
const ctl = () => {
  if (!ctlFile || !existsSync(ctlFile)) return {};
  try { return JSON.parse(readFileSync(ctlFile, "utf8")); } catch { return {}; }
};

if (process.argv.includes("-p") && process.argv[process.argv.indexOf("-p") + 1] === "/usage") {
  const usageMap = ctl().usageByLabel ?? {};
  const payload = usageMap[homeLabel] !== undefined ? usageMap[homeLabel] : {};
  process.stdout.write(JSON.stringify(payload) + "\\n");
  process.exit(0);
}

tx({ event: "spawn", convId });
process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { model: "fake-model", cwd: process.cwd(), tools: [], permission_mode: "full" } }) + "\\n");

let stepIdx = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return; }
  const text = parsed?.message?.content ?? "";
  tx({ event: "user", content: text });
  if (text.includes("[[hold]]") || ctl().holdByLabel?.[homeLabel] === true) {
    const rel = ctl().releaseFile;
    while (rel && !existsSync(rel)) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  if (ctl().crashByLabel?.[homeLabel] === true) {
    // An ordinary crash: no result, no quota or eligibility text.
    process.stderr.write("panic: runtime error: invalid memory address\\n");
    process.exit(2);
  }
  const errText = ctl().errorOnce?.[homeLabel];
  if (errText) {
    process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "ERROR", response: null, num_turns: 1, error: errText } }) + "\\n");
    return;
  }
  const replyText = "ok:" + homeLabel + ":" + text.slice(0, 40);
  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: ++stepIdx,
      state: "DONE",
      step_type: "agent_response",
      text_delta: replyText,
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: replyText,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }) + "\\n");
});
`,
  );
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function setupSjEnv(t, labels, strategy = "first") {
  const dir = mkdtempSync(join(tmpdir(), "agy-sj-w2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = makeFakeStreamJsonBin(dir);
  const transcript = join(dir, "sj-transcript.ndjson");
  writeFileSync(transcript, "");
  const ctlFile = join(dir, "sj-control.json");
  writeFileSync(ctlFile, "{}\n");
  if (labels.length > 0) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
  }
  return { dir, ws, fakeBin, transcript, ctlFile };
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
        return {};
      }
    });
}

const fullOpts = (model = "gemini-4-neon") => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

function spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, extraEnv = {}) {
  const runner = join(dir, `sj-worker-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(bridgeUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dir)}, tempDir: ${JSON.stringify(dir)} });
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
  const proc = spawn(process.execPath, [runner], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      SJ_FAKE_TRANSCRIPT: transcript,
      SJ_FAKE_CONTROL: ctlFile,
      ...extraEnv,
    },
  });
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });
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
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const rateLimits = (tid) =>
    deltas(tid)
      .filter((d) => d.kind === "provider.rateLimits")
      .map((d) => d.rateLimits);
  const replaced = (tid) =>
    messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
  const identities = (tid) =>
    messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid);
  return {
    proc,
    messages,
    send,
    replies,
    deltas,
    boundaries,
    errors,
    rateLimits,
    replaced,
    identities,
    close: () => proc.kill("SIGTERM"),
  };
}

test("stream-json: ACK->stdin.write disabled barrier with sibling preserves FIFO without false handoff & updates routing stats once", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
  const releaseFile = join(dir, "release");
  writeFileSync(ctlFile, JSON.stringify({ releaseFile }));

  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, { AGY_ACCOUNTS: "1" });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-fifo", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  const oldPtid = w.replies(2)[0].result.providerThreadId;

  // Turn 1 runs and holds on releaseFile
  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "[[hold]] turn 1" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => readNdjson(transcript).some((l) => l.event === "user" && l.content.includes("[[hold]]")), 10_000, "turn 1 reached s1");

  // Turn 2 and Turn 3 arrive and get early ACK while turn 1 is still active on s1
  w.send({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "queued second exact" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  w.send({
    jsonrpc: "2.0",
    id: 5,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: oldPtid, input: [{ type: "text", text: "queued third exact" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.replies(4).length === 1 && w.replies(5).length === 1, 5_000, "early ACKs");

  // Disable s1 BEFORE releasing turn 1!
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
  writeFileSync(releaseFile, "go");

  // Turn 1 settles on s1, then queued turns 2 & 3 move cleanly onto s2 WITHOUT writing to old s1 child
  await waitFor(() => w.boundaries("t-fifo").length >= 3, 15_000, "all 3 turns settled");

  const s1Users = readNdjson(transcript).filter((l) => l.home === "s1" && l.event === "user").map((l) => l.content);
  const s2Users = readNdjson(transcript).filter((l) => l.home === "s2" && l.event === "user").map((l) => l.content);
  assert.equal(s1Users.length, 1, "disabled s1 never received queued turn 2 or 3");
  assert.deepEqual(s2Users, ["queued second exact", "queued third exact"], "FIFO preserved & NO false handoff on unsent turns");

  const rep = w.replaced("t-fifo");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].params.contextLost, true);

  const ids = w.identities("t-fifo");
  assert.equal(ids.length, 2, "old + new identity emitted");
  const newPtid = ids[1].params.providerThreadId;
  assert.notEqual(newPtid, oldPtid);
  const pins = JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations;
  assert.equal(pins[oldPtid], "s1", "old pin stays on s1");
  assert.equal(pins[newPtid], "s2", "new pin recorded on new identity");

  // Routing minuteCounts for s2 increased once per actual dispatch (2 dispatches on s2)
  const routing = readAccountsRouting(dir);
  const s2GeminiCounts = Object.values(routing.activity.s2?.gemini?.minuteCounts ?? {}).reduce((a, b) => a + b, 0);
  assert.equal(s2GeminiCounts, 2);

  // Without sibling: disable s2 too while idle -> next turn fails cleanly with AGY_ACCOUNT_DISABLED,
  // 1 failed boundary, settlesTurn: false, NO rateLimits, NO fallback, resume fails with data.code!
  mutatePoolState(dir, { kind: "setEnabled", label: "s2", enabled: false });
  const boundariesBefore4 = w.boundaries("t-fifo").length;
  w.send({
    jsonrpc: "2.0",
    id: 6,
    method: "turn/start",
    params: { threadId: "t-fifo", providerThreadId: newPtid, input: [{ type: "text", text: "turn 4 no sibling" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.boundaries("t-fifo").length >= 4, 10_000, "turn 4 failed");
  const lastErr = w.errors("t-fifo").at(-1);
  assert.equal(lastErr.errorInfo?.providerCode, "AGY_ACCOUNT_DISABLED");
  assert.equal(lastErr.settlesTurn, false);
  const turn4Boundaries = () => w.boundaries("t-fifo").slice(boundariesBefore4);
  assert.deepEqual(
    turn4Boundaries().map((b) => [b.providerTurnId, b.status]),
    [[lastErr.providerTurnId, "failed"]],
    "turn 4 settles with exactly one failed boundary",
  );
  assert.equal(w.rateLimits("t-fifo").length, 0, "no rateLimits snapshot on disabled");

  const pinsAfterFail = JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations;
  assert.equal(pinsAfterFail[newPtid], "s2", "pin preserved after disabled failure");

  w.send({
    jsonrpc: "2.0",
    id: 7,
    method: "thread/resume",
    params: { threadId: "t-res-disabled", cwd: ws, providerThreadId: newPtid, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(7).length === 1, 10_000, "resume error");
  assert.equal(w.replies(7)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
  assert.equal(turn4Boundaries().length, 1, "no second boundary for turn 4 arrives later");
  w.close();
});

test("stream-json: direct/relay empty pool + Claude->Gemini->Claude preserves 3p block", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, []);
  const directHome = join(dir, "direct-home");
  mkdirSync(directHome, { recursive: true });
  writeFileSync(
    ctlFile,
    JSON.stringify({
      errorOnce: {
        "direct-home": "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20m0s.",
      },
    }),
  );
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    HOME: directHome,
    AGY_ACCOUNTS: "1", // empty pool -> direct fallback
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-sj-dir", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" },
  });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  const ptidDir = w.replies(2)[0].result.providerThreadId;

  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-sj-dir", providerThreadId: ptidDir, input: [{ type: "text", text: "hit 3p" }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
  });
  await waitFor(() => w.boundaries("t-sj-dir").length >= 1, 10_000, "3p fail");
  const rl1 = w.rateLimits("t-sj-dir").at(-1);
  assert.equal(rl1.status, "blocked");
  assert.equal(rl1.windows.find((x) => x.providerKey === "3p").status, "blocked");

  // Clear fake control error and run Gemini turn -> succeeds and leaves 3p window blocked
  writeFileSync(ctlFile, "{}");
  w.send({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: { threadId: "t-sj-dir", providerThreadId: ptidDir, input: [{ type: "text", text: "switch to gemini" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") },
  });
  await waitFor(() => w.boundaries("t-sj-dir").length >= 2, 10_000, "gemini completed");
  assert.equal(w.boundaries("t-sj-dir").at(-1).status, "completed");
  const rl2 = w.rateLimits("t-sj-dir").at(-1);
  assert.equal(rl2.status, "allowed");
  assert.equal(rl2.windows.find((x) => x.providerKey === "3p").status, "blocked");
  assert.deepEqual(
    Object.fromEntries(rl2.windows.map((x) => [x.providerKey, x.label])),
    { gemini: "Gemini quota", "3p": "Claude / GPT (3P) quota" },
    "window labels",
  );

  // Back to Claude before the reset: the switch publishes the still-active
  // 3P block before the turn runs, and agy refuses the turn again.
  writeFileSync(
    ctlFile,
    JSON.stringify({
      errorOnce: {
        "direct-home": "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 20m0s.",
      },
    }),
  );
  const deltasBefore = w.deltas("t-sj-dir").length;
  w.send({
    jsonrpc: "2.0",
    id: 5,
    method: "turn/start",
    params: { threadId: "t-sj-dir", providerThreadId: ptidDir, input: [{ type: "text", text: "back to claude" }], clientRequestId: creq(), options: fullOpts("claude-opus-5-5") },
  });
  await waitFor(() => w.boundaries("t-sj-dir").length >= 3, 10_000, "claude settled");
  assert.equal(w.boundaries("t-sj-dir").at(-1).status, "failed", "Claude is refused before the reset");
  const fresh = w.deltas("t-sj-dir").slice(deltasBefore);
  const openAt = fresh.findIndex((d) => d.kind === "turn.open");
  assert.ok(openAt >= 0, "the Claude turn opens");
  const switchView = fresh
    .slice(0, openAt)
    .find((d) => d.kind === "provider.rateLimits")?.rateLimits;
  assert.ok(switchView !== undefined, "the switch back to Claude publishes a view before the turn opens");
  assert.equal(switchView.status, "blocked", "the Claude view is blocked");
  assert.equal(switchView.windows.find((x) => x.providerKey === "3p").status, "blocked", "the 3P block held");
  assert.equal(switchView.windows.find((x) => x.providerKey === "gemini").status, "allowed");
  const rl3 = await waitFor(
    () => w.rateLimits("t-sj-dir").length > 0 && w.rateLimits("t-sj-dir").at(-1).status === "blocked",
    10_000,
    "claude refusal view",
  ).then(() => w.rateLimits("t-sj-dir").at(-1));
  assert.equal(rl3.windows.find((x) => x.providerKey === "3p").status, "blocked");
  w.close();
});

test("stream-json: thread/start applies the model catalog layer; thread/resume with a pin checks the owner by the session model's group", async (t) => {
  const { markAccountQuotaCooldown, loadLedger, saveLedger } = await import("./src/accounts.ts");
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
  const now = Date.now();
  // s1 is first by position but its catalog confirms it lacks pro-x; s2 offers it.
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({
    accounts: {
      s1: { raw: [{ id: "claude-opus-5-5", displayName: "Opus" }], families: ["claude-opus-5-5"], unsupported: {}, atMs: now },
      s2: { raw: [{ id: "claude-opus-5-5", displayName: "Opus" }, { id: "pro-x", displayName: "Pro X" }],
        families: ["claude-opus-5-5", "pro-x"], unsupported: {}, atMs: now },
    },
  }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, { AGY_ACCOUNTS: "1", AGY_QUOTA_PROBE: "0" });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  const homeOfTurn = (text) => readNdjson(transcript).find((l) => l.event === "user" && l.content === text)?.home;
  const turn = async (id, tid, ptid, text, model) => {
    w.send({
      jsonrpc: "2.0", id, method: "turn/start",
      params: { threadId: tid, providerThreadId: ptid, input: [{ type: "text", text }], clientRequestId: creq(), options: fullOpts(model) },
    });
    await waitFor(() => homeOfTurn(text) !== undefined, 10_000, `turn ${text}`);
    return homeOfTurn(text);
  };

  // (1) thread/start picks through the catalog layer: s2, not the first-by-position s1.
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-cat", cwd: ws, options: fullOpts("pro-x"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start pro-x");
  assert.equal(await turn(3, "t-cat", w.replies(2)[0].result.providerThreadId, "catalog turn", "pro-x"), "s2",
    "the catalog layer excludes s1 for pro-x");

  // (2) a Claude conversation pinned to s1; s1 then cools for Gemini only.
  w.send({ jsonrpc: "2.0", id: 4, method: "thread/start", params: { threadId: "t-pin", cwd: ws, options: fullOpts("claude-opus-5-5"), instructionMode: "append" } });
  await waitFor(() => w.replies(4).length === 1, 10_000, "start claude");
  const pinned = w.replies(4)[0].result.providerThreadId;
  assert.equal(await turn(5, "t-pin", pinned, "pin turn", "claude-opus-5-5"), "s1");
  await waitFor(() => JSON.parse(readFileSync(join(dir, "conversations-state.json"), "utf8")).conversations?.[pinned] === "s1",
    5_000, "pin on s1");
  await waitFor(() => w.boundaries("t-pin").length >= 1, 10_000, "pin turn settled");
  const ledger = loadLedger(dir);
  markAccountQuotaCooldown(ledger, "s1", Date.now() + 3_600_000, "⚠ Individual quota reached. Resets in 1h.", "gemini-4-neon");
  saveLedger(dir, ledger);
  assert.ok((loadLedger(dir).accounts.s1.quotaCooldowns?.gemini ?? 0) > Date.now(), "s1 cools for Gemini");
  assert.equal(loadLedger(dir).accounts.s1.quotaCooldowns?.["3p"] ?? 0, 0, "3P stays free");
  // Resume with the Claude model: the owner is free for 3P, so the conversation stays on s1
  // (main checked the owner before the session model was set — by the default group — and moved it).
  w.send({ jsonrpc: "2.0", id: 6, method: "thread/resume",
    params: { threadId: "t-pin-res", cwd: ws, providerThreadId: pinned, options: fullOpts("claude-opus-5-5"), instructionMode: "append" } });
  await waitFor(() => w.replies(6).length === 1, 10_000, "resume");
  assert.equal(w.replies(6)[0].error, undefined);
  assert.equal(w.replaced("t-pin-res").length, 0, "no move on resume");
  const resumed = w.replies(6)[0].result.providerThreadId ?? pinned;
  assert.equal(await turn(7, "t-pin-res", resumed, "resumed turn", "claude-opus-5-5"), "s1", "the resumed Claude turn runs on the owner");
  w.close();
});

// As main's childEnvOverlay: a child the pool cannot place on a free
// account never lands on the bridge's own HOME while the pool has accounts.
// (1) thread/start with every account disabled and the relay configured runs
// the child through the relay (cliproxy-home); (2) thread/resume of a
// conversation without a pin on a fully cooled pool runs it on the account
// whose window opens first (the old pickAccount fallback).
test("stream-json: a child the pool cannot place goes through the relay, and an unpinned resume on a cooled pool runs on the nearest opening", async (t) => {
  const { loadLedger, markAccountQuotaCooldown, saveLedger } = await import("./src/accounts.ts");
  // (1) every account disabled, relay on.
  {
    const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
    mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: "s2", enabled: false });
    const directHome = join(dir, "direct-home");
    mkdirSync(directHome, { recursive: true });
    const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
      HOME: directHome,
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_CLIPROXY: "1",
      AGY_CLIPROXY_URL: "http://127.0.0.1:9",
      AGY_CLIPROXY_API_KEY: "relay-test-key",
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 5_000, "init");
    w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-relay", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
    await waitFor(() => w.replies(2).length === 1, 10_000, "start");
    assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
    const spawns = readNdjson(transcript).filter((l) => l.event === "spawn");
    assert.deepEqual(spawns.map((l) => l.home), ["cliproxy-home"], "the child runs through the relay, not the bridge's HOME");
    w.close();
  }
  // (2) unpinned resume, every account cooling for the model's group.
  {
    const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["s1", "s2"], "first");
    const now = Date.now();
    const ledger = loadLedger(dir);
    markAccountQuotaCooldown(ledger, "s1", now + 7_200_000, "⚠ Individual quota reached. Resets in 2h.", "gemini-4-neon");
    markAccountQuotaCooldown(ledger, "s2", now + 3_600_000, "⚠ Individual quota reached. Resets in 1h.", "gemini-4-neon");
    saveLedger(dir, ledger);
    const directHome = join(dir, "direct-home");
    mkdirSync(directHome, { recursive: true });
    const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
      HOME: directHome,
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 5_000, "init");
    w.send({ jsonrpc: "2.0", id: 2, method: "thread/resume",
      params: { threadId: "t-unpinned", cwd: ws, providerThreadId: "conv-unpinned", options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
    await waitFor(() => w.replies(2).length === 1, 10_000, "resume");
    assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
    const spawns = readNdjson(transcript).filter((l) => l.event === "spawn");
    assert.deepEqual(spawns.map((l) => l.home), ["s2"], "the resumed child runs on s2, whose window opens first");
    assert.equal(spawns[0].convId, "conv-unpinned", "the conversation itself is resumed");
    w.close();
  }
});

// §5 п.1: the labels rejected in one turn's rotation cycle exclude themselves for
// that cycle only. Turn 1 walks a1 -> a2 -> a3, every one refuses on quota,
// and the turn fails; a2's quota then comes back. Turn 2 must move to a2, as
// in main, which kept no rejected list across turns.
test("stream-json: after an exhausted rotation cycle a recovered sibling is a candidate again for the next turn", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["a1", "a2", "a3"], "first");
  const quota = "⚠ Individual quota reached. Resets in 20m0s.";
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a1: quota, a2: quota, a3: quota } }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-cycle", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  const ptid = w.replies(2)[0].result.providerThreadId;
  const usersOn = (home) => readNdjson(transcript).filter((l) => l.event === "user" && l.home === home);

  w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
    params: { threadId: "t-cycle", providerThreadId: ptid, input: [{ type: "text", text: "cycle one" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => usersOn("a3").length === 1 && w.boundaries("t-cycle").length >= 3, 15_000, "turn 1 walked a1, a2, a3");
  await sleep(1_500);
  assert.deepEqual(["a1", "a2", "a3"].map((l) => usersOn(l).length), [1, 1, 1], "one attempt per account");
  assert.ok(w.boundaries("t-cycle").every((b) => b.status === "failed"), "turn 1 failed on every account");
  const st = loadLedgerAccounts(dir);
  for (const label of ["a1", "a2", "a3"]) {
    assert.ok((st[label]?.quotaCooldowns?.gemini ?? 0) > Date.now(), `${label} cools for Gemini`);
  }

  // a2's quota comes back.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a2", group: "all" });
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a1: quota, a3: quota } }));
  const boundariesBefore = w.boundaries("t-cycle").length;
  w.send({ jsonrpc: "2.0", id: 4, method: "turn/start",
    params: { threadId: "t-cycle", providerThreadId: ptid, input: [{ type: "text", text: "cycle two" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(
    () => w.boundaries("t-cycle").slice(boundariesBefore).some((b) => b.status === "completed"),
    15_000,
    "turn 2 completed on the recovered a2",
  );
  assert.equal(usersOn("a2").length, 2, "turn 2 ran on a2");
  assert.equal(w.boundaries("t-cycle").at(-1).status, "completed");
  w.close();
});

// §5 п.1, the terminal reset on its own: a user turn that lands behind a running
// rotation cycle does not start a cycle of its own, so only the end of that
// cycle can clear the rejected labels. Turn 1 walks a1 -> a2 -> a3 on quota;
// while a3 still runs it, turn 2 arrives and a2's quota comes back. a3
// refuses turn 1 too and the cycle fails for good. Turn 2, refused on a3,
// must still move to the recovered a2.
test("stream-json: a turn queued behind an exhausted rotation cycle sees a recovered sibling once that cycle fails", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["a1", "a2", "a3"], "first");
  const quota = "⚠ Individual quota reached. Resets in 20m0s.";
  const releaseFile = join(dir, "release");
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a1: quota, a2: quota, a3: quota }, holdByLabel: { a3: true }, releaseFile }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-behind", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
  const ptid = w.replies(2)[0].result.providerThreadId;
  const usersOn = (home, text) =>
    readNdjson(transcript).filter((l) => l.event === "user" && l.home === home && (text === undefined || l.content.includes(text)));

  w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
    params: { threadId: "t-behind", providerThreadId: ptid, input: [{ type: "text", text: "cycle one" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => usersOn("a3", "cycle one").length === 1, 15_000, "turn 1 reached a3");
  assert.deepEqual(["a1", "a2"].map((l) => usersOn(l, "cycle one").length), [1, 1], "turn 1 tried a1 and a2 first");

  // Turn 2 lands behind turn 1, which still runs on a3; a2's quota comes back.
  w.send({ jsonrpc: "2.0", id: 4, method: "turn/start",
    params: { threadId: "t-behind", providerThreadId: ptid, input: [{ type: "text", text: "cycle two" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => w.replies(4).length === 1, 5_000, "turn 2 accepted");
  mutatePoolState(dir, { kind: "clearCooldown", label: "a2", group: "all" });
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a1: quota, a3: quota }, releaseFile }));
  writeFileSync(releaseFile, "1");

  await waitFor(
    () => w.boundaries("t-behind").some((b) => b.status === "completed"),
    15_000,
    "turn 2 completed on the recovered a2",
  );
  assert.equal(usersOn("a1", "cycle one").length + usersOn("a2", "cycle one").length + usersOn("a3", "cycle one").length, 3,
    "turn 1 ran once per account and was not retried");
  assert.equal(usersOn("a2", "cycle two").length, 1, "turn 2 ran on a2");
  assert.equal(usersOn("a1", "cycle two").length, 0, "turn 2 never went back to the cooling a1");
  w.close();
});

// §5 п.1, the new-turn reset on its own: a rotation cycle that ends in an
// ordinary crash of the child (no quota or eligibility text) is a session
// failure, not an account retry, so nothing clears the rejected labels
// there. Turn 1 moves a1 -> a2 on quota and a2 crashes; a1's quota then
// comes back and a2 starts refusing. Turn 2 arrives on an idle session, so
// it starts its own cycle: a1 is a candidate again and the turn completes.
test("stream-json: a new user turn starts its own rotation cycle after a cycle that ended in a crash", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["a1", "a2"], "first");
  const quota = "⚠ Individual quota reached. Resets in 20m0s.";
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a1: quota }, crashByLabel: { a2: true } }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-crash", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
  const ptid = w.replies(2)[0].result.providerThreadId;
  const usersOn = (home, text) =>
    readNdjson(transcript).filter((l) => l.event === "user" && l.home === home && (text === undefined || l.content.includes(text)));

  w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
    params: { threadId: "t-crash", providerThreadId: ptid, input: [{ type: "text", text: "cycle one" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => usersOn("a2", "cycle one").length === 1 && w.boundaries("t-crash").length >= 2, 15_000, "turn 1 walked a1, a2");
  await sleep(500);
  assert.ok(w.boundaries("t-crash").every((b) => b.status === "failed"), "turn 1 failed on both accounts");
  assert.ok(w.errors("t-crash").some((e) => String(e.message).includes("panic")),
    `turn 1 ends on a2's crash: ${JSON.stringify(w.errors("t-crash").map((e) => e.message))}`);
  assert.ok((loadLedgerAccounts(dir).a1?.quotaCooldowns?.gemini ?? 0) > Date.now(), "a1 cools for Gemini");

  // a1's quota comes back; a2 now refuses on quota.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  writeFileSync(ctlFile, JSON.stringify({ errorOnce: { a2: quota } }));
  const boundariesBefore = w.boundaries("t-crash").length;
  w.send({ jsonrpc: "2.0", id: 4, method: "turn/start",
    params: { threadId: "t-crash", providerThreadId: ptid, input: [{ type: "text", text: "cycle two" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(
    () => w.boundaries("t-crash").slice(boundariesBefore).some((b) => b.status === "completed"),
    15_000,
    "turn 2 completed on the recovered a1",
  );
  assert.equal(usersOn("a2", "cycle two").length, 1, "turn 2 was refused on a2");
  assert.equal(usersOn("a1", "cycle two").length, 1, "turn 2 then ran on a1");
  w.close();
});

/** Hold the pool lock (BEGIN IMMEDIATE) from another process until released. */
async function holdPoolLock(t, dir) {
  const ready = join(dir, "lock.ready");
  const hold = join(dir, "lock.hold");
  const script = join(dir, "lock-holder.mjs");
  writeFileSync(hold, "1");
  writeFileSync(
    script,
    `
import { DatabaseSync } from "node:sqlite";
import { existsSync, writeFileSync } from "node:fs";
const db = new DatabaseSync(${JSON.stringify(join(dir, "accounts-state.lock.sqlite"))});
db.exec("PRAGMA busy_timeout = 5000");
db.exec("BEGIN IMMEDIATE");
writeFileSync(${JSON.stringify(ready)}, "1");
while (existsSync(${JSON.stringify(hold)})) await new Promise((r) => setTimeout(r, 5));
db.exec("COMMIT");
db.close();
`,
  );
  const proc = spawn(process.execPath, [script], { stdio: "ignore" });
  const closed = new Promise((r) => proc.once("close", r));
  const release = () => {
    try { unlinkSync(hold); } catch {}
  };
  t.after(async () => {
    release();
    await closed;
  });
  await waitFor(() => existsSync(ready), 10_000, "pool lock held");
  return { release, closed };
}

/** Pids of running (non-zombie) processes whose command line mentions `needle` (Linux /proc). */
function runningWithCmdline(needle) {
  const pids = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${name}/cmdline`, "utf8").includes(needle)) continue;
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      if (!stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) pids.push(Number(name));
    } catch {}
  }
  return pids;
}

// A pool transaction that fails (BUSY) while the bridge handles agy's output
// runs outside any request handler. It fails the session instead of taking
// the bridge worker down, and the child is stopped as the stall sweep stops
// it: agy does not go on with a turn the bridge has already failed. The next
// turn rebuilds the conversation on a free pool.
test("stream-json: agy output handling that fails on a busy pool fails the session, stops the child and leaves the bridge running", async (t) => {
  const { dir, ws, fakeBin, transcript, ctlFile } = setupSjEnv(t, ["a1"], "first");
  const releaseFile = join(dir, "release");
  writeFileSync(ctlFile, JSON.stringify({ releaseFile }));
  const w = spawnSjWorker(t, dir, ws, fakeBin, transcript, ctlFile, {
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_AUTO_RETRY_MAX: "0",
  });
  w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => w.replies(1).length === 1, 5_000, "init");
  w.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "t-busy-output", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" } });
  await waitFor(() => w.replies(2).length === 1, 10_000, "start");
  assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
  const ptid = w.replies(2)[0].result.providerThreadId;
  const usersOn = (text) => readNdjson(transcript).filter((l) => l.event === "user" && l.home === "a1" && l.content.includes(text));
  const children = () => runningWithCmdline(join(dir, "fake-sj-bin.mjs"));
  const bridgeErrors = () =>
    w.errors("t-busy-output").filter((e) => /agy bridge failed while handling agy output: /.test(String(e.message)));

  // Turn 1 holds in agy; a writer takes the pool lock before agy answers,
  // so the ledger write after its result fails BUSY.
  w.send({ jsonrpc: "2.0", id: 3, method: "turn/start",
    params: { threadId: "t-busy-output", providerThreadId: ptid, input: [{ type: "text", text: "[[hold]] first" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(() => usersOn("first").length === 1, 15_000, "turn 1 reached agy");
  assert.equal(children().length, 1, "one agy child runs the turn");
  const lock = await holdPoolLock(t, dir);
  writeFileSync(releaseFile, "1");
  await waitFor(() => bridgeErrors().length > 0 || w.proc.exitCode !== null, 15_000, "the session fails (or the bridge exits)");
  lock.release();
  await lock.closed;
  assert.equal(w.proc.exitCode, null, "the bridge process is alive");
  assert.equal(bridgeErrors().length, 1, `the thread gets the error once: ${JSON.stringify(w.errors("t-busy-output").map((e) => e.message))}`);
  await waitFor(() => children().length === 0, 10_000, "the agy child of the failed session is stopped");

  // The bridge keeps serving on a free pool: the next turn rebuilds the
  // conversation and completes.
  const completedBefore = w.boundaries("t-busy-output").filter((b) => b.status === "completed").length;
  w.send({ jsonrpc: "2.0", id: 4, method: "turn/start",
    params: { threadId: "t-busy-output", providerThreadId: ptid, input: [{ type: "text", text: "second" }], clientRequestId: creq(), options: fullOpts("gemini-4-neon") } });
  await waitFor(
    () => w.boundaries("t-busy-output").filter((b) => b.status === "completed").length > completedBefore,
    15_000,
    "turn 2 completes",
  );
  assert.equal(usersOn("second").length, 1, "turn 2 ran on a1");
  w.close();
});

function loadLedgerAccounts(dir) {
  return Object.fromEntries(readPoolState(dir).accounts.map((a) => [a.label, a.entry]));
}

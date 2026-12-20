import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  if (text.includes("[[hold]]")) {
    const rel = ctl().releaseFile;
    while (rel && !existsSync(rel)) {
      await new Promise((r) => setTimeout(r, 20));
    }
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

function setupSjEnv(t, labels) {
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
  const boundaryAt = fresh.findIndex((d) => d.kind === "turn.boundary");
  const switchView = fresh
    .slice(0, boundaryAt)
    .find((d) => d.kind === "provider.rateLimits")?.rateLimits;
  assert.ok(switchView !== undefined, "the switch back to Claude publishes a view before the turn settles");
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

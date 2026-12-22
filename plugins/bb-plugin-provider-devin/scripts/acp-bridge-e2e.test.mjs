// scripts/acp-bridge-e2e.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import readline from "node:readline";

const workerEntryPath = resolve(
  import.meta.dirname,
  "../node_modules/@get-bb/plugin-sdk/dist/provider-bridge-worker-entry.mjs"
);
const hostModulePath = resolve(import.meta.dirname, "../host.ts");

class BridgeTestHarness {
  constructor(testDir, fakeAgentScript, envOverrides = {}) {
    this.testDir = testDir;
    this.fakeAgentPath = join(testDir, "fake-devin.mjs");
    writeFileSync(this.fakeAgentPath, fakeAgentScript, { mode: 0o755 });

    this.stateDir = join(testDir, "state");
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });

    this.requestId = 1;
    this.pendingRequests = new Map();
    this.receivedLines = [];
    this.receivedDeltas = [];
    this.receivedNotifications = [];

    this.env = {
      ...process.env,
      BB_DEVIN_BIN: this.fakeAgentPath,
      BB_DEVIN_STATE_DIR: this.stateDir,
      BB_DEVIN_LLM_IDLE_MS: "120",
      BB_DEVIN_CANCEL_GRACE_MS: "80",
      BB_DEVIN_OPEN_WORK_MAX_MS: "200",
      ...envOverrides,
    };
    if ("BB_DEVIN_BIN" in envOverrides && envOverrides.BB_DEVIN_BIN === undefined) {
      delete this.env.BB_DEVIN_BIN;
    }
    if ("BB_DEVIN_MAX_TOTAL_TURN_RECYCLES" in envOverrides && envOverrides.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES === undefined) {
      delete this.env.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES;
    }

    this.process = spawn("node", ["--experimental-strip-types", workerEntryPath, hostModulePath, "acp-devin", testDir], {
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.rl = readline.createInterface({ input: this.process.stdout, terminal: false });
    this.rl.on("line", (line) => {
      this.receivedLines.push(line);
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pendingRequests.get(msg.id);
          this.pendingRequests.delete(msg.id);
          if (msg.error) {
            rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            res(msg.result);
          }
        }
        if (msg.method) {
          this.receivedNotifications.push(msg);
          if (msg.method === "thread/delta" && Array.isArray(msg.params?.deltas)) {
            this.receivedDeltas.push(...msg.params.deltas);
          }
        }
      } catch {}
    });

    this.process.stderr.on("data", () => {});
  }

  send(method, params) {
    const id = this.requestId++;
    return new Promise((res, rej) => {
      this.pendingRequests.set(id, { resolve: res, reject: rej });
      this.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  configureSkills(roots = [{ id: "root-1", path: this.testDir, skills: [{ name: "test-skill", description: "Test skill" }] }]) {
    return this.send("skills/configure", { roots });
  }

  startThread(threadId = "thr_test1", permissionMode = "accept-edits", command = this.fakeAgentPath, instructions = undefined) {
    const isFull = permissionMode === "full";
    return this.send("thread/start", {
      threadId,
      cwd: this.testDir,
      instructionMode: "replace",
      ...(instructions !== undefined ? { instructions } : {}),
      options: {
        permissionMode,
        permissionScope: isFull ? "full" : "workspace",
        approvalReviewer: isFull ? null : "user",
        permissionEscalation: isFull ? null : "ask",
        providerOptions: {
          acpDialect: "devin",
          acpLaunchSpec: {
            displayName: "Devin",
            command,
            args: [],
            env: {},
          },
        },
      },
    });
  }

  resumeThread(threadId = "thr_test1", providerThreadId = "sess-1", permissionMode = "accept-edits", command = this.fakeAgentPath, extraOptions = {}) {
    const isFull = permissionMode === "full";
    const { providerOptions, ...restExtra } = extraOptions;
    return this.send("thread/resume", {
      threadId,
      providerThreadId,
      cwd: this.testDir,
      instructionMode: "replace",
      options: {
        permissionMode,
        permissionScope: isFull ? "full" : "workspace",
        approvalReviewer: isFull ? null : "user",
        permissionEscalation: isFull ? null : "ask",
        ...restExtra,
        providerOptions: {
          acpDialect: "devin",
          acpLaunchSpec: {
            displayName: "Devin",
            command,
            args: [],
            env: {},
          },
          ...(extraOptions.model ? { acpModelSelection: { kind: "native" } } : {}),
          ...providerOptions,
        },
      },
    });
  }

  startTurn(threadId = "thr_test1", text = "hello", clientRequestId = "creq_23456789ab", permissionMode = "accept-edits", command = this.fakeAgentPath) {
    const isFull = permissionMode === "full";
    return this.send("turn/start", {
      threadId,
      providerThreadId: "sess-1",
      clientRequestId,
      input: [{ type: "text", text }],
      options: {
        permissionMode,
        permissionScope: isFull ? "full" : "workspace",
        approvalReviewer: isFull ? null : "user",
        permissionEscalation: isFull ? null : "ask",
        providerOptions: {
          acpDialect: "devin",
          acpLaunchSpec: {
            displayName: "Devin",
            command,
            args: [],
            env: {},
          },
        },
      },
    });
  }

  steerTurn(threadId = "thr_test1", text = "steer", clientRequestId = "creq_3456789abc", permissionMode = "accept-edits", command = this.fakeAgentPath) {
    return this.send("turn/steer", {
      threadId,
      providerThreadId: "sess-1",
      expectedTurnId: "turn-1",
      clientRequestId,
      input: [{ type: "text", text }],
      options: {
        permissionMode,
        permissionScope: "workspace",
        approvalReviewer: "user",
        permissionEscalation: "ask",
        providerOptions: {
          acpDialect: "devin",
          acpLaunchSpec: {
            displayName: "Devin",
            command,
            args: [],
            env: {},
          },
        },
      },
    });
  }

  stopThread(threadId = "thr_test1", providerThreadId = "sess-1", intent = "interrupt") {
    return this.send("thread/stop", {
      threadId,
      providerThreadId,
      intent,
      activeTurnId: null,
    });
  }

  async waitForDelta(predicate, timeoutMs = 15000) {
    const effectiveTimeoutMs = Math.max(timeoutMs, 15000);
    const deadline = Date.now() + effectiveTimeoutMs;
    while (Date.now() < deadline) {
      const match = this.receivedDeltas.find(predicate);
      if (match) return match;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timeout waiting for delta matching predicate after ${effectiveTimeoutMs}ms`);
  }

  async waitForNotification(predicate, timeoutMs = 15000) {
    const effectiveTimeoutMs = Math.max(timeoutMs, 15000);
    const deadline = Date.now() + effectiveTimeoutMs;
    while (Date.now() < deadline) {
      const match = this.receivedNotifications.find(predicate);
      if (match) return match;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timeout waiting for notification matching predicate after ${effectiveTimeoutMs}ms`);
  }

  async cleanup() {
    this.process.kill();
    try {
      rmSync(this.testDir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 50));
      try {
        rmSync(this.testDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// -------------------------------------------------------------------------------------
// Scenario 1: Long open tool_call longer than BB_DEVIN_LLM_IDLE_MS succeeds without devinIdleTimer
// -------------------------------------------------------------------------------------
test("1. long open tool_call longer than BB_DEVIN_LLM_IDLE_MS succeeds without devinIdleTimer", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-1-"));
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "call_1", title: "Running build", status: "pending" } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 180);
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_OPEN_WORK_MAX_MS: "500",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "build");
    const boundary = await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed");
    assert.ok(boundary);
    assert.ok(harness.receivedDeltas.some((d) => d.kind === "item.textDelta" && d.text === "done"));
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 2: Hanging open tool_call triggers BB_DEVIN_OPEN_WORK_MAX_MS
// -------------------------------------------------------------------------------------
test("2. hanging open tool_call triggers BB_DEVIN_OPEN_WORK_MAX_MS", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-2-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "call_2", status: "failed" } } });
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "call_2", title: "Hanging tool", status: "pending" } } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered after open work watchdog" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_OPEN_WORK_MAX_MS: "150",
    BB_DEVIN_CANCEL_GRACE_MS: "100",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "run tool");
    const delta = await harness.waitForDelta(
      (d) => d.kind === "item.textDelta" && d.text === "recovered after open work watchdog",
      3000
    );
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 3: Hanging session/prompt with queued soft notice followed by hard steer:
// executes hard steer first without duplicate input.accepted, then soft notice
// -------------------------------------------------------------------------------------
test("3. hanging prompt with soft notice and hard steer executes hard steer first", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-3-"));
  const attemptFile = join(tmp, "attempt.txt");
  const logFile = join(tmp, "prompts.log");

  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
const logFile = "${logFile}";
let lastPromptId = null;
let cancelCount = 0;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    cancelCount++;
    if (cancelCount >= 2 && lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    const text = (msg.params.prompt || []).map(b => b.text || "").join("");
    fs.appendFileSync(logFile, text + "\\n---\\n");

    if (count === 1) {
      // First attempt hangs until watchdog cancel
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply to: " + text } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "140",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "original input", "creq_23456789aa");
    await harness.steerTurn("thr_test1", "[bb system] notice", "creq_23456789ab");
    await harness.steerTurn("thr_test1", "urgent hard steer", "creq_23456789ac");

    await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("reply to: urgent hard steer"), 3000);
    await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("reply to: [bb system] notice"), 3000);

    const acceptedCount = harness.receivedDeltas.filter(
      (d) => d.kind === "input.accepted" && d.clientRequestId === "creq_23456789aa"
    ).length;
    assert.equal(acceptedCount, 1);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 4: Agent returns stopReason: cancelled on session/cancel -> recovery runs
// -------------------------------------------------------------------------------------
test("4. watchdog session/cancel with stopReason: cancelled recovers cleanly", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-4-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed" } } });
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang until cancel
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "recovered", 3000);
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 5: Agent ignores cancel, sends tool_call_update completed and hangs:
// devinGraceTimer restarts, kills process, and recovers via Step 1
// -------------------------------------------------------------------------------------
test("5. ignored cancel with tool_call_update completed restarts grace timer and kills", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-5-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    // Ignore cancel, send completed tool call, and hang
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } } });
  } else if (msg.method === "session/prompt") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "rebuilt after grace kill" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "rebuilt after grace kill", 3000);
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 6: Process crash during devinGraceTimer does not emit false error or session.reset
// -------------------------------------------------------------------------------------
test("6. crash during grace timer does not emit false error and recovers cleanly", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-6-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    // Crash spontaneously during grace
    setTimeout(() => { process.exit(1); }, 20);
  } else if (msg.method === "session/prompt") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "rebuilt after crash" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "150",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "rebuilt after crash", 3000);
    assert.ok(delta);

    // Verify no unexpected session.reset was emitted during recovery
    const resets = harness.receivedDeltas.filter((d) => d.kind === "session.reset");
    assert.equal(resets.length, 1);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 7: session/load with 2 user_message_chunk chunks sends [bb recovery]
// -------------------------------------------------------------------------------------
test("7. session/load with replayed chunks sends bb recovery notice without TypeError", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-7-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load" || msg.method === "session/resume") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "my test " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "prompt" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 100 } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "cancelled" } } });
  } else if (msg.method === "session/prompt") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang until cancel and grace kill
    } else {
      const receivedPromptText = (msg.params.prompt || []).map(b => b.text || "").join("");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered: " + receivedPromptText } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.configureSkills();
    await harness.startThread();
    await harness.startTurn("thr_test1", "my test prompt");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("Предыдущий ответ прервался"), 3500);
    assert.ok(delta);
    assert.ok(delta.text.includes("[bb recovery]"));
    assert.ok(!delta.text.includes("my test prompt"), "original prompt must not be resent when recovery notice matches");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 8: Process spawn failure during recovery emits single error and drops queue
// -------------------------------------------------------------------------------------
test("8. spawn failure during recovery emits single error without loop", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-8-"));
  const spawnCountFile = join(tmp, "spawns.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const spawnCountFile = ${JSON.stringify(spawnCountFile)};
let count = 0;
try {
  count = parseInt(fs.readFileSync(spawnCountFile, "utf8").trim() || "0", 10);
} catch {}
count += 1;
fs.writeFileSync(spawnCountFile, String(count));

if (count > 1) {
  // Fail spawn/startup on recovery attempt
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const err = await harness.waitForNotification((n) => n.method === "error", 3000);
    assert.ok(err);
    const totalSpawns = parseInt(readFileSync(spawnCountFile, "utf8").trim(), 10);
    assert.equal(totalSpawns, 2, "exactly 2 spawn attempts: initial spawn and exactly 1 failed recovery spawn");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 9: Consecutive stalls transition to Step 2 (wedged-sessions.json + session/new)
// -------------------------------------------------------------------------------------
test("9. consecutive stalls write to wedged-sessions.json and activate Step 2", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-9-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    const sessId = count >= 2 ? "sess-2" : "sess-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sessId, configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count <= 2) {
      // First two prompts stall and trigger watchdog cancel
    } else {
      // Third attempt (on Step 2 fresh session) succeeds
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step 2 success" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "step 2 success", 4000);
    assert.ok(delta);

    const wedgedFile = join(tmp, "state", "wedged-sessions.json");
    assert.ok(existsSync(wedgedFile));
    const wedged = JSON.parse(readFileSync(wedgedFile, "utf8"));
    assert.ok(Array.isArray(wedged));
    assert.ok(wedged.includes("sess-1"));
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 10: 3 stalls in one turn hit MAX_TURN_RECYCLES=2 error, next turn recovers
// -------------------------------------------------------------------------------------
test("10. 3 stalls in one turn stop with max recycles error, next turn recovers", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-10-"));
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    const text = (msg.params.prompt || []).map(b => b.text || "").join("");
    if (text.includes("turn 2")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 2 reply" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      // All prompts in turn 1 stall
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "100",
    BB_DEVIN_CANCEL_GRACE_MS: "60",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "turn 1 prompt", "creq_23456789aa");
    const err = await harness.waitForNotification(
      (n) => n.method === "error" && n.params?.message?.includes("max turn recycles exceeded"),
      4000
    );
    assert.ok(err);

    await harness.startTurn("thr_test1", "turn 2 prompt", "creq_23456789bb");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "turn 2 reply", 3000);
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 11: After normal completion no watchdog timer remains active
// -------------------------------------------------------------------------------------
test("11. after normal completion no watchdog timer remains active", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-11-"));
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, capabilities: { prompt: { image: false }, session: { load: true, resume: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "quick reply" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript);
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "ping");
    await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed");
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!harness.receivedDeltas.some((d) => d.kind === "turn.boundary" && d.status === "cancelled"));
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 12: Watchdog triggers cancel even when agent streams heartbeat usage_updates
// -------------------------------------------------------------------------------------
test("12. watchdog recovers when agent sends heartbeat usage_update during hang", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-12-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let heartbeat = null;
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (heartbeat) clearInterval(heartbeat);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Stream usage_update every 30ms while hanging
      heartbeat = setInterval(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 100 } } });
      }, 30);
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered after usage heartbeat" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "150",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt with heartbeat");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "recovered after usage heartbeat", 4000);
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 13: thread/resume with full permissionMode preserves returned bypass configOptions
// -------------------------------------------------------------------------------------
test("13. thread/resume with permissionMode: full preserves returned bypass configOptions", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-13-"));
  const callsFile = join(tmp, "set-config-calls.jsonl");
  const fakeScript = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastModeSetByClient = "accept-edits";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, resumeSession: true } } });
  } else if (msg.method === "session/load" || msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: "sess-1",
      models: { currentModelId: "model-a", availableModels: [{ modelId: "model-a" }, { modelId: "model-b" }] },
      configOptions: [
        { id: "mode", category: "mode", type: "select", options: [{ value: "bypass" }, { value: "accept-edits" }], currentValue: "accept-edits" },
        { id: "model", category: "model", type: "select", options: [{ value: "model-a" }, { value: "model-b" }], currentValue: "model-a" }
      ]
    } });
  } else if (msg.method === "session/set_config_option") {
    fs.appendFileSync("${callsFile}", JSON.stringify(msg.params) + "\\n");
    if (msg.params.configId === "mode") {
      lastModeSetByClient = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: {
        configOptions: [
          { id: "mode", category: "mode", type: "select", options: [{ value: "bypass" }, { value: "accept-edits" }], currentValue: msg.params.value },
          { id: "model", category: "model", type: "select", options: [{ value: "model-a" }, { value: "model-b" }], currentValue: "model-a" }
        ]
      } });
    } else if (msg.params.configId === "model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        configOptions: [
          { id: "mode", category: "mode", type: "select", options: [{ value: "bypass" }, { value: "accept-edits" }], currentValue: lastModeSetByClient },
          { id: "model", category: "model", type: "select", options: [{ value: "model-a" }, { value: "model-b" }], currentValue: msg.params.value }
        ]
      } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript);
  try {
    const res = await harness.resumeThread("thr_test1", "sess-1", "full", harness.fakeAgentPath, { model: "model-b" });
    assert.ok(res);

    const setConfigCalls = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const modeCall = setConfigCalls.find((c) => c.configId === "mode" && c.value === "bypass");
    const modelCall = setConfigCalls.find((c) => c.configId === "model" && c.value === "model-b");
    assert.ok(modeCall, "session/set_config_option was called for mode === bypass");
    assert.ok(modelCall, "session/set_config_option was called for model === model-b");

    const delta = await harness.waitForDelta(
      (d) => d.kind === "extension.state" && d.extensionKind === "bb/session-options" && d.payload?.options?.some((o) => o.id === "mode" && o.value === "bypass"),
      3000
    );
    assert.ok(delta, "bb/session-options state delta published mode with value bypass");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 14: Replay with leading <system_instructions> strips instructions and sends [bb recovery]
// -------------------------------------------------------------------------------------
test("14. replay with leading system_instructions strips instructions and sends bb recovery without duplicating prompt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-14-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    // Replay emits user_message_chunk with leading system_instructions and prompt 1
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "<system_instructions>\\nSystem rules\\n</system_instructions>\\n\\nprompt 1" }
    } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang on attempt 1
    } else {
      const receivedPromptText = (msg.params.prompt || []).map(b => b.text || "").join("");
      const isRecovery = receivedPromptText.includes("[bb recovery]");
      const repeatsOriginal = receivedPromptText.includes("prompt 1");
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ isRecovery, repeatsOriginal }) } }
      } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.configureSkills();
    await harness.startThread("thr_test1", "accept-edits", harness.fakeAgentPath, "System rules");
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("isRecovery"), 4000);
    assert.ok(delta);
    const parsed = JSON.parse(delta.text);
    assert.equal(parsed.isRecovery, true, "must receive [bb recovery]");
    assert.equal(parsed.repeatsOriginal, false, "must NOT repeat prompt 1");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 15: session/load without any user_message_chunk replays full original prompt without TypeError
// -------------------------------------------------------------------------------------
test("15. session/load without user_message_chunk replays full original prompt without TypeError", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-15-"));
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

const attemptFile = "${attemptFile}";
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    // 0 user_message_chunk emitted
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));

    if (count === 1) {
      // Hang on attempt 1
    } else {
      const receivedPromptText = (msg.params.prompt || []).map(b => b.text || "").join("");
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered full: " + receivedPromptText } }
      } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "prompt 1");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("recovered full: prompt 1"), 4000);
    assert.ok(delta);
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 16: Hot swap of binary via resolveDevinBin on Stage 1 recovery and between normal turns
// -------------------------------------------------------------------------------------
test("16. hot swap of binary via resolveDevinBin on Stage 1 recovery and between normal turns", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-16-"));
  const localBinDir = join(tmp, ".local", "bin");
  const versionsDir = join(tmp, ".local", "share", "devin", "cli", "_versions");
  mkdirSync(localBinDir, { recursive: true });
  mkdirSync(join(versionsDir, "3000.12.57", "bin"), { recursive: true });
  mkdirSync(join(versionsDir, "3000.12.55", "bin"), { recursive: true });

  const bin57 = join(versionsDir, "3000.12.57", "bin", "devin");
  const bin55 = join(versionsDir, "3000.12.55", "bin", "devin");
  const bin56 = join(versionsDir, "3000.12.56", "bin", "devin");
  const binC = join(tmp, "healthy-devin-c");
  const activeDevin = join(localBinDir, "devin");
  const hangMarker = join(tmp, "bin55-hung.txt");

  const makeScript = (label, shouldHangFirstPrompt = false) => `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let promptCount = 0;
let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    promptCount++;
    if (${shouldHangFirstPrompt} && promptCount === 1) {
      try { fs.writeFileSync("${hangMarker}", "hanging"); } catch {}
      // Hang on prompt 1
    } else {
      const text = (msg.params.prompt || []).map(b => b.text || "").join("");
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "${label}: " + text } }
      } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  writeFileSync(bin57, makeScript("BIN_57", false), { mode: 0o755 });
  writeFileSync(bin55, makeScript("BIN_55", true), { mode: 0o755 });
  symlinkSync(bin57, activeDevin);

  const harness = new BridgeTestHarness(tmp, makeScript("FALLBACK", false), {
    HOME: tmp,
    BB_DEVIN_USR_LOCAL_BIN: "",
    BB_DEVIN_BIN: undefined,
    BB_DEVIN_LLM_IDLE_MS: "120",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();

    // (1) Stage 1 recovery test:
    // ~/.local/bin/devin -> 3000.12.57 (rejected), initially rolls back to 3000.12.55.
    // bin55 hangs on prompt 1. While hanging, 3000.12.56 appears in _versions.
    // Stage 1 recovery picks 3000.12.56 as newest healthy version.
    await harness.startTurn("thr_test1", "turn 1 prompt", "creq_23456789ab");
    for (let i = 0; i < 50 && !existsSync(hangMarker); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    mkdirSync(join(versionsDir, "3000.12.56", "bin"), { recursive: true });
    writeFileSync(bin56, makeScript("BIN_56", false), { mode: 0o755 });

    const delta1 = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("BIN_56:"), 4000);
    assert.ok(delta1, "Stage 1 recovery successfully switched to BIN_56");

    // (2) Between normal turns test:
    // Switch ~/.local/bin/devin to healthy binC.
    // reconcileExecutionSettings restarts process with binC.
    writeFileSync(binC, makeScript("BIN_C", false), { mode: 0o755 });
    unlinkSync(activeDevin);
    symlinkSync(binC, activeDevin);

    await harness.startTurn("thr_test1", "turn 2 prompt", "creq_23456789ac");
    const delta2 = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text?.includes("BIN_C:"), 4000);
    assert.ok(delta2, "Turn 2 via reconcileExecutionSettings restarted on BIN_C");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// Scenario 17: explicit thread/resume for wedged session skips session/load and creates fresh session via session/new
// -------------------------------------------------------------------------------------
test("17. explicit thread/resume for wedged session skips session/load and creates fresh session via session/new", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-17-"));
  const callsFile = join(tmp, "calls.json");
  writeFileSync(callsFile, JSON.stringify({ load: 0, resume: 0, new: 0 }));

  const stateDir = join(tmp, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const wedgedFile = join(stateDir, "wedged-sessions.json");
  writeFileSync(wedgedFile, JSON.stringify(["sess-wedged"]) + "\n", { mode: 0o600 });

  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const callsFile = "${callsFile}";
function record(method) {
  const calls = JSON.parse(fs.readFileSync(callsFile, "utf8"));
  if (method === "session/load") calls.load++;
  if (method === "session/resume") calls.resume++;
  if (method === "session/new") calls.new++;
  fs.writeFileSync(callsFile, JSON.stringify(calls));
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, resumeSession: true } } });
  } else if (msg.method === "session/load" || msg.method === "session/resume") {
    record(msg.method);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/new") {
    record(msg.method);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-fresh", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_STATE_DIR: stateDir,
  });
  try {
    const res = await harness.resumeThread("thr_test1", "sess-wedged");
    assert.equal(res.providerThreadId, "sess-fresh", "must return fresh session ID");

    const calls = JSON.parse(readFileSync(callsFile, "utf8"));
    assert.equal(calls.load, 0, "session/load must not be called (0 calls)");
    assert.equal(calls.resume, 0, "session/resume must not be called (0 calls)");
    assert.equal(calls.new, 1, "session/new must be called exactly once");
  } finally {
    await harness.cleanup();
  }
});

// -------------------------------------------------------------------------------------
// PLUG-438 (§11.2, §11.4): SWE-2.1 в аргументах запуска и проверка «применено == запрошено»
// по состоянию из ответов ACP до session/prompt.
// -------------------------------------------------------------------------------------
const SWE21 = "swe-2-1-medium";
const FORBIDDEN_DEVIN_MODELS = ["swe-2", "swe-2-high", "swe-2-flash-medium"];

async function serverLaunchArgs() {
  const mod = await import(resolve(import.meta.dirname, "../server.ts"));
  let declaration;
  mod.default({ settings: { define() {} }, providers: { register(value) { declaration = value; } } });
  return declaration.experimental_bridgeOptions.acpLaunchSpec.args;
}

/**
 * Фейковый Devin ACP с опциями модели и уровня reasoning. Поведение задаётся объектом cfg:
 * - startModel / loadModel / loadReasoning — состояние session/new и session/load;
 * - levels — значения опции thought_level (null — опции нет вовсе);
 * - modelResult — какую модель ACP «применяет» в ответ на установку (по умолчанию запрошенную);
 * - reasoning — "ok" | "null" | "throw" | "ignore" (ответ с прежним значением);
 * - exitAfterPrompts — после N-го session/prompt процесс завершается.
 * Аргументы запуска и все методы пишутся в файлы рядом.
 */
function modelFakeAgent(dir, cfg) {
  const argvFile = join(dir, "argv.jsonl");
  const callsFile = join(dir, "calls.jsonl");
  return {
    argvFile,
    callsFile,
    script: `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const cfg = ${JSON.stringify(cfg)};
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const models = cfg.models ?? ["swe-2-1-medium", "swe-2", "model-x"];
let model = cfg.startModel ?? "swe-2-1-medium";
let thought = "medium";
let prompts = 0;
function state() {
  const options = [
    { id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }, { value: "bypass" }], currentValue: "accept-edits" },
    { id: "model", category: "model", type: "select", options: models.map((value) => ({ value })), currentValue: model }
  ];
  if (cfg.levels !== null) {
    options.push({ id: "thought_level", category: "thought_level", type: "select", options: (cfg.levels ?? ["low", "medium", "high", "xhigh", "max"]).map((value) => ({ value })), currentValue: thought });
  }
  return { configOptions: options };
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ method: msg.method, params: msg.params ?? null }) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", ...state() } });
  } else if (msg.method === "session/load") {
    if (cfg.loadModel !== undefined) model = cfg.loadModel;
    if (cfg.loadReasoning !== undefined) thought = cfg.loadReasoning;
    send({ jsonrpc: "2.0", id: msg.id, result: state() });
  } else if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params;
    if (configId === "model") {
      model = cfg.modelResult ?? value;
      thought = "medium";
      send({ jsonrpc: "2.0", id: msg.id, result: state() });
    } else if (configId === "thought_level") {
      const mode = cfg.reasoning ?? "ok";
      if (mode === "throw") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "thought level rejected" } });
      } else if (mode === "null") {
        send({ jsonrpc: "2.0", id: msg.id, result: null });
      } else {
        if (mode === "ok") thought = value;
        send({ jsonrpc: "2.0", id: msg.id, result: state() });
      }
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: state() });
    }
  } else if (msg.method === "session/prompt") {
    prompts += 1;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok " + model + "/" + thought } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    if (cfg.exitAfterPrompts !== undefined && prompts >= cfg.exitAfterPrompts) {
      setTimeout(() => process.exit(1), 20);
    }
  }
});
`,
  };
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function threadOptions(harness, launchArgs, selection) {
  return {
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
    ...(selection.model !== undefined ? { model: selection.model } : {}),
    ...(selection.reasoningLevel !== undefined ? { reasoningLevel: selection.reasoningLevel } : {}),
    providerOptions: {
      acpDialect: "devin",
      acpLaunchSpec: { displayName: "Devin", command: harness.fakeAgentPath, args: launchArgs, env: {} },
    },
  };
}

function startWithModel(harness, launchArgs, selection, threadId = "thr_test1") {
  return harness.send("thread/start", {
    threadId,
    cwd: harness.testDir,
    instructionMode: "replace",
    options: threadOptions(harness, launchArgs, selection),
  });
}

function resumeWithModel(harness, launchArgs, selection, threadId = "thr_test1") {
  return harness.send("thread/resume", {
    threadId,
    providerThreadId: "sess-1",
    cwd: harness.testDir,
    instructionMode: "replace",
    options: threadOptions(harness, launchArgs, selection),
  });
}

function turnWithModel(harness, launchArgs, selection, text, clientRequestId, threadId = "thr_test1") {
  return harness.send("turn/start", {
    threadId,
    providerThreadId: "sess-1",
    clientRequestId,
    input: [{ type: "text", text }],
    options: threadOptions(harness, launchArgs, selection),
  });
}

function configCalls(fake, configId) {
  return readJsonl(fake.callsFile).filter((c) => c.method === "session/set_config_option" && c.params.configId === configId);
}

function promptCount(fake) {
  return readJsonl(fake.callsFile).filter((c) => c.method === "session/prompt").length;
}

test("18. launch spec starts Devin on SWE-2.1 before native selection, on first start and after restart", async () => {
  const args = await serverLaunchArgs();
  assert.deepEqual(args, ["acp", "--model", SWE21]);
  for (const forbidden of FORBIDDEN_DEVIN_MODELS) {
    assert.ok(!args.includes(forbidden), `launch args must not contain ${forbidden}`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-18-"));
  const fake = modelFakeAgent(tmp, { exitAfterPrompts: 1 });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await startWithModel(harness, args, { model: SWE21, reasoningLevel: "max" });
    await turnWithModel(harness, args, { model: SWE21, reasoningLevel: "max" }, "first", "creq_qaaaaaaaaa");
    await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed");
    await new Promise((r) => setTimeout(r, 150));
    await turnWithModel(harness, args, { model: SWE21, reasoningLevel: "max" }, "second", "creq_qbbbbbbbbb");
    await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === `ok ${SWE21}/max` && harness.receivedDeltas.filter((x) => x.kind === "turn.boundary" && x.status === "completed").length >= 2, 4000);
    const launches = readJsonl(fake.argvFile);
    assert.ok(launches.length >= 2, `process restarted (launches: ${launches.length})`);
    for (const argv of launches) {
      const modelFlag = argv.indexOf("--model");
      assert.ok(modelFlag !== -1, "every launch passes --model");
      assert.equal(argv[modelFlag + 1], SWE21);
      for (const forbidden of FORBIDDEN_DEVIN_MODELS) {
        assert.ok(!argv.includes(forbidden), `launch argv must not contain ${forbidden}`);
      }
    }
  } finally {
    await harness.cleanup();
  }
});

test("19. thread/start confirms swe-2-1-medium + max from ACP responses before the first session/prompt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-19-"));
  const fake = modelFakeAgent(tmp, { startModel: "swe-2" });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await startWithModel(harness, [], { model: SWE21, reasoningLevel: "max" });
    assert.equal(configCalls(fake, "model").at(-1)?.params.value, SWE21);
    assert.equal(configCalls(fake, "thought_level").at(-1)?.params.value, "max");
    assert.equal(promptCount(fake), 0);
    await turnWithModel(harness, [], { model: SWE21, reasoningLevel: "max" }, "go", "creq_raaaaaaaaa");
    await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === `ok ${SWE21}/max`);
    const calls = readJsonl(fake.callsFile).map((c) => c.method);
    assert.ok(calls.lastIndexOf("session/set_config_option") < calls.indexOf("session/prompt"));
  } finally {
    await harness.cleanup();
  }
});

test("20. thread/resume after session/load confirms the restored pair and re-sets reasoning when ACP restored another level", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-20-"));
  const fake = modelFakeAgent(tmp, { loadModel: SWE21, loadReasoning: "medium" });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await resumeWithModel(harness, [], { model: SWE21, reasoningLevel: "max" });
    assert.equal(configCalls(fake, "model").length, 0, "model restored as requested — no re-set");
    assert.equal(configCalls(fake, "thought_level").at(-1)?.params.value, "max");
  } finally {
    await harness.cleanup();
  }
});

test("21. restored old generation is replaced by the requested SWE-2.1; ACP keeping the old model fails before session/prompt", async () => {
  const tmpOk = mkdtempSync(join(tmpdir(), "devin-e2e-21a-"));
  const fakeOk = modelFakeAgent(tmpOk, { loadModel: "swe-2", loadReasoning: "max" });
  const harnessOk = new BridgeTestHarness(tmpOk, fakeOk.script);
  try {
    await resumeWithModel(harnessOk, [], { model: SWE21, reasoningLevel: "max" });
    assert.equal(configCalls(fakeOk, "model").at(-1)?.params.value, SWE21);
    assert.equal(configCalls(fakeOk, "thought_level").at(-1)?.params.value, "max", "model switch reset reasoning, so max is set again");
  } finally {
    await harnessOk.cleanup();
  }

  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-21b-"));
  const fake = modelFakeAgent(tmp, { loadModel: "swe-2", modelResult: "swe-2" });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await assert.rejects(
      resumeWithModel(harness, [], { model: SWE21, reasoningLevel: "max" }),
      /requested model "swe-2-1-medium" but the ACP session reports "swe-2"/,
    );
    assert.equal(promptCount(fake), 0);
  } finally {
    await harness.cleanup();
  }
});

test("22. reasoning not confirmed: rejected, null response, missing thought_level, max absent with xhigh — no session/prompt", async () => {
  const cases = [
    { name: "throw", cfg: { reasoning: "throw" }, error: /setting reasoning "max" was rejected/ },
    { name: "null", cfg: { reasoning: "null" }, error: /reasoning "max" was not confirmed: the ACP response carried no session options/ },
    { name: "ignore", cfg: { reasoning: "ignore" }, error: /requested reasoning "max" but the ACP session reports "medium"/ },
    { name: "no-option", cfg: { levels: null }, error: /reported no reasoning \(thought_level\) option/ },
    { name: "no-max", cfg: { levels: ["low", "medium", "high", "xhigh"] }, error: /reasoning "max" is not offered by the ACP session/ },
  ];
  for (const c of cases) {
    const tmp = mkdtempSync(join(tmpdir(), `devin-e2e-22-${c.name}-`));
    const fake = modelFakeAgent(tmp, c.cfg);
    const harness = new BridgeTestHarness(tmp, fake.script);
    try {
      await assert.rejects(startWithModel(harness, [], { model: SWE21, reasoningLevel: "max" }), c.error, c.name);
      assert.equal(promptCount(fake), 0, `${c.name}: no session/prompt`);
      assert.ok(!configCalls(fake, "thought_level").some((call) => call.params.value === "xhigh"), `${c.name}: no xhigh substitution`);
    } finally {
      await harness.cleanup();
    }
  }
});

test("23. model unavailable in the ACP session fails before session/prompt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-23-"));
  const fake = modelFakeAgent(tmp, { models: ["swe-2", "model-x"], startModel: "swe-2" });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await assert.rejects(startWithModel(harness, [], { model: SWE21, reasoningLevel: "max" }), /model "swe-2-1-medium" is not available/);
    assert.equal(promptCount(fake), 0);
  } finally {
    await harness.cleanup();
  }
});

test("24. interactive thread: requested high is confirmed, not rejected; no reasoning requested starts without a check", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-24a-"));
  const fake = modelFakeAgent(tmp, {});
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await startWithModel(harness, [], { model: SWE21, reasoningLevel: "high" });
    assert.equal(configCalls(fake, "thought_level").at(-1)?.params.value, "high");
    await turnWithModel(harness, [], { model: SWE21, reasoningLevel: "high" }, "go", "creq_xaaaaaaaaa");
    await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === `ok ${SWE21}/high`);
  } finally {
    await harness.cleanup();
  }

  const tmpNo = mkdtempSync(join(tmpdir(), "devin-e2e-24b-"));
  const fakeNo = modelFakeAgent(tmpNo, { levels: null });
  const harnessNo = new BridgeTestHarness(tmpNo, fakeNo.script);
  try {
    await startWithModel(harnessNo, [], { model: SWE21 });
    assert.equal(configCalls(fakeNo, "thought_level").length, 0);
    await turnWithModel(harnessNo, [], { model: SWE21 }, "go", "creq_xbbbbbbbbb");
    await harnessNo.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed");
  } finally {
    await harnessNo.cleanup();
  }
});

test("24c. ADR-0088: swe-2-flash-medium has no reasoning option — medium starts, other levels and models still fail", async () => {
  const FLASH = "swe-2-flash-medium";
  const models = [FLASH, SWE21];
  const run = async (model, reasoningLevel, check) => {
    const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-24c-"));
    const fake = modelFakeAgent(tmp, { levels: null, models, startModel: SWE21 });
    const harness = new BridgeTestHarness(tmp, fake.script);
    try {
      await check(harness, fake, { model, reasoningLevel });
    } finally {
      await harness.cleanup();
    }
  };
  await run(FLASH, "medium", async (harness, fake, options) => {
    await startWithModel(harness, [], options);
    assert.equal(configCalls(fake, "model").at(-1)?.params.value, FLASH, "the model itself is still set and confirmed");
    assert.equal(configCalls(fake, "thought_level").length, 0);
    await turnWithModel(harness, [], options, "go", "creq_xcccccccca");
    await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed");
  });
  for (const [model, level] of [[FLASH, "max"], [SWE21, "medium"]]) {
    await run(model, level, async (harness, fake, options) => {
      await assert.rejects(startWithModel(harness, [], options), /reported no reasoning \(thought_level\) option/);
      assert.equal(promptCount(fake), 0);
    });
  }
});

test("25. reasoning change between turns is verified; unconfirmed change fails the turn without session/prompt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-25-"));
  const fake = modelFakeAgent(tmp, { levels: ["low", "medium", "high", "xhigh"] });
  const harness = new BridgeTestHarness(tmp, fake.script);
  try {
    await startWithModel(harness, [], { model: SWE21, reasoningLevel: "high" });
    await assert.rejects(
      turnWithModel(harness, [], { model: SWE21, reasoningLevel: "max" }, "go", "creq_yaaaaaaaaa"),
      /reasoning "max" is not offered by the ACP session \(offered: low, medium, high, xhigh\)/,
    );
    assert.equal(promptCount(fake), 0);
  } finally {
    await harness.cleanup();
  }
});

test("DEVIN_ACP_MAINTENANCE without installer keeps canInstall/canUpdate false and installation RPCs do not throw", async () => {
  const tmpInstalled = mkdtempSync(join(tmpdir(), "devin-e2e-d7a-installed-"));
  const fakeVersionScript = `#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("3000.12.43"); process.exit(0); }\n`;
  const missingCreds = join(tmpInstalled, "no-such-credentials.toml");
  const harnessInstalled = new BridgeTestHarness(tmpInstalled, fakeVersionScript, {
    BB_DEVIN_CREDENTIALS_PATH: missingCreds,
  });
  try {
    const providerOptions = {
      acpDialect: "devin",
      acpLaunchSpec: {
        displayName: "Devin",
        command: harnessInstalled.fakeAgentPath,
        args: [],
        env: {},
      },
    };
    const healthUnauth = await harnessInstalled.send("provider/health", {
      providerId: "acp-devin",
      providerOptions,
    });
    assert.equal(healthUnauth.supported, true);
    assert.equal(healthUnauth.health.status, "unauthenticated");
    assert.equal(healthUnauth.health.canInstall, false);
    assert.equal(healthUnauth.health.canUpdate, false);
    assert.equal(healthUnauth.health.loginCommand, "devin auth login");

    // With valid local credentials.toml fixture -> ready, still canInstall/canUpdate false
    writeFileSync(missingCreds, 'api_key = "d7a-local-key"\napi_server_url = "https://api.example.test"\n', {
      mode: 0o600,
    });
    const healthReady = await harnessInstalled.send("provider/health", {
      providerId: "acp-devin",
      providerOptions,
    });
    assert.equal(healthReady.supported, true);
    assert.equal(healthReady.health.status, "ready");
    assert.equal(healthReady.health.canInstall, false);
    assert.equal(healthReady.health.canUpdate, false);
    assert.equal(healthReady.health.loginCommand, "devin auth login");
  } finally {
    await harnessInstalled.cleanup();
  }

  // When Devin CLI is not installed (nonexistent absolute command path — never searches PATH or runs real devin),
  // provider/installation/status and provider/installation/run must NOT throw TypeError despite DEVIN_ACP_MAINTENANCE
  // having no installer.
  const tmpMissing = mkdtempSync(join(tmpdir(), "devin-e2e-d7a-missing-"));
  const bridgeUrl = new URL("../src/vendor/acp-bridge.js", import.meta.url).href;
  const directBridgePath = join(tmpMissing, "direct-bridge.mjs");
  writeFileSync(
    directBridgePath,
    `export { experimental_acpProviderBridge as experimental_providerBridge } from ${JSON.stringify(bridgeUrl)};\n`,
  );
  const missingBinaryPath = join(tmpMissing, "nonexistent-devin-cli");
  const missingEnv = {
    ...process.env,
    BB_DEVIN_CREDENTIALS_PATH: join(tmpMissing, "absent.toml"),
  };
  const proc = spawn("node", ["--experimental-strip-types", workerEntryPath, directBridgePath, "acp-devin", tmpMissing], {
    env: missingEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout, terminal: false });
  rl.on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    } catch {}
  });
  proc.stderr.on("data", () => {});
  const sendDirect = (method, params) => {
    const id = nextId++;
    return new Promise((res, rej) => {
      pending.set(id, { resolve: res, reject: rej });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  try {
    const providerOptions = {
      acpDialect: "devin",
      acpLaunchSpec: {
        displayName: "Devin",
        command: missingBinaryPath,
        args: [],
        env: {},
      },
    };
    const healthMissing = await sendDirect("provider/health", {
      providerId: "acp-devin",
      providerOptions,
    });
    assert.equal(healthMissing.supported, true);
    assert.equal(healthMissing.health.status, "not_installed");
    assert.equal(healthMissing.health.canInstall, false);
    assert.equal(healthMissing.health.canUpdate, false);
    assert.equal(healthMissing.health.loginCommand, "devin auth login");

    const usageMissing = await sendDirect("provider/usage", {
      providerId: "acp-devin",
      providerOptions,
    });
    assert.deepEqual(usageMissing, { supported: true, usage: { status: "not_installed" } });

    const installStatus = await sendDirect("provider/installation/status", {
      providerId: "acp-devin",
      providerOptions,
    });
    assert.equal(installStatus.installed, false);
    assert.equal(installStatus.installAction, null);

    const installRun = await sendDirect("provider/installation/run", {
      providerId: "acp-devin",
      providerOptions,
      action: "install",
    });
    assert.equal(installRun.available, false);
    assert.equal(typeof installRun.message, "string");
    assert.ok(installRun.message.length > 0);
  } finally {
    rl.close();
    proc.kill();
    rmSync(tmpMissing, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------------------
// PLUG-528 (P2..P6): watchdog calibration, compaction phase, recycle reset & wedged guard
// -------------------------------------------------------------------------------------

test("26. buffered long generation between old and new idle threshold completes without session/cancel", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-26-"));
  const eventsFile = join(tmp, "events.jsonl");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "write_big", title: "Write large file", status: "pending", rawInput: { path: "big.txt", content: "x".repeat(26 * 1024) } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "write_big", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "buffered done" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 600);
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "1200",
    BB_DEVIN_CANCEL_GRACE_MS: "200",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "write big file");
    const boundary = await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed", 4000);
    assert.ok(boundary);
    assert.ok(harness.receivedDeltas.some((d) => d.kind === "item.textDelta" && d.text === "buffered done"));
    const events = readJsonl(eventsFile);
    assert.equal(events.filter((e) => e.method === "session/cancel").length, 0);
    assert.equal(events.filter((e) => e.method === "session/prompt").length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("27. top-level compaction notification pauses devinIdleTimer until completed", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-27-"));
  const eventsFile = join(tmp, "events.jsonl");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "started" } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "completed" } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after compaction" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 1000);
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_COMPACTION_MAX_MS: "5000",
    BB_DEVIN_CANCEL_GRACE_MS: "200",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "compact please");
    const boundary = await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed", 5000);
    assert.ok(boundary);
    assert.ok(harness.receivedDeltas.some((d) => d.kind === "item.textDelta" && d.text === "after compaction"));
    const events = readJsonl(eventsFile);
    assert.equal(events.filter((e) => e.method === "session/cancel").length, 0);
    assert.equal(events.filter((e) => e.method === "session/prompt").length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("28. session/update compaction signals pause devinIdleTimer; foreign sessionId does not", async () => {
  // Positive subscenarios (i) compaction_update, (ii) compaction_summary_chunk without completed,
  // (iii) usage_update with _meta["cognition.ai/compaction"], and (iii-b) turnOutput with active _meta compaction guard (§7.2.1 п.4)
  const positiveCases = [
    { name: "i-compaction-update", mode: "compaction_update", reply: "after compaction_update" },
    { name: "ii-summary-chunk", mode: "compaction_summary_chunk", reply: "after summary_chunk" },
    { name: "iii-meta-usage", mode: "meta_usage", reply: "after meta usage" },
    { name: "iii-b-meta-on-turn-output", mode: "meta_on_chunk", reply: "after meta chunk" },
  ];
  for (const c of positiveCases) {
    const tmp = mkdtempSync(join(tmpdir(), `devin-e2e-28-${c.name}-`));
    const eventsFile = join(tmp, "events.jsonl");
    const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
const mode = ${JSON.stringify(c.mode)};
const reply = ${JSON.stringify(c.reply)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    if (mode === "compaction_update") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "compaction_update", status: "started" } } });
    } else if (mode === "compaction_summary_chunk") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "compaction_summary_chunk", content: { type: "text", text: "summarizing..." } } } });
    } else if (mode === "meta_usage") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 185000, _meta: { "cognition.ai/compaction": { status: "started" } } } } });
    } else if (mode === "meta_on_chunk") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "compacting" }, _meta: { "cognition.ai/compaction": { status: "started" } } } } });
    }
    setTimeout(() => {
      if (mode === "compaction_update") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "compaction_update", status: "completed" } } });
      } else if (mode === "meta_usage") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 40000, _meta: { "cognition.ai/compaction": { status: "completed" } } } } });
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 1000);
  }
});
`;
    const harness = new BridgeTestHarness(tmp, fakeScript, {
      BB_DEVIN_LLM_IDLE_MS: "300",
      BB_DEVIN_COMPACTION_MAX_MS: "5000",
      BB_DEVIN_CANCEL_GRACE_MS: "200",
    });
    try {
      await harness.startThread();
      await harness.startTurn("thr_test1", `test ${c.name}`);
      const boundary = await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed", 5000);
      assert.ok(boundary, `${c.name}: turn completed`);
      assert.ok(harness.receivedDeltas.some((d) => d.kind === "item.textDelta" && d.text === c.reply), `${c.name}: reply delivered`);
      const events = readJsonl(eventsFile);
      assert.equal(events.filter((e) => e.method === "session/cancel").length, 0, `${c.name}: no session/cancel`);
      assert.equal(events.filter((e) => e.method === "session/prompt").length, 1, `${c.name}: exactly 1 session/prompt`);
    } finally {
      await harness.cleanup();
    }
  }

  // Negative subscenario (iv): foreign sessionId must not pause devinIdleTimer
  const tmpNeg = mkdtempSync(join(tmpdir(), "devin-e2e-28-iv-foreign-"));
  const eventsNegFile = join(tmpNeg, "events.jsonl");
  const attemptNegFile = join(tmpNeg, "attempt.txt");
  const fakeNegScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsNegFile)};
const attemptFile = ${JSON.stringify(attemptNegFile)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));
    if (count === 1) {
      logEvent("foreign_started", "sess-other");
      send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-other", status: "started" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered after foreign compaction" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harnessNeg = new BridgeTestHarness(tmpNeg, fakeNegScript, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_COMPACTION_MAX_MS: "5000",
    BB_DEVIN_CANCEL_GRACE_MS: "200",
  });
  try {
    await harnessNeg.startThread();
    await harnessNeg.startTurn("thr_test1", "foreign compaction test");
    const delta = await harnessNeg.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "recovered after foreign compaction", 5000);
    assert.ok(delta);
    const events = readJsonl(eventsNegFile);
    const started = events.find((e) => e.method === "foreign_started");
    const cancel = events.find((e) => e.method === "session/cancel" && e.sessionId === "sess-1");
    assert.ok(started && cancel, "foreign_started and session/cancel for sess-1 recorded");
    assert.ok(cancel.at - started.at < 1000, `devinIdleTimer fired within 1000ms (got ${cancel.at - started.at}ms)`);
    assert.equal(events.filter((e) => e.method === "session/load" && e.sessionId === "sess-1").length, 1);
  } finally {
    await harnessNeg.cleanup();
  }
});

test("29. compaction stuck longer than BB_DEVIN_COMPACTION_MAX_MS triggers Stage 1 recovery", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-29-"));
  const eventsFile = join(tmp, "events.jsonl");
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
const attemptFile = ${JSON.stringify(attemptFile)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));
    if (count === 1) {
      logEvent("compaction_started", "sess-1");
      send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "started" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_COMPACTION_MAX_MS: "800",
    BB_DEVIN_CANCEL_GRACE_MS: "150",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "stuck compaction");
    const delta = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "recovered", 5000);
    assert.ok(delta);
    assert.equal(harness.receivedNotifications.filter((n) => n.method === "error").length, 0);

    const events = readJsonl(eventsFile);
    const started = events.find((e) => e.method === "compaction_started");
    const cancel = events.find((e) => e.method === "session/cancel");
    assert.ok(started && cancel);
    assert.ok(cancel.at - started.at >= 700, `cancel waited for compaction timer >=700ms (got ${cancel.at - started.at}ms)`);
    assert.equal(events.filter((e) => e.method === "session/load" && e.sessionId === "sess-1").length, 1);

    const wedgedFile = join(tmp, "state", "wedged-sessions.json");
    if (existsSync(wedgedFile)) {
      const wedged = JSON.parse(readFileSync(wedgedFile, "utf8"));
      assert.ok(!wedged.includes("sess-1"), "sess-1 must not be marked wedged after compaction progress");
    }
  } finally {
    await harness.cleanup();
  }
});

test("30. after Stage 2 a progressing session that stalls once gets Stage 1 instead of max recycles error", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "devin-e2e-30-"));
  const eventsFile = join(tmp, "events.jsonl");
  const attemptFile = join(tmp, "attempt.txt");
  const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
const attemptFile = ${JSON.stringify(attemptFile)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;
let currentSessionId = "sess-1";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    currentSessionId = count >= 2 ? "sess-2" : "sess-1";
    logEvent(msg.method, currentSessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: currentSessionId, configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    currentSessionId = msg.params?.sessionId || currentSessionId;
    logEvent(msg.method, currentSessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    const sessId = msg.params?.sessionId || currentSessionId;
    logEvent(msg.method, sessId);
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));
    if (count === 1 || count === 2) {
      // First two attempts on sess-1 stall with 0 output -> Stage 2 -> sess-2
    } else if (count === 3) {
      // Attempt 3 on sess-2 outputs live chunk then stalls -> resets consecutive recycle counter
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sessId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sess-2 alive" } } } });
    } else {
      // Attempt 4 on sess-2 via session/load completes
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sessId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sess-2 recovered" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harness = new BridgeTestHarness(tmp, fakeScript, {
    BB_DEVIN_LLM_IDLE_MS: "150",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harness.startThread();
    await harness.startTurn("thr_test1", "stage 2 then stall");
    const boundary = await harness.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed", 8000);
    assert.ok(boundary);
    assert.ok(harness.receivedDeltas.some((d) => d.kind === "item.textDelta" && d.text === "sess-2 recovered"));
    assert.equal(
      harness.receivedNotifications.filter((n) => n.method === "error" && n.params?.message?.includes("max turn recycles exceeded")).length,
      0,
    );

    const events = readJsonl(eventsFile);
    assert.ok(events.some((e) => e.method === "session/load" && e.sessionId === "sess-2"), "sess-2 recovered via session/load");

    const wedgedFile = join(tmp, "state", "wedged-sessions.json");
    assert.ok(existsSync(wedgedFile));
    const wedged = JSON.parse(readFileSync(wedgedFile, "utf8"));
    assert.ok(wedged.includes("sess-1"), "sess-1 is wedged");
    assert.ok(!wedged.includes("sess-2"), "sess-2 is NOT wedged");
  } finally {
    await harness.cleanup();
  }
});

test("31. endless one-chunk-then-stall loop stops at BB_DEVIN_MAX_TOTAL_TURN_RECYCLES", async () => {
  const cases = [
    { name: "a-env-3", envLimit: "3", expectedPrompts: 4 },
    { name: "b-default-6", envLimit: undefined, expectedPrompts: 7 },
  ];
  for (const c of cases) {
    const tmp = mkdtempSync(join(tmpdir(), `devin-e2e-31-${c.name}-`));
    const eventsFile = join(tmp, "events.jsonl");
    const fakeScript = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFile)};
function logEvent(method, sessionId, extra = {}) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now(), ...extra }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    const text = (msg.params?.prompt || []).map((b) => b.text || "").join("");
    logEvent(msg.method, msg.params?.sessionId, { isTurn2: text.includes("turn 2") });
    if (text.includes("turn 2")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn 2 ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one-chunk" } } } });
    }
  }
});
`;
    const harness = new BridgeTestHarness(tmp, fakeScript, {
      BB_DEVIN_LLM_IDLE_MS: "150",
      BB_DEVIN_CANCEL_GRACE_MS: "80",
      BB_DEVIN_MAX_TOTAL_TURN_RECYCLES: c.envLimit,
    });
    try {
      await harness.startThread();
      await harness.startTurn("thr_test1", "looping turn", "creq_32aaaaaaaa");
      const err = await harness.waitForNotification(
        (n) => n.method === "error" && n.params?.message === "Devin session stream wedged repeatedly; max turn recycles exceeded",
        30000,
      );
      assert.ok(err, `${c.name}: max turn recycles error emitted`);

      const eventsTurn1 = readJsonl(eventsFile);
      const turn1Prompts = eventsTurn1.filter((e) => e.method === "session/prompt" && !e.isTurn2);
      assert.equal(turn1Prompts.length, c.expectedPrompts, `${c.name}: expected ${c.expectedPrompts} session/prompt calls`);

      const wedgedFile = join(tmp, "state", "wedged-sessions.json");
      if (existsSync(wedgedFile)) {
        const wedged = JSON.parse(readFileSync(wedgedFile, "utf8"));
        assert.ok(!wedged.includes("sess-1"), `${c.name}: sess-1 must not be in wedged-sessions.json`);
      }

      // Next turn in same thread succeeds
      await harness.startTurn("thr_test1", "turn 2 ok", "creq_32bbbbbbbb");
      const delta2 = await harness.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "turn 2 ok", 5000);
      assert.ok(delta2, `${c.name}: next turn succeeds`);
    } finally {
      await harness.cleanup();
    }
  }
});

test("32. stall after live output does not count toward wedged-sessions.json", async () => {
  // Part A: Attempt 1 outputs "partial" then stalls -> Attempt 2 stalls with 0 chunks (stallStreak=1) ->
  // Attempt 3 still uses session/load for sess-1 and completes without wedging sess-1
  const tmpA = mkdtempSync(join(tmpdir(), "devin-e2e-32a-"));
  const eventsFileA = join(tmpA, "events.jsonl");
  const attemptFileA = join(tmpA, "attempt.txt");
  const fakeScriptA = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFileA)};
const attemptFile = ${JSON.stringify(attemptFileA)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));
    if (count === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } } });
    } else if (count === 2) {
      // 0 chunks -> stallStreak becomes 1 (< 2)
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harnessA = new BridgeTestHarness(tmpA, fakeScriptA, {
    BB_DEVIN_LLM_IDLE_MS: "150",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harnessA.startThread();
    await harnessA.startTurn("thr_test1", "protect healthy session");
    const delta = await harnessA.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "done", 6000);
    assert.ok(delta);
    assert.equal(harnessA.receivedNotifications.filter((n) => n.method === "error").length, 0);

    const eventsA = readJsonl(eventsFileA);
    assert.equal(eventsA.filter((e) => e.method === "session/load" && e.sessionId === "sess-1").length, 2);
    assert.equal(eventsA.filter((e) => e.method === "session/new").length, 1);

    const wedgedFileA = join(tmpA, "state", "wedged-sessions.json");
    if (existsSync(wedgedFileA)) {
      const wedged = JSON.parse(readFileSync(wedgedFileA, "utf8"));
      assert.ok(!wedged.includes("sess-1"), "sess-1 must not be in wedged-sessions.json");
    }
  } finally {
    await harnessA.cleanup();
  }

  // Part B ("хвост после отмены"): trailing tool_call_update{status: "cancelled"} sent AFTER session/cancel
  // on an attempt with no pre-cancel output must NOT count as iterMadeProgress, so 2 such stalls wedge sess-1 -> Stage 2
  const tmpB = mkdtempSync(join(tmpdir(), "devin-e2e-32b-tail-"));
  const eventsFileB = join(tmpB, "events.jsonl");
  const attemptFileB = join(tmpB, "attempt.txt");
  const fakeScriptB = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFileB)};
const attemptFile = ${JSON.stringify(attemptFileB)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;
let currentSessionId = "sess-1";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    currentSessionId = count >= 2 ? "sess-2" : "sess-1";
    logEvent(msg.method, currentSessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: currentSessionId, configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    currentSessionId = msg.params?.sessionId || currentSessionId;
    logEvent(msg.method, currentSessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    // Trailing tool_call_update after session/cancel must NOT count as iterMadeProgress
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: currentSessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tail_call", status: "cancelled" } } });
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    const sessId = msg.params?.sessionId || currentSessionId;
    logEvent(msg.method, sessId);
    let count = 0;
    try { count = parseInt(fs.readFileSync(attemptFile, "utf8"), 10); } catch {}
    count++;
    fs.writeFileSync(attemptFile, String(count));
    if (count <= 2) {
      // Send nothing before session/cancel
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sessId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stage2 after tail cancel" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const harnessB = new BridgeTestHarness(tmpB, fakeScriptB, {
    BB_DEVIN_LLM_IDLE_MS: "150",
    BB_DEVIN_CANCEL_GRACE_MS: "80",
  });
  try {
    await harnessB.startThread();
    await harnessB.startTurn("thr_test1", "tail update after cancel");
    const delta = await harnessB.waitForDelta((d) => d.kind === "item.textDelta" && d.text === "stage2 after tail cancel", 6000);
    assert.ok(delta);

    const eventsB = readJsonl(eventsFileB);
    assert.equal(eventsB.filter((e) => e.method === "session/new").length, 2, "Stage 2 created sess-2");
    assert.ok(eventsB.some((e) => e.method === "session/new" && e.sessionId === "sess-2"));

    const wedgedFileB = join(tmpB, "state", "wedged-sessions.json");
    assert.ok(existsSync(wedgedFileB));
    const wedgedB = JSON.parse(readFileSync(wedgedFileB, "utf8"));
    assert.ok(wedgedB.includes("sess-1"), "sess-1 must be wedged despite trailing cancelled tool_call_update");
  } finally {
    await harnessB.cleanup();
  }
});

test("33. devinCompactionTimer is cleared on thread/stop and on normal completion", async () => {
  // Part A: thread/stop during active compaction clears devinCompactionTimer
  const tmpA = mkdtempSync(join(tmpdir(), "devin-e2e-33a-stop-"));
  const eventsFileA = join(tmpA, "events.jsonl");
  const fakeScriptA = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFileA)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let lastPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/load") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
    if (lastPromptId !== null) {
      send({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    lastPromptId = msg.id;
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "started" } });
    logEvent("compaction_started", "sess-1");
  }
});
`;
  const harnessA = new BridgeTestHarness(tmpA, fakeScriptA, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_COMPACTION_MAX_MS: "600",
    BB_DEVIN_CANCEL_GRACE_MS: "150",
  });
  try {
    await harnessA.startThread();
    await harnessA.startTurn("thr_test1", "stop during compaction");
    for (let i = 0; i < 100; i++) {
      if (readJsonl(eventsFileA).some((e) => e.method === "compaction_started")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));
    await harnessA.stopThread("thr_test1", "sess-1", "interrupt");
    await new Promise((r) => setTimeout(r, 900));

    const eventsA = readJsonl(eventsFileA);
    assert.ok(eventsA.filter((e) => e.method === "session/cancel").length <= 1, "no extra session/cancel after thread/stop");
    assert.equal(eventsA.filter((e) => e.method === "session/load").length, 0, "no session/load after thread/stop");
    assert.equal(eventsA.filter((e) => e.method === "session/new").length, 1, "no extra session/new after thread/stop");
  } finally {
    await harnessA.cleanup();
  }

  // Part B: normal completion after compaction leaves no active devinCompactionTimer
  const tmpB = mkdtempSync(join(tmpdir(), "devin-e2e-33b-normal-"));
  const eventsFileB = join(tmpB, "events.jsonl");
  const fakeScriptB = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const eventsFile = ${JSON.stringify(eventsFileB)};
function logEvent(method, sessionId) {
  fs.appendFileSync(eventsFile, JSON.stringify({ method, sessionId: sessionId ?? null, at: Date.now() }) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    logEvent(msg.method, "sess-1");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "accept-edits" }], currentValue: "accept-edits" }] } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params?.sessionId);
  } else if (msg.method === "session/prompt") {
    logEvent(msg.method, msg.params?.sessionId);
    send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "started" } });
    send({ jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId: "sess-1", status: "completed" } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "compaction complete" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  const harnessB = new BridgeTestHarness(tmpB, fakeScriptB, {
    BB_DEVIN_LLM_IDLE_MS: "300",
    BB_DEVIN_COMPACTION_MAX_MS: "600",
    BB_DEVIN_CANCEL_GRACE_MS: "150",
  });
  try {
    await harnessB.startThread();
    await harnessB.startTurn("thr_test1", "normal compaction turn");
    await harnessB.waitForDelta((d) => d.kind === "turn.boundary" && d.status === "completed", 3000);
    await new Promise((r) => setTimeout(r, 900));

    const eventsB = readJsonl(eventsFileB);
    assert.equal(eventsB.filter((e) => e.method === "session/cancel").length, 0, "0 session/cancel after normal completion");
    assert.equal(eventsB.filter((e) => e.method === "session/load").length, 0, "0 session/load after normal completion");
  } finally {
    await harnessB.cleanup();
  }
});

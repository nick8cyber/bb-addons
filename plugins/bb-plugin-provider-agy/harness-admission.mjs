import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mutatePoolState, preAdmitAndRegisterShim, readOwnerAdmissionStatus, sessionKeyOfSecret } from "./src/pool-state.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const shimScript = join(here, "src", "acp-shim.mjs");
const fakeAcpScript = join(here, "fake-agy-acp.mjs");
const hostUrl = new URL("./dist/host.js", import.meta.url).href;
let creqSeq = 0;
const creq = () => `creq_${"ccccccccc"}${"abcdefghjkmnpqrstuvwxyz"[creqSeq++ % 23]}`;
const fullOpts = (model = "fake-model") => ({
  model,
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
});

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

function setupPoolDir(t, labels, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-admit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  const fakeBin = join(dir, "fake-agy-bin");
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nexec "${process.execPath}" "${opts.fakeScript ?? fakeAcpScript}" "$@"\n`,
  );
  chmodSync(fakeBin, 0o755);
  const transcript = join(dir, "transcript.ndjson");
  writeFileSync(transcript, "");
  const fakeCtl = join(dir, "fake-control.json");
  writeFileSync(fakeCtl, "{}\n");
  if (labels.length > 0) {
    mutatePoolState(dir, { kind: "reorder", labels });
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: opts.strategy ?? "first",
    });
    if (opts.seedModels !== false) {
      const accountsModels = {};
      const now = Date.now();
      for (const l of labels) {
        accountsModels[l] = {
          raw: [
            { id: "fake-model", displayName: "Fake Model" },
            { id: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
            { id: "gemini-4-neon", displayName: "Gemini 4 Neon" },
          ],
          families: ["fake-model", "claude-opus-5-5", "gemini-4-neon"],
          unsupported: {},
          atMs: now,
        };
      }
      writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts: accountsModels }));
    }
  }
  return { dir, ws, fakeBin, transcript, fakeCtl };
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

function spawnShimDirect(env, args = [shimScript, "acp"]) {
  const proc = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const received = [];
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => {
    stderr += c;
  });
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      received.push(JSON.parse(line));
    } catch {
      received.push({ __nonJson: line });
    }
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const replies = (id) =>
    received.filter((m) => m.id === id && (m.result !== undefined || m.error !== undefined));
  let exitInfo = null;
  proc.on("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  return {
    proc,
    received,
    getStderr: () => stderr,
    send,
    replies,
    getExit: () => exitInfo,
    kill: (sig = "SIGTERM") => proc.kill(sig),
  };
}

/** Spawn an isolated wrapper child running src/acp-wrapper (via dist/host.js). */
function spawnAcpWrapperWorker(t, dataDir, extraEnv = {}) {
  const runnerScript = join(dataDir, `acp-runner-${Math.random().toString(36).slice(2)}.mjs`);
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
    messages.filter((m) => m.method === "thread/delta" && m.params?.threadId === tid).flatMap((m) => m.params.deltas ?? []);
  const boundaries = (tid) => deltas(tid).filter((d) => d.kind === "turn.boundary");
  const errors = (tid) => deltas(tid).filter((d) => d.kind === "provider.error");
  const replaced = (tid) => messages.filter((m) => m.method === "session/replaced" && m.params?.threadId === tid);
  const identities = (tid) => messages.filter((m) => m.method === "thread/identity" && m.params?.threadId === tid);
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
  return { proc, messages, send, replies, deltas, boundaries, errors, replaced, identities, init, close };
}

function readShimRows(dataDir) {
  const dbPath = join(dataDir, "accounts-state.lock.sqlite");
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    return db.prepare("SELECT session_key, thread_id, label, active_seq, last_handled_seq FROM shim_instances").all();
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Records every launch of the ACP shim and of the fake agy through a
 * NODE_OPTIONS preload that the wrapper, the shim and the fake all inherit:
 * script, pid, parent pid, and the shim's admission label and enabledEpoch.
 * A fake agy's parent is the shim that spawned it, so `agyUnder` tells which
 * shim launches (by label and epoch) went on to run agy.
 */
function launchRecorder(dir) {
  const logFile = join(dir, "launches.ndjson");
  const preload = join(dir, "launch-recorder.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const script = basename(process.argv[1] ?? "");
if (script === "acp-shim.mjs" || script === "fake-agy-acp.mjs") {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    script,
    pid: process.pid,
    ppid: process.ppid,
    label: process.env.AGY_SHIM_ADMISSION_LABEL ?? null,
    epoch: process.env.AGY_SHIM_ADMISSION_ENABLED_EPOCH ?? null,
  }) + "\\n");
}
`,
  );
  const env = {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`.trim(),
  };
  const read = () => readNdjson(logFile);
  const shims = (pred = () => true) => read().filter((r) => r.script === "acp-shim.mjs" && pred(r));
  const agyUnder = (pred = () => true) => {
    const pids = new Set(shims(pred).map((r) => r.pid));
    return read().filter((r) => r.script === "fake-agy-acp.mjs" && pids.has(r.ppid));
  };
  return { env, read, shims, agyUnder };
}

test("ACP modes: direct mode works without SQLite and pool rejects any invalid or incomplete config fail-closed", async (t) => {
  const { dir, ws, fakeBin, transcript } = setupPoolDir(t, ["a1"]);

  // 1) Valid direct mode works with no SQLite and strips AGY_SHIM_*
  const eventsDirect = join(dir, "events-direct.ndjson");
  const ctlDirect = join(dir, "ctl-direct.ndjson");
  writeFileSync(eventsDirect, "");
  writeFileSync(ctlDirect, "");
  const d = spawnShimDirect({
    AGY_SHIM_ADMISSION_MODE: "direct",
    AGY_SHIM_REAL_BIN: fakeBin,
    AGY_SHIM_EVENTS: eventsDirect,
    AGY_SHIM_CONTROL: ctlDirect,
    AGY_SHIM_THREAD_ID: "t-direct-ok",
    AGY_SHIM_NONCE: "ndir",
    AGY_SHIM_SET_MODE: "full",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_RECORD_ENV: "AGY_SHIM_ADMISSION_MODE,AGY_SHIM_SESSION_SECRET,AGY_SHIM_REAL_BIN,AGY_SHIM_SET_MODE",
  });
  d.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  await waitFor(() => d.replies(1).length === 1, 10_000, "direct init");
  assert.ok(d.replies(1)[0].result !== undefined);
  d.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: ws, mcpServers: [] } });
  await waitFor(() => d.replies(2).length === 1, 10_000, "direct new");
  const txDirect = readNdjson(transcript);
  const newTx = txDirect.find((l) => l.method === "session/new");
  assert.equal(newTx.__env.AGY_SHIM_ADMISSION_MODE, null);
  assert.equal(newTx.__env.AGY_SHIM_SET_MODE, null);
  assert.equal(newTx.__env.AGY_SHIM_REAL_BIN, null);
  d.kill("SIGTERM");
  await waitFor(() => d.getExit() !== null, 5_000, "direct exit");

  // 2) Negative configs: missing/unknown mode, pool key in direct (incl empty string),
  // missing each of 5 pool keys, invalid secret/epoch/install/label
  const validSecret = "A".repeat(43);
  const basePoolEnv = {
    AGY_SHIM_ADMISSION_MODE: "pool",
    AGY_SHIM_REAL_BIN: fakeBin,
    AGY_SHIM_EVENTS: eventsDirect,
    AGY_SHIM_CONTROL: ctlDirect,
    AGY_SHIM_THREAD_ID: "t-bad",
    AGY_SHIM_NONCE: "nbad",
    AGY_SHIM_SESSION_SECRET: validSecret,
    AGY_SHIM_ADMISSION_DATA_DIR: dir,
    AGY_SHIM_ADMISSION_LABEL: "a1",
    AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
    AGY_SHIM_ADMISSION_INSTALL: "null",
    AGY_FAKE_TRANSCRIPT: join(dir, "neg-transcript.ndjson"),
  };

  const negCases = [
    { name: "missing-mode", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_MODE: undefined } },
    { name: "unknown-mode", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_MODE: "bogus" } },
    {
      name: "pool-key-in-direct-empty",
      env: {
        AGY_SHIM_ADMISSION_MODE: "direct",
        AGY_SHIM_REAL_BIN: fakeBin,
        AGY_SHIM_EVENTS: eventsDirect,
        AGY_SHIM_CONTROL: ctlDirect,
        AGY_SHIM_THREAD_ID: "t-bad",
        AGY_SHIM_NONCE: "nbad",
        AGY_SHIM_SESSION_SECRET: "",
        AGY_FAKE_TRANSCRIPT: join(dir, "neg-transcript.ndjson"),
      },
    },
    ...["AGY_SHIM_SESSION_SECRET", "AGY_SHIM_ADMISSION_DATA_DIR", "AGY_SHIM_ADMISSION_LABEL", "AGY_SHIM_ADMISSION_ENABLED_EPOCH", "AGY_SHIM_ADMISSION_INSTALL"].map((k) => {
      const e = { ...basePoolEnv };
      delete e[k];
      return { name: `missing-${k}`, env: e };
    }),
    { name: "bad-secret-len", env: { ...basePoolEnv, AGY_SHIM_SESSION_SECRET: "abc" } },
    { name: "bad-secret-chars", env: { ...basePoolEnv, AGY_SHIM_SESSION_SECRET: "!".repeat(43) } },
    { name: "bad-epoch", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_ENABLED_EPOCH: "-1" } },
    { name: "bad-install", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_INSTALL: '"UPPER_BAD"' } },
    { name: "bad-label", env: { ...basePoolEnv, AGY_SHIM_ADMISSION_LABEL: "../escape" } },
  ];

  for (const nc of negCases) {
    writeFileSync(join(dir, "neg-transcript.ndjson"), "");
    const cleanEnv = {};
    for (const [k, v] of Object.entries(nc.env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const p = spawnShimDirect(cleanEnv);
    p.send({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(9).length === 1, 5_000, `neg ${nc.name}`);
    const rep = p.replies(9)[0];
    assert.equal(rep.error?.code, -32000, nc.name);
    assert.equal(rep.error?.data?.code, "AGY_SHIM_CONFIG_INVALID", `${nc.name}: ${JSON.stringify(rep.error)}`);
    assert.ok(!String(rep.error?.message ?? "").includes("AGY_SHIM_ACCOUNT_DISABLED"), nc.name);
    assert.equal(readNdjson(join(dir, "neg-transcript.ndjson")).length, 0, `${nc.name} must not spawn fake agy`);
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, `neg exit ${nc.name}`);
    assert.equal(p.getExit().code, 78, `${nc.name} exit code`);
  }
});

test("ACP barriers (before handleLine, shim spawn, shim send) + fallback without events/stderr + rejection exit 78", async (t) => {
  // Barrier 0: before handleLine (PREADMIT pause) -> 0 shim & 0 fake agy spawns on disabled label; moves cleanly to a2
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
    const pauseFile = join(dir, "preadmit.pause");
    const readyFile = join(dir, "preadmit.ready");
    writeFileSync(pauseFile, "1");
    const launches = launchRecorder(dir);
    const w = spawnAcpWrapperWorker(t, dir, {
      ...launches.env,
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_WRAPPER_PREADMIT_PAUSE_FILE: pauseFile,
      AGY_TEST_WRAPPER_PREADMIT_READY_FILE: readyFile,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-pre", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    // Disable only once the wrapper stands at the pause, before its read.
    await waitFor(
      () => existsSync(readyFile) && readFileSync(readyFile, "utf8").trim() === "a1",
      15_000,
      "the wrapper reached the pre-admit pause for a1",
    );
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    unlinkSync(pauseFile);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-pre reply");
    assert.ok(w.replies(1)[0].result !== undefined);
    const tx = readNdjson(transcript);
    assert.equal(launches.shims((r) => r.label === "a1").length, 0, "0 shim launches on the disabled a1");
    assert.ok(launches.shims((r) => r.label === "a2").length >= 1, "the shim launched on a2");
    assert.equal(tx.filter((l) => l.home === "a1").length, 0, "0 fake agy launches on the disabled a1");
    assert.ok(tx.some((l) => l.home === "a2"));
    w.close();
  }

  // Barrier 1 inside shim + UNAVAILABLE events dir + empty/delayed stderr + fallback to a2, then without sibling -> AGY_ACCOUNT_DISABLED
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
    mkdirSync(join(dir, "acp-shim", "events.ndjson"), { recursive: true }); // force EISDIR on events.ndjson!
    const shimSpawnPause = join(dir, "shim-spawn.pause");
    const shimSpawnReady = join(dir, "shim-spawn.ready");
    writeFileSync(shimSpawnPause, "1");

    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_SHIM_TEST_PAUSE_SPAWN_FILE: shimSpawnPause,
      AGY_SHIM_TEST_SPAWN_READY_FILE: shimSpawnReady,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-b1", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    await waitFor(() => existsSync(shimSpawnReady), 10_000, "shim-spawn ready");
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    unlinkSync(shimSpawnPause);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-b1 reply with sibling");
    assert.ok(w.replies(1)[0].result !== undefined);
    const tx = readNdjson(transcript);
    assert.equal(tx.filter((l) => l.home === "a1").length, 0, "0 fake agy spawns on disabled a1");
    assert.ok(tx.some((l) => l.home === "a2"), "moved cleanly to a2");
    const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.ok(!logText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "raw marker never leaked to log");
    assert.equal(readShimRows(dir).length, 1, "only moved-to a2 row remains after barrier fallback");
    w.send({
      jsonrpc: "2.0",
      id: 9,
      method: "thread/stop",
      params: { threadId: "t-b1", providerThreadId: w.replies(1)[0].result.providerThreadId, intent: "release", activeTurnId: null },
    });
    await waitFor(() => w.replies(9).length === 1, 10_000, "t-b1 stop");
    w.close();
    assert.equal(readShimRows(dir).length, 0, "t-b1 shim_instances row cleaned on stop");

    // Disable a2 on send barrier with unavailable events -> no sibling -> AGY_ACCOUNT_DISABLED
    const shimSendPause = join(dir, "shim-send.pause");
    const shimSendReady = join(dir, "shim-send.ready");
    writeFileSync(shimSendPause, "1");
    const w2 = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_SHIM_TEST_PAUSE_PROMPT_FILE: shimSendPause,
      AGY_SHIM_TEST_PROMPT_READY_FILE: shimSendReady,
    });
    await w2.init();
    w2.send({
      jsonrpc: "2.0",
      id: 10,
      method: "thread/start",
      params: { threadId: "t-b2", cwd: ws, options: fullOpts(), instructionMode: "append" },
    });
    await waitFor(() => w2.replies(10).length === 1, 10_000, "t-b2 start");
    const ptid2 = w2.replies(10)[0].result.providerThreadId;
    const promptsBefore = readNdjson(transcript).filter((l) => l.method === "session/prompt").length;
    w2.send({
      jsonrpc: "2.0",
      id: 11,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "blocked send", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => existsSync(shimSendReady), 10_000, "shim-send ready");
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
    unlinkSync(shimSendPause);
    await waitFor(() => w2.boundaries("t-b2").length >= 1, 15_000, "t-b2 failed boundary");
    assert.equal(w2.errors("t-b2").at(-1)?.errorInfo?.providerCode, "AGY_ACCOUNT_DISABLED");
    assert.equal(w2.errors("t-b2").at(-1)?.settlesTurn, false);
    assert.equal(readNdjson(transcript).filter((l) => l.method === "session/prompt").length, promptsBefore, "0 rejected prompts sent");
    const log2 = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.ok(!log2.includes("AGY_SHIM_ACCOUNT_DISABLED"), "raw marker never leaked to log");

    // Case (4): Re-enable a2 -> next turn/start rebuilds via new secret & enabledEpoch!
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: true });
    w2.send({
      jsonrpc: "2.0",
      id: 12,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "after enable", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => w2.boundaries("t-b2").filter((b) => b.status === "completed").length >= 1, 15_000, "t-b2 recovery turn");
    const rowsAfterRecover = readShimRows(dir);
    assert.equal(rowsAfterRecover.length, 1, "old secret row deleted after rebuild");
    assert.equal(rowsAfterRecover[0].active_seq, 1);

    // Case (5): turn/start or queued input after kill + disable while idle -> fails cleanly with AGY_ACCOUNT_DISABLED
    mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
    w2.send({
      jsonrpc: "2.0",
      id: 13,
      method: "turn/start",
      params: { threadId: "t-b2", providerThreadId: ptid2, input: [{ type: "text", text: "turn while disabled after rebuild", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
    });
    await waitFor(() => w2.replies(13).length === 1, 10_000, "t-b2 turn disabled");
    assert.equal(w2.replies(13)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");

    w.close();
    w2.close();
  }

  // Direct test of rejection mode exit code 78 via EOF and SIGTERM without stderr markers
  {
    const { dir, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
    const eventsDir = join(dir, "acp-shim", "events.ndjson");
    mkdirSync(eventsDir, { recursive: true });
    const secret = "B".repeat(43);
    const key = sessionKeyOfSecret(secret);
    const { preAdmitAndRegisterShim } = await import("./src/pool-state.ts");
    preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-rej", newSecret: secret });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });

    const pEof = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsDir,
      AGY_SHIM_CONTROL: join(dir, "ctl-r1.ndjson"),
      AGY_SHIM_THREAD_ID: "t-rej",
      AGY_SHIM_NONCE: "nr1",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    pEof.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => pEof.replies(1).length === 1, 5_000, "rej init");
    const errMsg = pEof.replies(1)[0].error?.message ?? "";
    assert.ok(errMsg.startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    assert.equal(pEof.getExit(), null, "rejection mode stays alive until EOF/SIGTERM");
    assert.ok(!pEof.getStderr().includes(secret));
    assert.ok(!pEof.getStderr().includes(key));
    pEof.proc.stdin.end();
    await waitFor(() => pEof.getExit() !== null, 5_000, "rej exit eof");
    assert.equal(pEof.getExit().code, 78);
  }
});

test("ACP instances (1)-(3) & (5)-(6): byte-identical env keeps PID, kill rebuild increments instanceSeq, stale/foreign markers dropped, catalog secret cleaned", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1"], { seedModels: false });

  // Working events file so normal run exercises both channels + case (1) & (3)
  const w = spawnAcpWrapperWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
  });
  await w.init();

  // Case (6): model/list probe registers its own secret in pool mode and deletes it in finally
  w.send({ jsonrpc: "2.0", id: 90, method: "model/list", params: {} });
  await waitFor(() => w.replies(90).length === 1, 15_000, "model/list");
  assert.equal(readShimRows(dir).length, 0, "catalog probe cleaned its shim_instances row");

  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-inst", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-inst start");
  const ptid = w.replies(1)[0].result.providerThreadId;

  // Case (1): consecutive turns (incl keepalive + forged marker text in normal delta!) do not respawn shim
  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: { threadId: "t-inst", providerThreadId: ptid, input: [{ type: "text", text: "first turn [AGY_SHIM_ACCOUNT_DISABLED:fake:99]", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => w.boundaries("t-inst").length >= 1, 15_000, "turn 1");
  const rows1 = readShimRows(dir);
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].active_seq, 1);
  const fakeNewCount1 = readNdjson(transcript).filter((l) => l.method === "session/new").length;

  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-inst", providerThreadId: ptid, input: [{ type: "text", text: "[orchestrator:keepalive] ping", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => w.boundaries("t-inst").length >= 2, 15_000, "turn 2");
  assert.equal(readNdjson(transcript).filter((l) => l.method === "session/new").length, fakeNewCount1, "0 extra fake spawns on ordinary turn");
  assert.equal(readShimRows(dir)[0].active_seq, 1, "active_seq stayed 1 across ordinary turns");

  w.close();
});

test("Direct stream-json, agy models, and /usage admission gates + epoch bump rejection", async (t) => {
  // Pause before spawn in stream-json with disable -> enable -> old epoch rejected!
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
  const spawnPause = join(dir, "sj-spawn.pause");
  writeFileSync(spawnPause, "1");
  // The bridge writes this file once it stands at the pre-spawn pause, i.e.
  // after the spawn was pre-admitted under the current enabledEpoch.
  const spawnReady = join(dir, "sj-spawn.ready");
  // A launch the spawn gate let through is killed by the lease check right
  // after spawn, before it reads any input, so the transcript alone cannot
  // show it. The fake logs every launch at startup, and the post-spawn pause
  // holds such a launch alive long enough to log itself. Only stream-json
  // session children count here; `agy models` and `/usage` probes pass their
  // own gates (covered by the probe tests).
  const postSpawnPause = join(dir, "sj-post-spawn.pause");
  writeFileSync(postSpawnPause, "1");
  const launches = join(dir, "sj-launches.ndjson");
  writeFileSync(launches, "");
  const launchesOn = (home) =>
    readNdjson(launches).filter((l) => l.home === home && l.argv.includes("stream-json"));

  const runner = join(dir, "sj-runner.mjs");
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(hostUrl)};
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
      AGY_ACCOUNTS: "1",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_STREAM_JSON_SPAWN_PAUSE_FILE: spawnPause,
      AGY_TEST_STREAM_JSON_SPAWN_READY_FILE: spawnReady,
      AGY_TEST_STREAM_JSON_POST_SPAWN_PAUSE_FILE: postSpawnPause,
      AGY_FAKE_LAUNCHES: launches,
    },
  });
  t.after(() => { try { proc.kill("SIGTERM"); } catch {} });
  const outMsgs = [];
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on("line", (l) => {
    if (!l.trim()) return;
    try { outMsgs.push(JSON.parse(l)); } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);

  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
  await waitFor(() => outMsgs.some((m) => m.id === 1), 5_000, "sj init");

  send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-sj", cwd: ws, options: fullOpts("gemini-4-neon"), instructionMode: "append" },
  });
  await waitFor(() => existsSync(spawnReady), 10_000, "sj spawn pause reached");
  assert.equal(readFileSync(spawnReady, "utf8").trim(), "s1", "the paused spawn is on s1");
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: true });
  unlinkSync(spawnPause);
  await waitFor(
    () => outMsgs.some((m) => m.id === 2) || launchesOn("s1").length > 0,
    10_000,
    "sj threadStart reply or a launch on s1",
  );
  unlinkSync(postSpawnPause);
  await waitFor(() => outMsgs.some((m) => m.id === 2), 10_000, "sj threadStart reply");
  const r2 = outMsgs.find((m) => m.id === 2);
  assert.ok(r2.error !== undefined, "stale enabledEpoch after disable->enable rejected by spawn gate");
  assert.equal(r2.error?.data?.code, "AGY_ACCOUNT_DISABLED");
  assert.equal(launchesOn("s1").length, 0, `0 fake agy launches on s1 under the stale epoch: ${JSON.stringify(launchesOn("s1"))}`);
  assert.equal(readNdjson(transcript).filter((l) => l.home === "s1").length, 0, "0 fake agy spawns on stale epoch");
  try { proc.kill("SIGTERM"); } catch {}
  await new Promise((r) => proc.once("close", r));
});

// enabledEpoch at the shim's own barriers: a disable -> enable bumps the
// account's epoch, so a shim launched for the old one must neither start
// agy nor send a prompt, while a shim for the new epoch runs normally.
test("ACP shim under an enabledEpoch replaced by disable->enable starts no agy and sends no prompt; a shim under the new epoch runs", async (t) => {
  const { dir, ws, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
  const shimEnv = (tag, secret, epoch) => ({
    AGY_SHIM_ADMISSION_MODE: "pool",
    AGY_SHIM_REAL_BIN: fakeBin,
    AGY_SHIM_EVENTS: join(dir, `events-${tag}.ndjson`),
    AGY_SHIM_CONTROL: join(dir, `ctl-${tag}.ndjson`),
    AGY_SHIM_THREAD_ID: `t-${tag}`,
    AGY_SHIM_NONCE: `n${tag}`,
    AGY_SHIM_SESSION_SECRET: secret,
    AGY_SHIM_ADMISSION_DATA_DIR: dir,
    AGY_SHIM_ADMISSION_LABEL: "a1",
    AGY_SHIM_ADMISSION_ENABLED_EPOCH: String(epoch),
    AGY_SHIM_ADMISSION_INSTALL: "null",
    AGY_FAKE_TRANSCRIPT: transcript,
  });
  const register = (tag, secret) => {
    const pre = preAdmitAndRegisterShim(dir, { label: "a1", threadId: `t-${tag}`, newSecret: secret });
    assert.equal(pre.ok, true, `${tag} pre-admitted`);
    return pre.enabledEpoch;
  };
  const bumpEpoch = (from) => {
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
    const status = readOwnerAdmissionStatus(dir, "a1");
    assert.equal(status.enabled, true, "a1 is enabled again");
    assert.notEqual(status.enabledEpoch, from, "disable->enable changed a1's enabledEpoch");
    return status.enabledEpoch;
  };
  const agyRuns = () => readNdjson(transcript).filter((l) => l.method === "initialize").length;
  const prompts = () => readNdjson(transcript).filter((l) => l.method === "session/prompt").length;
  const start = async (tag, secret, epoch) => {
    const p = spawnShimDirect(shimEnv(tag, secret, epoch));
    t.after(() => { try { p.kill("SIGKILL"); } catch {} });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 10_000, `${tag} initialize`);
    return p;
  };
  const stop = async (p, tag) => {
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 10_000, `${tag} exit`);
  };

  // 1) Startup: the shim of the replaced epoch is refused before agy starts.
  const oldSecret = "E".repeat(43);
  const e0 = register("old-start", oldSecret);
  const e1 = bumpEpoch(e0);
  const stale = await start("old-start", oldSecret, e0);
  assert.equal(stale.replies(1)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED",
    `the old-epoch shim is refused at startup: ${JSON.stringify(stale.replies(1)[0])}`);
  await stop(stale, "old-start");
  assert.equal(stale.getExit().code, 78, "the refused shim exits 78");
  assert.equal(agyRuns(), 0, "0 agy launches under the old epoch");

  // The new epoch passes the same barrier.
  const freshSecret = "F".repeat(43);
  assert.equal(register("new-start", freshSecret), e1, "pre-admission reads the new epoch");
  const fresh = await start("new-start", freshSecret, e1);
  assert.ok(fresh.replies(1)[0].result !== undefined, `the new-epoch shim starts: ${JSON.stringify(fresh.replies(1)[0])}`);
  assert.equal(agyRuns(), 1, "agy runs under the new epoch");
  await stop(fresh, "new-start");

  // 2) session/prompt: a running shim whose epoch is replaced sends nothing.
  const runSecret = "G".repeat(43);
  const e2 = register("old-prompt", runSecret);
  assert.equal(e2, e1);
  const running = await start("old-prompt", runSecret, e2);
  assert.ok(running.replies(1)[0].result !== undefined, "the shim starts under the current epoch");
  running.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: ws, mcpServers: [] } });
  await waitFor(() => running.replies(2).length === 1, 10_000, "old-prompt session/new");
  const sid = running.replies(2)[0].result.sessionId;
  const e3 = bumpEpoch(e2);
  const promptsBefore = prompts();
  running.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "old epoch" }] } });
  await waitFor(() => running.replies(3).length === 1, 10_000, "old-prompt reply");
  assert.equal(running.replies(3)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED",
    `the prompt under the old epoch is refused: ${JSON.stringify(running.replies(3)[0])}`);
  assert.equal(prompts(), promptsBefore, "0 prompts sent under the old epoch");
  await stop(running, "old-prompt");

  // A shim under the new epoch sends its prompt.
  const nextSecret = "H".repeat(43);
  assert.equal(register("new-prompt", nextSecret), e3);
  const next = await start("new-prompt", nextSecret, e3);
  assert.ok(next.replies(1)[0].result !== undefined, "the new-epoch shim starts");
  next.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: ws, mcpServers: [] } });
  await waitFor(() => next.replies(2).length === 1, 10_000, "new-prompt session/new");
  next.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: next.replies(2)[0].result.sessionId, prompt: [{ type: "text", text: "new epoch" }] } });
  await waitFor(() => next.replies(3).length === 1, 10_000, "new-prompt reply");
  assert.equal(next.replies(3)[0].error, undefined, `the prompt under the new epoch runs: ${JSON.stringify(next.replies(3)[0])}`);
  assert.equal(prompts(), promptsBefore + 1, "the prompt reached agy under the new epoch");
  await stop(next, "new-prompt");
});

// The wrapper's pre-admission reads the account's current epoch under the
// lock, so after a disable->enable it admits the attempt with the new epoch.
// A launch it pre-admitted before the change still carries the old one and
// is cut by the shim's own barriers: the shim refuses it as a disabled
// account (§3.3), the wrapper handles that as a disabled refusal without a
// sibling (§6), and the next request runs under the new epoch.
test("ACP launch and send pre-admitted under an enabledEpoch replaced by disable->enable are cut by the shim; the next request runs under the new epoch", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1"]);
  const shimSpawnPause = join(dir, "shim-spawn.pause");
  const shimSpawnReady = join(dir, "shim-spawn.ready");
  const shimSendPause = join(dir, "shim-send.pause");
  const shimSendReady = join(dir, "shim-send.ready");
  writeFileSync(shimSpawnPause, "1");
  const launches = launchRecorder(dir);
  const bumpEpoch = (from) => {
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
    const next = readOwnerAdmissionStatus(dir, "a1").enabledEpoch;
    assert.notEqual(next, from, "disable->enable changed a1's enabledEpoch");
    return next;
  };
  const prompts = () => readNdjson(transcript).filter((l) => l.method === "session/prompt").length;
  const w = spawnAcpWrapperWorker(t, dir, {
    ...launches.env,
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_SHIM_TEST_PAUSE_SPAWN_FILE: shimSpawnPause,
    AGY_SHIM_TEST_SPAWN_READY_FILE: shimSpawnReady,
    AGY_SHIM_TEST_PAUSE_PROMPT_FILE: shimSendPause,
    AGY_SHIM_TEST_PROMPT_READY_FILE: shimSendReady,
  });
  await w.init();

  // 1) Spawn barrier: the shim launched under e0 waits; a1 goes e0 -> e1.
  const e0 = readOwnerAdmissionStatus(dir, "a1").enabledEpoch;
  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-epoch", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => existsSync(shimSpawnReady), 10_000, "shim-spawn ready");
  assert.deepEqual(launches.shims().map((r) => [r.label, r.epoch]), [["a1", String(e0)]],
    "the wrapper launched the shim under e0");
  const e1 = bumpEpoch(e0);
  unlinkSync(shimSpawnPause);
  await waitFor(() => w.replies(1).length === 1, 15_000, "t-epoch start under e0");
  assert.equal(w.replies(1)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED",
    `the e0 launch is refused as a disabled account: ${JSON.stringify(w.replies(1)[0])}`);
  assert.equal(launches.agyUnder((r) => r.epoch === String(e0)).length, 0, "0 agy launches under e0");
  assert.equal(readNdjson(transcript).length, 0, "agy saw nothing");

  // The next thread/start is pre-admitted with e1 and runs.
  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: { threadId: "t-epoch", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(2).length === 1, 15_000, "t-epoch start under e1");
  assert.ok(w.replies(2)[0].result !== undefined, `the thread starts under e1: ${JSON.stringify(w.replies(2)[0])}`);
  assert.equal(launches.agyUnder((r) => r.label === "a1" && r.epoch === String(e1)).length, 1, "agy runs under e1");
  const ptid = w.replies(2)[0].result.providerThreadId;

  // 2) Send barrier: the running e1 shim holds a prompt; a1 goes e1 -> e2.
  writeFileSync(shimSendPause, "1");
  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: { threadId: "t-epoch", providerThreadId: ptid, input: [{ type: "text", text: "sent under e1", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => existsSync(shimSendReady), 10_000, "shim-send ready");
  const e2 = bumpEpoch(e1);
  unlinkSync(shimSendPause);
  await waitFor(() => w.boundaries("t-epoch").length >= 1, 15_000, "turn under e1 settled");
  assert.equal(w.boundaries("t-epoch").at(-1).status, "failed", "the e1 turn fails");
  assert.equal(w.errors("t-epoch").at(-1)?.errorInfo?.providerCode, "AGY_ACCOUNT_DISABLED");
  assert.equal(prompts(), 0, "0 prompts sent under e1 after the epoch moved on");

  // The next turn rebuilds the shim under e2 and its prompt reaches agy.
  w.send({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: { threadId: "t-epoch", providerThreadId: ptid, input: [{ type: "text", text: "sent under e2", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => w.boundaries("t-epoch").length >= 2, 15_000, "turn under e2 settled");
  assert.equal(w.boundaries("t-epoch").at(-1).status, "completed",
    `the e2 turn completes: ${JSON.stringify(w.errors("t-epoch").at(-1) ?? null)}`);
  assert.equal(prompts(), 1, "the prompt reached agy");
  assert.equal(launches.agyUnder((r) => r.label === "a1" && r.epoch === String(e2)).length, 1, "the prompt ran on agy under e2");
  w.close();
});

test("shim events log and stderr never contain sessionSecret or the disabled marker on startup or session/prompt denial", async (t) => {
  const { dir, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
  const { preAdmitAndRegisterShim } = await import("./src/pool-state.ts");

  // 1) Startup denial with writable events file
  {
    const eventsFile = join(dir, "events-startup-deny.ndjson");
    const secret = "S".repeat(43);
    preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-ev-start", newSecret: secret });
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });

    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsFile,
      AGY_SHIM_CONTROL: join(dir, "ctl-ev-start.ndjson"),
      AGY_SHIM_THREAD_ID: "t-ev-start",
      AGY_SHIM_NONCE: "nev1",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0",
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "startup deny init");
    assert.ok((p.replies(1)[0].error?.message ?? "").startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "startup deny exit");
    const evText = readFileSync(eventsFile, "utf8");
    assert.ok(!evText.includes(secret), "startup events must not contain sessionSecret");
    assert.ok(!evText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "startup events must not contain marker");
    assert.ok(evText.includes('"code":"AGY_ACCOUNT_DISABLED"'), "startup event records safe code");
    assert.ok(!p.getStderr().includes(secret) && !p.getStderr().includes("AGY_SHIM_ACCOUNT_DISABLED"));
  }

  // 2) session/prompt denial with writable events file
  {
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
    const eventsFile = join(dir, "events-prompt-deny.ndjson");
    const secret = "P".repeat(43);
    const pre = preAdmitAndRegisterShim(dir, { label: "a1", threadId: "t-ev-prompt", newSecret: secret });
    assert.equal(pre.ok, true);

    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsFile,
      AGY_SHIM_CONTROL: join(dir, "ctl-ev-prompt.ndjson"),
      AGY_SHIM_THREAD_ID: "t-ev-prompt",
      AGY_SHIM_NONCE: "nev2",
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: "a1",
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: String(pre.enabledEpoch),
      AGY_SHIM_ADMISSION_INSTALL: JSON.stringify(pre.install ?? null),
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    t.after(() => { try { p.kill("SIGKILL"); } catch {} });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "prompt deny init");
    p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: join(dir, "ws"), mcpServers: [] } });
    await waitFor(() => p.replies(2).length === 1, 5_000, "prompt deny session/new");
    const sid = p.replies(2)[0].result.sessionId;
    mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
    p.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "blocked" }] } });
    await waitFor(() => p.replies(3).length === 1, 5_000, "prompt deny reply");
    assert.ok((p.replies(3)[0].error?.message ?? "").startsWith(`[AGY_SHIM_ACCOUNT_DISABLED:${secret}:1]`));
    assert.equal(p.replies(3)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED");
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "prompt deny exit");
    const evText = readFileSync(eventsFile, "utf8");
    assert.ok(!evText.includes(secret), "prompt-result event must not contain sessionSecret");
    assert.ok(!evText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "prompt-result event must not contain marker");
    assert.ok(evText.includes('"code":"AGY_ACCOUNT_DISABLED"'), "prompt-result event records safe code");
    assert.ok(!p.getStderr().includes(secret) && !p.getStderr().includes("AGY_SHIM_ACCOUNT_DISABLED"));
  }
});

test("checkPoolAdmission matches readState on cold pool, new owner/satellite HOME, and invalid v1 priority", async (t) => {
  const { dir, fakeBin, transcript } = setupPoolDir(t, []);
  const addHome = (label) => {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  };
  addHome("fresh1");

  const runInit = async (label, epoch = "0", nonce = "nc") => {
    const secret = "C".repeat(42) + label.slice(-1);
    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "pool",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: join(dir, `ev-${nonce}.ndjson`),
      AGY_SHIM_CONTROL: join(dir, `ctl-${nonce}.ndjson`),
      AGY_SHIM_THREAD_ID: `t-${nonce}`,
      AGY_SHIM_NONCE: nonce,
      AGY_SHIM_SESSION_SECRET: secret,
      AGY_SHIM_ADMISSION_DATA_DIR: dir,
      AGY_SHIM_ADMISSION_LABEL: label,
      AGY_SHIM_ADMISSION_ENABLED_EPOCH: epoch,
      AGY_SHIM_ADMISSION_INSTALL: "null",
      AGY_FAKE_TRANSCRIPT: transcript,
    });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, `init ${nonce}`);
    const rep = p.replies(1)[0];
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, `exit ${nonce}`);
    return rep;
  };

  // 1) Cold pool without accounts-state.json: owner and satellite both admit
  // fresh1 — on the satellite it is a local account without a shared record
  // (§3.1 «Локальные аккаунты спутника»): enabled, enabledEpoch 0, default install.
  const coldOwner = await runInit("fresh1", "0", "cold-own");
  assert.ok(coldOwner.result !== undefined, `cold owner should admit fresh1: ${JSON.stringify(coldOwner)}`);
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const coldSat = await runInit("fresh1", "0", "cold-sat");
  assert.ok(coldSat.result !== undefined, `cold satellite admits its local fresh1: ${JSON.stringify(coldSat)}`);
  const coldView = readOwnerAdmissionStatus(dir, "fresh1");
  assert.equal(coldView.enabled && coldView.inventoryPresent && coldView.enabledEpoch === 0, true, "readState agrees");
  unlinkSync(join(dir, "pool-satellite"));

  // 2) Existing v2 accounts-state.json with fresh1 only, then new accounts/fresh2 added on disk
  mutatePoolState(dir, { kind: "reorder", labels: ["fresh1"] });
  addHome("fresh2");
  const newLabelOwner = await runInit("fresh2", "0", "v2-own");
  assert.ok(newLabelOwner.result !== undefined, `owner should admit newly added accounts/fresh2: ${JSON.stringify(newLabelOwner)}`);
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const newLabelSat = await runInit("fresh2", "0", "v2-sat");
  assert.ok(newLabelSat.result !== undefined,
    `satellite admits its local HOME without an entry in v2 accounts-state.json: ${JSON.stringify(newLabelSat)}`);
  const satView = readOwnerAdmissionStatus(dir, "fresh2");
  assert.equal(satView.enabled && satView.inventoryPresent && satView.enabledEpoch === 0, true, "readState agrees");
  unlinkSync(join(dir, "pool-satellite"));

  // 3) Legacy v1 accounts-state.json with invalid/negative/non-numeric priority -> default 10 (admitted), priority 0 -> disabled
  addHome("v1_neg");
  addHome("v1_str");
  addHome("v1_float");
  addHome("v1_zero");
  addHome("v1_undef");
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        v1_neg: { priority: -5, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_str: { priority: "bad", cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_float: { priority: 1.5, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_zero: { priority: 0, cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
        v1_undef: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null },
      },
    }),
  );
  assert.ok((await runInit("v1_neg", "0", "v1neg")).result !== undefined, "v1 negative priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_str", "0", "v1str")).result !== undefined, "v1 string priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_float", "0", "v1flt")).result !== undefined, "v1 float priority falls back to 10 (enabled)");
  assert.ok((await runInit("v1_undef", "0", "v1und")).result !== undefined, "v1 missing priority falls back to 10 (enabled)");
  assert.equal((await runInit("v1_zero", "0", "v1z")).error?.data?.code, "AGY_ACCOUNT_DISABLED", "v1 priority 0 is disabled");
});

test("SQLite BUSY during disabled-signal verification emits single terminal error with 0 rotations, 0 cooldowns, and live bridge", async (t) => {
  const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["a1", "a2"]);
  const promptPause = join(dir, "b4-prompt.pause");
  const promptReady = join(dir, "b4-prompt.ready");
  const claimPause = join(dir, "b4-claim.pause");
  const claimReady = join(dir, "b4-claim.ready");
  writeFileSync(promptPause, "1");
  writeFileSync(claimPause, "1");

  const w = spawnAcpWrapperWorker(t, dir, {
    AGY_PATH: fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_CONTROL: fakeCtl,
    AGY_SHIM_TEST_PAUSE_PROMPT_FILE: promptPause,
    AGY_SHIM_TEST_PROMPT_READY_FILE: promptReady,
    AGY_TEST_WRAPPER_CLAIM_PAUSE_FILE: claimPause,
    AGY_TEST_WRAPPER_CLAIM_READY_FILE: claimReady,
  });
  await w.init();

  w.send({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-b4", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 10_000, "t-b4 start");
  const ptid = w.replies(1)[0].result.providerThreadId;

  w.send({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: { threadId: "t-b4", providerThreadId: ptid, input: [{ type: "text", text: "lock test", mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });
  await waitFor(() => existsSync(promptReady), 10_000, "b4 prompt ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  unlinkSync(promptPause);

  // Wait until wrapper enters verifyAndClaimShimDisabledSignal, then hold BEGIN IMMEDIATE > 2s busy_timeout
  await waitFor(() => existsSync(claimReady), 10_000, "b4 claim ready");
  const lockDb = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"));
  t.after(() => { try { lockDb.exec("ROLLBACK"); } catch {} try { lockDb.close(); } catch {} });
  lockDb.exec("BEGIN IMMEDIATE");
  unlinkSync(claimPause);

  await waitFor(() => w.boundaries("t-b4").length >= 1, 15_000, "t-b4 terminal failed boundary");
  try { lockDb.exec("ROLLBACK"); } catch {}
  lockDb.close();
  await sleep(150);

  // Single terminal error, no duplicated delta/reply, no raw marker, 0 rotations, 0 cooldowns
  assert.equal(w.boundaries("t-b4").length, 1, "exactly 1 turn.boundary");
  assert.equal(w.boundaries("t-b4")[0].status, "failed");
  assert.equal(w.errors("t-b4").length, 1, "exactly 1 provider.error");
  assert.equal(w.replaced("t-b4").length, 0, "0 session/replaced rotations");
  assert.equal(readNdjson(transcript).filter((l) => l.home === "a2").length, 0, "0 hops to sibling a2");

  const errMsg = w.errors("t-b4")[0].message ?? "";
  assert.ok(!errMsg.includes("AGY_SHIM_ACCOUNT_DISABLED"), "no raw marker in client error");
  assert.match(errMsg, /pool lock/i);
  const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
  assert.ok(!logText.includes("AGY_SHIM_ACCOUNT_DISABLED"), "no raw marker in wrapper log");

  const stateAfter = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  for (const label of ["a1", "a2"]) {
    assert.equal(stateAfter.accounts[label].cooldownUntilMs ?? 0, 0, `${label} has 0 cooldownUntilMs`);
    assert.equal(stateAfter.accounts[label].wholeAccountCooldownUntilMs ?? 0, 0, `${label} has 0 whole cooldown`);
  }
  assert.equal(w.proc.exitCode, null, "bridge process remains alive after BUSY");

  // Verify bridge still processes new requests cleanly
  w.send({
    jsonrpc: "2.0",
    id: 3,
    method: "thread/start",
    params: { threadId: "t-b4-next", cwd: ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(3).length === 1, 10_000, "t-b4-next on live bridge");
  assert.ok(w.replies(3)[0].result !== undefined, "bridge stayed functional");
  w.close();
});

test("agy models probes: a pause before admission with disable->enable rejects the old epoch with 0 fake agy runs (ACP catalog and stream-json model list)", async (t) => {
  // ACP per-account catalog probe (runModelProbe) during thread/start.
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["m1", "m2"], { seedModels: false });
    const pause = join(dir, "models.pause");
    const ready = join(dir, "models.ready");
    writeFileSync(pause, "1");
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_MODELS_SPAWN_PAUSE_FILE: pause,
      AGY_TEST_MODELS_SPAWN_READY_FILE: ready,
    });
    await w.init();
    w.send({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { threadId: "t-models", cwd: ws, options: { model: "fake-model", permissionMode: "full" }, instructionMode: "append" },
    });
    await waitFor(() => existsSync(ready), 10_000, "ACP models probe reached the admission pause");
    const paused = readFileSync(ready, "utf8").trim();
    assert.ok(["m1", "m2"].includes(paused), paused);
    const other = paused === "m1" ? "m2" : "m1";
    // Another process commits disable and enable before the probe enters admission.
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: true });
    unlinkSync(pause);
    await waitFor(() => w.replies(1).length === 1, 15_000, "t-models reply");
    await waitFor(
      () => readNdjson(transcript).some((l) => l.__models === true && l.home === other),
      10_000,
      "the other account is still probed",
    );
    const models = readNdjson(transcript).filter((l) => l.__models === true);
    assert.equal(models.filter((l) => l.home === paused).length, 0, "0 agy models runs on the stale epoch");
    const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.match(logText, new RegExp(`models probe for ${paused} blocked \\(AGY_ACCOUNT_DISABLED\\)`, "u"));
    w.close();
  }

  // stream-json model list (listAgyModels) on the picked pool account.
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
    const pause = join(dir, "sj-models.pause");
    const ready = join(dir, "sj-models.ready");
    writeFileSync(pause, "1");
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
      AGY_TEST_MODELS_SPAWN_PAUSE_FILE: pause,
      AGY_TEST_MODELS_SPAWN_READY_FILE: ready,
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 10_000, "sj init");
    w.send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { cwd: ws } });
    await waitFor(() => existsSync(ready), 10_000, "stream-json models probe reached the admission pause");
    const paused = readFileSync(ready, "utf8").trim();
    assert.equal(paused, "s1");
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: false });
    mutatePoolState(dir, { kind: "setEnabled", label: paused, enabled: true });
    unlinkSync(pause);
    await waitFor(() => w.replies(2).length === 1, 10_000, "model/list reply");
    assert.equal(readNdjson(transcript).filter((l) => l.__models === true && l.home === paused).length, 0,
      "0 agy models runs on the stale epoch");
    w.close();
  }
});

// §3.3, §6: a manual `model/list` from the client probes `agy models` on the
// pool accounts (ACP: the union of the per-account catalogs; stream-json: the
// picked account's list). A disabled account is left out — 0 `agy models`
// runs on it — while the enabled ones are probed.
test("agy models probes: a manual model/list leaves a disabled account out (ACP per-account catalog and stream-json model list)", async (t) => {
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["m1", "m2", "m3"], { seedModels: false });
    mutatePoolState(dir, { kind: "setEnabled", label: "m2", enabled: false });
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({ jsonrpc: "2.0", id: 1, method: "model/list", params: { cwd: ws } });
    await waitFor(() => w.replies(1).length === 1, 30_000, "ACP model/list reply");
    assert.equal(w.replies(1)[0].error, undefined, JSON.stringify(w.replies(1)[0].error));
    const models = readNdjson(transcript).filter((l) => l.__models === true);
    assert.equal(models.filter((l) => l.home === "m2").length, 0, "ACP: 0 agy models runs on the disabled m2");
    assert.ok(models.some((l) => l.home === "m1"), "ACP: m1 probed");
    assert.ok(models.some((l) => l.home === "m3"), "ACP: m3 probed");
    assert.equal(readNdjson(transcript).filter((l) => l.home === "m2").length, 0, "ACP: no agy run of any kind on m2");
    w.close();
  }
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
    mutatePoolState(dir, { kind: "setEnabled", label: "s1", enabled: false });
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 10_000, "sj init");
    w.send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { cwd: ws } });
    await waitFor(() => w.replies(2).length === 1, 15_000, "stream-json model/list reply");
    assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
    const models = readNdjson(transcript).filter((l) => l.__models === true);
    assert.equal(models.filter((l) => l.home === "s1").length, 0, "stream-json: 0 agy models runs on the disabled s1");
    assert.ok(models.some((l) => l.home === "s2"), "stream-json: the list comes from s2");
    w.close();
  }
});

// §5: the catalog query keeps its old semantics on a fully cooled pool. main's
// pickAccount fell back to the account whose window opens first, so the
// single-account `agy models` query (and the ACP cold session/new probe behind
// it) still ran on that account instead of being skipped.
test("agy models probes: a fully cooled pool still probes on the account whose window opens first (ACP cold catalog and stream-json model list)", async (t) => {
  const { loadLedger, markAccountQuotaCooldown, saveLedger } = await import("./src/accounts.ts");
  const coolBoth = (dir, label, untilMs) => {
    const ledger = loadLedger(dir);
    markAccountQuotaCooldown(ledger, label, untilMs, "⚠ Individual quota reached. Resets in 1h.", "gemini-4-neon");
    markAccountQuotaCooldown(ledger, label, untilMs, "⚠ Individual quota reached. Resets in 1h.", "claude-opus-5-5");
    saveLedger(dir, ledger);
  };
  {
    // No account catalog can be built (every per-account `agy models` fails), so
    // model/list falls back to the single-account query and the cold ACP probe.
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["m1", "m2"], { seedModels: false });
    writeFileSync(fakeCtl, JSON.stringify({ modelsFailByLabel: { m1: "boom", m2: "boom" } }));
    const now = Date.now();
    coolBoth(dir, "m1", now + 7_200_000);
    coolBoth(dir, "m2", now + 3_600_000);
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    await w.init();
    w.send({ jsonrpc: "2.0", id: 1, method: "model/list", params: { cwd: ws } });
    await waitFor(() => w.replies(1).length === 1, 30_000, "ACP model/list reply");
    assert.equal(w.replies(1)[0].error, undefined, JSON.stringify(w.replies(1)[0].error));
    const coldProbes = readNdjson(transcript).filter((l) => l.method === "session/new");
    assert.deepEqual(coldProbes.map((l) => l.home), ["m2"],
      "ACP: the cold catalog probe runs on m2, whose window opens first");
    const ids = w.replies(1)[0].result.models.map((m) => m.id);
    assert.ok(ids.length > 0, "ACP: model/list names the models from the cold probe");
    const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
    assert.doesNotMatch(logText, /models query skipped/u, "ACP: the catalog query is not skipped");
    w.close();
  }
  {
    const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
    const now = Date.now();
    coolBoth(dir, "s1", now + 7_200_000);
    coolBoth(dir, "s2", now + 3_600_000);
    const w = spawnAcpWrapperWorker(t, dir, {
      AGY_TRANSPORT: "stream-json",
      AGY_PATH: fakeBin,
      AGY_CLIPROXY: "0",
      AGY_ACCOUNTS: "1",
      AGY_QUOTA_PROBE: "0",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    });
    w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
    await waitFor(() => w.replies(1).length === 1, 10_000, "sj init");
    w.send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { cwd: ws } });
    await waitFor(() => w.replies(2).length === 1, 15_000, "stream-json model/list reply");
    assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
    const models = readNdjson(transcript).filter((l) => l.__models === true);
    assert.deepEqual(models.map((l) => l.home), ["s2"],
      "stream-json: `agy models` runs once, on s2, whose window opens first");
    w.close();
  }
});

// As in main: when every enabled account is parked, main's pickAccount
// returned null and the single-account `agy models` query (and the ACP cold
// session/new probe behind it) went through the relay, or directly without
// one — it was not skipped. 0 runs land on the parked accounts.
test("agy models probes: a pool whose enabled accounts are all parked probes through the relay, or directly without one (ACP catalog and stream-json model list)", async (t) => {
  const { loadLedger, markAccountIneligible, saveLedger } = await import("./src/accounts.ts");
  const parkAll = (dir, labels) => {
    const ledger = loadLedger(dir);
    for (const label of labels) {
      markAccountIneligible(ledger, label, { parkedReason: "auth-dead", lastError: "auth-dead: sign in again" });
    }
    saveLedger(dir, ledger);
  };
  for (const relay of [true, false]) {
    const via = relay ? "relay" : "direct";
    const relayEnv = relay
      ? { AGY_CLIPROXY: "1", AGY_CLIPROXY_URL: "http://127.0.0.1:9", AGY_CLIPROXY_API_KEY: "relay-test-key" }
      : { AGY_CLIPROXY: "0" };
    {
      const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["m1", "m2"], { seedModels: false });
      parkAll(dir, ["m1", "m2"]);
      const directHome = join(dir, "direct-home");
      mkdirSync(directHome, { recursive: true });
      const w = spawnAcpWrapperWorker(t, dir, {
        HOME: directHome,
        AGY_PATH: fakeBin,
        AGY_ACCOUNTS: "1",
        AGY_QUOTA_PROBE: "0",
        AGY_FAKE_TRANSCRIPT: transcript,
        AGY_FAKE_CONTROL: fakeCtl,
        AGY_FAKE_RECORD_ENV: "HOME,GEMINI_API_KEY",
        ...relayEnv,
      });
      await w.init();
      w.send({ jsonrpc: "2.0", id: 1, method: "model/list", params: { cwd: ws } });
      await waitFor(() => w.replies(1).length === 1, 30_000, `ACP ${via}: model/list reply`);
      assert.equal(w.replies(1)[0].error, undefined, JSON.stringify(w.replies(1)[0].error));
      const rows = readNdjson(transcript);
      assert.equal(rows.filter((l) => l.home === "m1" || l.home === "m2").length, 0,
        `ACP ${via}: 0 agy runs on the parked m1 and m2: ${JSON.stringify(rows.map((l) => ({ home: l.home, m: l.__models, method: l.method })))}`);
      const models = rows.filter((l) => l.__models === true);
      assert.equal(models.length, 1, `ACP ${via}: \`agy models\` runs once: ${JSON.stringify(models)}`);
      if (relay) {
        assert.equal(basename(models[0].__env.HOME ?? ""), "cliproxy-home", "ACP relay: the probe runs in the relay home");
        assert.equal(models[0].__env.GEMINI_API_KEY, "relay-test-key", "ACP relay: the probe carries the relay key");
      } else {
        assert.equal(models[0].__env.HOME, directHome, "ACP direct: the probe runs in the bridge's own HOME");
        assert.equal(models[0].__env.GEMINI_API_KEY, null, "ACP direct: no relay key");
      }
      assert.ok(w.replies(1)[0].result.models.length > 0, `ACP ${via}: model/list names the probed models`);
      const logText = readFileSync(join(dir, "acp-wrapper.log"), "utf8");
      assert.doesNotMatch(logText, /models query skipped/u, `ACP ${via}: the catalog query is not skipped`);
      w.close();
    }
    {
      const { dir, ws, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["s1", "s2"]);
      parkAll(dir, ["s1", "s2"]);
      const directHome = join(dir, "direct-home");
      mkdirSync(directHome, { recursive: true });
      const w = spawnAcpWrapperWorker(t, dir, {
        HOME: directHome,
        AGY_TRANSPORT: "stream-json",
        AGY_PATH: fakeBin,
        AGY_ACCOUNTS: "1",
        AGY_QUOTA_PROBE: "0",
        AGY_FAKE_TRANSCRIPT: transcript,
        AGY_FAKE_CONTROL: fakeCtl,
        AGY_FAKE_RECORD_ENV: "HOME,GEMINI_API_KEY",
        ...relayEnv,
      });
      w.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { hostId: "h", workspaceRoot: ws, pluginDataDir: dir } });
      await waitFor(() => w.replies(1).length === 1, 10_000, "sj init");
      w.send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { cwd: ws } });
      await waitFor(() => w.replies(2).length === 1, 15_000, `stream-json ${via}: model/list reply`);
      assert.equal(w.replies(2)[0].error, undefined, JSON.stringify(w.replies(2)[0].error));
      const rows = readNdjson(transcript);
      assert.equal(rows.filter((l) => l.home === "s1" || l.home === "s2").length, 0,
        `stream-json ${via}: 0 agy runs on the parked s1 and s2`);
      const models = rows.filter((l) => l.__models === true);
      assert.equal(models.length, 1, `stream-json ${via}: \`agy models\` runs once: ${JSON.stringify(models)}`);
      if (relay) {
        assert.equal(basename(models[0].__env.HOME ?? ""), "cliproxy-home", "stream-json relay: the probe runs in the relay home");
        assert.equal(models[0].__env.GEMINI_API_KEY, "relay-test-key", "stream-json relay: the probe carries the relay key");
      } else {
        assert.equal(models[0].__env.HOME, directHome, "stream-json direct: the probe runs in the bridge's own HOME");
        assert.equal(models[0].__env.GEMINI_API_KEY, null, "stream-json direct: no relay key");
      }
      w.close();
    }
  }
});

// ---------------------------------------------------------------------------
// §3.1 «Локальные аккаунты спутника», §3.3: on a satellite a working local
// HOME outside the owner's canonical list — no shared record (v1 or v2), or an
// archived owner record — is selected, passes the launch and send barriers
// (wrapper pre-admission, shim, stream-json spawn gate) and runs the turn; an
// archived record the owner disabled gets zero launches.
// ---------------------------------------------------------------------------

const fakeStreamScript = join(here, "fake-agy.mjs");
const v1Row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });

/** A v2 shared file as the owner commits it: `own1` visible, `arc` archived (no owner HOME). */
function ownerV2Shared(t, { arcEnabled }) {
  const owner = mkdtempSync(join(tmpdir(), "agy-admit-owner-"));
  t.after(() => rmSync(owner, { recursive: true, force: true }));
  const cli = join(owner, "accounts", "own1", ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), "tok-own1");
  writeFileSync(join(owner, "accounts-state.json"), JSON.stringify({ accounts: {
    own1: v1Row({ priority: 10 }),
    arc: v1Row({ priority: arcEnabled ? 10 : 0 }),
  } }));
  mutatePoolState(owner, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
  const state = JSON.parse(readFileSync(join(owner, "accounts-state.json"), "utf8"));
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.accounts.arc.inventoryPresent, false, "arc is archived at the owner");
  assert.equal(state.accounts.arc.enabled, arcEnabled);
  return state;
}

/**
 * A satellite with local HOMEs `homes` (none of them the owner's `own1`) and the
 * given shared file. The fake binary records each launch's HOME, so a launch on
 * a label is visible even before the fake answers.
 */
function satelliteDir(t, homes, sharedState, { stream }) {
  const { dir, ws, transcript, fakeCtl } = setupPoolDir(t, []);
  for (const label of homes) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `tok-${label}`);
  }
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(sharedState));
  writeFileSync(join(dir, "pool-satellite"), "1\n");
  const now = Date.now();
  const models = {};
  for (const label of homes) {
    models[label] = {
      raw: [{ id: "fake-model", displayName: "Fake" }, { id: "gemini-4-neon", displayName: "Neon" }],
      families: ["fake-model", "gemini-4-neon"], unsupported: {}, atMs: now,
    };
  }
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts: models }));
  const launches = join(dir, "launches.ndjson");
  const fakeBin = join(dir, "fake-agy-recording");
  // The account HOME: ACP passes --gemini-dir <home>/.gemini, stream-json sets HOME.
  writeFileSync(fakeBin,
    `#!/bin/sh\nh="$HOME"; prev=""\nfor a in "$@"; do [ "$prev" = "--gemini-dir" ] && h="$(dirname "$a")"; prev="$a"; done\n` +
    `printf '{"home":"%s","arg":"%s"}\\n' "$(basename "$h")" "$1" >> "${launches}"\n` +
    `exec "${process.execPath}" "${stream ? fakeStreamScript : fakeAcpScript}" "$@"\n`);
  chmodSync(fakeBin, 0o755);
  const sharedBytes = readFileSync(join(dir, "accounts-state.json"), "utf8");
  return { dir, ws, transcript, fakeCtl, fakeBin, launches, sharedBytes };
}

/** thread/start + one turn/start; returns the start reply and what reached the fake. */
async function runOneTurn(t, sat, { stream }) {
  const w = spawnAcpWrapperWorker(t, sat.dir, {
    ...(stream ? { AGY_TRANSPORT: "stream-json" } : {}),
    AGY_PATH: sat.fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_FAKE_TRANSCRIPT: sat.transcript,
    AGY_FAKE_CONTROL: sat.fakeCtl,
  });
  await w.init();
  w.send({
    jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId: "t-local", cwd: sat.ws, options: fullOpts(), instructionMode: "append" },
  });
  await waitFor(() => w.replies(1).length === 1, 20_000, "local thread/start reply");
  const start = w.replies(1)[0];
  if (start.result !== undefined) {
    w.send({
      jsonrpc: "2.0", id: 2, method: "turn/start",
      params: {
        threadId: "t-local", providerThreadId: start.result.providerThreadId,
        input: [{ type: "text", text: "hello local", mentions: [] }], clientRequestId: creq(), options: fullOpts(),
      },
    });
    await waitFor(() => w.boundaries("t-local").length >= 1, 20_000, "local turn boundary");
  }
  w.close();
  const launched = readNdjson(sat.launches).filter((l) => l.arg !== "models" && l.arg !== "-p" && l.arg !== "--output-format");
  const tx = readNdjson(sat.transcript);
  const prompts = stream
    ? tx.filter((l) => l.event === "user" && String(l.message?.content ?? "").includes("hello local"))
    : tx.filter((l) => l.method === "session/prompt");
  return { start, launched, prompts, tx };
}

for (const stream of [false, true]) {
  const name = stream ? "stream-json" : "ACP";
  test(`satellite-local accounts are admitted on ${name}: no shared record (v1, v2) and an enabled archived record run the turn; a disabled archived record gets 0 launches`, async (t) => {
    // (1) v2, local HOME without a shared record.
    {
      const sat = satelliteDir(t, ["loc"], ownerV2Shared(t, { arcEnabled: true }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `v2 no-record start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "loc"), `v2 no-record launches on loc: ${JSON.stringify(launched)}`);
      assert.equal(prompts.length, 1, "the turn reached the fake agy");
      if (!stream) assert.equal(prompts[0].home, "loc");
      assert.equal(readFileSync(join(sat.dir, "accounts-state.json"), "utf8"), sat.sharedBytes, "shared file untouched");
      const view = readOwnerAdmissionStatus(sat.dir, "loc");
      assert.deepEqual([view.enabled, view.enabledEpoch, view.install ?? null], [true, 0, null]);
    }
    // (2) v2, archived owner record enabled: the record's own enabled/epoch/install.
    {
      const sat = satelliteDir(t, ["arc"], ownerV2Shared(t, { arcEnabled: true }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `archived enabled start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "arc"));
      assert.equal(prompts.length, 1);
      assert.equal(readFileSync(join(sat.dir, "accounts-state.json"), "utf8"), sat.sharedBytes);
    }
    // (3) v2, archived owner record disabled next to a local HOME without record:
    // zero launches on arc, the pick is loc; both barriers deny arc directly.
    {
      const sat = satelliteDir(t, ["arc", "loc"], ownerV2Shared(t, { arcEnabled: false }), { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined);
      assert.equal(launched.filter((l) => l.home === "arc").length, 0, "0 launches on the disabled archived record");
      assert.ok(launched.some((l) => l.home === "loc"), "moved to the local sibling");
      assert.equal(prompts.length, 1);
      const pre = preAdmitAndRegisterShim(sat.dir, { label: "arc", threadId: "t-arc", newSecret: "A".repeat(43) });
      assert.deepEqual([pre.ok, pre.reason], [false, "disabled"], "wrapper pre-admission denies arc");
      const before = readNdjson(sat.launches).length;
      const p = spawnShimDirect({
        AGY_SHIM_ADMISSION_MODE: "pool", AGY_SHIM_REAL_BIN: sat.fakeBin,
        AGY_SHIM_EVENTS: join(sat.dir, "ev-arc.ndjson"), AGY_SHIM_CONTROL: join(sat.dir, "ctl-arc.ndjson"),
        AGY_SHIM_THREAD_ID: "t-arc", AGY_SHIM_NONCE: "narc", AGY_SHIM_SESSION_SECRET: "B".repeat(43),
        AGY_SHIM_ADMISSION_DATA_DIR: sat.dir, AGY_SHIM_ADMISSION_LABEL: "arc",
        AGY_SHIM_ADMISSION_ENABLED_EPOCH: "0", AGY_SHIM_ADMISSION_INSTALL: "null",
      });
      p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await waitFor(() => p.replies(1).length === 1, 5_000, "arc shim init");
      assert.equal(p.replies(1)[0].error?.data?.code, "AGY_ACCOUNT_DISABLED", "the shim barrier denies arc");
      p.proc.stdin.end();
      await waitFor(() => p.getExit() !== null, 5_000, "arc shim exit");
      assert.equal(readNdjson(sat.launches).length, before, "0 agy launches from the shim");
    }
    // (4) v1 shared file, local HOME without a record.
    {
      const sat = satelliteDir(t, ["loc"], { accounts: { own1: v1Row({ priority: 10 }) } }, { stream });
      const { start, launched, prompts } = await runOneTurn(t, sat, { stream });
      assert.ok(start.result !== undefined, `v1 no-record start: ${JSON.stringify(start)}`);
      assert.ok(launched.length >= 1 && launched.every((l) => l.home === "loc"));
      assert.equal(prompts.length, 1);
      const after = readFileSync(join(sat.dir, "accounts-state.json"), "utf8");
      assert.equal(JSON.parse(after).schemaVersion, undefined, "the satellite neither writes nor migrates v1");
      assert.equal(after, sat.sharedBytes);
    }
  });
}

// ---------------------------------------------------------------------------
// Admission in the ADR-0082 branches (account pool spec §6.3 пп. 2, 5). A
// real auth-dead of the owner at session start or wake-up parks it and
// launches a sibling; that launch passes the wrapper pre-admission and the
// shim's spawn barrier like any other. A shim admission denial is not
// auth-dead: no parking, no log lookup, no re-login command. The deferred
// offline thread/resume keeps ADR-0082's offline branch first, and the later
// turn is an ordinary restore of the pinned conversation.
// ---------------------------------------------------------------------------

const AUTH_LOGIN_HINT = /agy --gemini-dir .* login --no-browser/u;
const OFFLINE_ACP_LOG = [
  "W1216 18:54:52.310474     231 browser.go:402] token refresh failed due to network error: Post \"https://oauth2.googleapis.com/token\": dial tcp: lookup oauth2.googleapis.com: no such host",
  "I1216 18:54:52.310543      84 boot.go:103] Silent sign-in failed; session requests fail with auth_required until the client signs in.",
].join("\n");

async function admissionAuthEnv(t, labels) {
  const env = setupPoolDir(t, labels, { strategy: "first" });
  const spawnPause = join(env.dir, "shim-spawn.pause");
  const spawnReady = join(env.dir, "shim-spawn.ready");
  const preadmitPause = join(env.dir, "preadmit.pause");
  const preadmitReady = join(env.dir, "preadmit.ready");
  const w = spawnAcpWrapperWorker(t, env.dir, {
    AGY_PATH: env.fakeBin,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_FAKE_TRANSCRIPT: env.transcript,
    AGY_FAKE_CONTROL: env.fakeCtl,
    AGY_SHIM_TEST_PAUSE_SPAWN_FILE: spawnPause,
    AGY_SHIM_TEST_SPAWN_READY_FILE: spawnReady,
    AGY_TEST_WRAPPER_PREADMIT_PAUSE_FILE: preadmitPause,
    AGY_TEST_WRAPPER_PREADMIT_READY_FILE: preadmitReady,
  });
  await w.init();
  /** Hold the wrapper at its next pre-admission. */
  const armPreadmitPause = () => {
    try { unlinkSync(preadmitReady); } catch {}
    writeFileSync(preadmitPause, "1");
  };
  /** Wait until the wrapper stands at the pre-admission of `label`. */
  const atPreadmit = (label) =>
    waitFor(
      () => existsSync(preadmitReady) && readFileSync(preadmitReady, "utf8").trim() === label,
      15_000,
      `the wrapper holds at the pre-admission of ${label}`,
    );
  const { loadLedger, rememberConversation, saveLedger } = await import("./src/accounts.ts");
  const pin = (providerThreadId, label) => {
    const ledger = loadLedger(env.dir);
    rememberConversation(ledger, providerThreadId, label);
    saveLedger(env.dir, ledger);
  };
  const setControl = (control) => writeFileSync(env.fakeCtl, `${JSON.stringify(control)}\n`);
  const agyRuns = (label) => readNdjson(env.transcript).filter((l) => l.home === label).length;
  const entry = (label) => readOwnerAdmissionStatus(env.dir, label).entry ?? {};
  const warnings = (tid) => w.deltas(tid).filter((d) => d.kind === "provider.warning");
  const wrapperLog = () => {
    const file = join(env.dir, "acp-wrapper.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  /** Wait for the next shim to reach its spawn barrier and consume the signal. */
  const shimAtSpawn = async (label) => {
    await waitFor(() => existsSync(spawnReady), 15_000, `${label}: shim at the spawn barrier`);
    unlinkSync(spawnReady);
  };
  const clearSpawnReport = () => {
    if (existsSync(spawnReady)) unlinkSync(spawnReady);
  };
  /** The HOME of the last shim that reached its spawn barrier, if any. */
  const spawnReportLabel = () => {
    if (!existsSync(spawnReady)) return null;
    const pid = readFileSync(spawnReady, "utf8").trim();
    try {
      const args = execFileSync("ps", ["-o", "args=", "-p", pid], { encoding: "utf8" });
      return /accounts[\\/]([^\\/]+)[\\/]\.gemini/u.exec(args)?.[1] ?? "?";
    } catch {
      return "exited";
    }
  };
  /** Hold the next shim at its spawn barrier; earlier shims' signals are stale. */
  const armSpawnPause = () => {
    if (existsSync(spawnReady)) unlinkSync(spawnReady);
    writeFileSync(spawnPause, "1");
  };
  return {
    ...env, w, spawnPause, preadmitPause, armPreadmitPause, atPreadmit, pin, setControl, agyRuns, entry, warnings, wrapperLog,
    shimAtSpawn, armSpawnPause, clearSpawnReport, spawnReportLabel,
  };
}

const startReq = (w, id, tid, ws) =>
  w.send({ jsonrpc: "2.0", id, method: "thread/start", params: { threadId: tid, cwd: ws, options: fullOpts(), instructionMode: "append" } });
const resumeReq = (w, id, tid, ws, providerThreadId) =>
  w.send({ jsonrpc: "2.0", id, method: "thread/resume", params: { threadId: tid, cwd: ws, providerThreadId, options: fullOpts(), instructionMode: "append" } });
const turnReq = (w, id, tid, providerThreadId, text) =>
  w.send({
    jsonrpc: "2.0",
    id,
    method: "turn/start",
    params: { threadId: tid, providerThreadId, input: [{ type: "text", text, mentions: [] }], clientRequestId: creq(), options: fullOpts() },
  });

test("ACP admission covers the auth-dead sibling and the offline-retry owner; a shim denial is not auth-dead", async (t) => {
  // (1) The owner's real auth-dead on thread/start and, separately, on
  // thread/resume; the picked sibling s1 is disabled in the pause before the
  // wrapper pre-admission and, separately, in the shim's pause before
  // spawn(agy). s1 gets 0 agy runs; the cycle goes on to s2, or without s2
  // the owner's re-login command answers.
  for (const leg of ["start", "resume"]) {
    for (const barrier of ["preadmit", "shim"]) {
      for (const withNext of [true, false]) {
        const name = `${leg}/${barrier}/${withNext ? "next sibling" : "no sibling"}`;
        const e = await admissionAuthEnv(t, withNext ? ["own", "s1", "s2"] : ["own", "s1"]);
        if (leg === "resume") e.pin("conv-own", "own");
        e.setControl(leg === "start"
          ? { startFailByLabel: { own: ["auth-dead"] } }
          : { loadFailByLabel: { own: ["auth-dead"] } });
        e.armSpawnPause();
        if (leg === "start") startReq(e.w, 1, "t-ad", e.ws);
        else resumeReq(e.w, 1, "t-ad", e.ws, "conv-own");
        await e.shimAtSpawn("owner");
        // Hold the wrapper at the next pre-admission: the sibling's.
        e.armPreadmitPause();
        unlinkSync(e.spawnPause);
        await waitFor(() => e.entry("own").parkedReason === "auth-dead", 15_000, `${name}: owner parks`);
        await e.atPreadmit("s1");
        if (barrier === "preadmit") {
          mutatePoolState(e.dir, { kind: "setEnabled", label: "s1", enabled: false });
          unlinkSync(e.preadmitPause);
        } else {
          e.armSpawnPause();
          unlinkSync(e.preadmitPause);
          await e.shimAtSpawn("s1");
          mutatePoolState(e.dir, { kind: "setEnabled", label: "s1", enabled: false });
          unlinkSync(e.spawnPause);
        }
        await waitFor(() => e.w.replies(1).length === 1, 20_000, `${name}: answered`);
        const reply = e.w.replies(1)[0];
        assert.equal(e.agyRuns("s1"), 0, `${name}: 0 agy runs on the disabled sibling`);
        assert.equal(e.entry("s1").parkedReason, undefined, `${name}: the disabled sibling is not parked`);
        assert.equal(e.entry("own").parkedReason, "auth-dead", `${name}: the owner stays parked auth-dead`);
        if (withNext) {
          assert.equal(reply.error, undefined, `${name}: ${JSON.stringify(reply.error)}`);
          assert.ok(e.agyRuns("s2") > 0, `${name}: the cycle goes on to s2`);
        } else {
          const message = reply.error?.message ?? "";
          assert.match(message, AUTH_LOGIN_HINT, `${name}: the owner's re-login command`);
          assert.match(message, /account own lost its Google sign-in/u, `${name}: names the owner`);
          assert.notEqual(reply.error?.data?.code, "AGY_ACCOUNT_DISABLED", `${name}: not the disabled-owner answer`);
        }
        assert.ok(!e.wrapperLog().includes("AGY_SHIM_ACCOUNT_DISABLED"), `${name}: no marker in the log`);
        e.w.close();
      }
    }
  }

  // (2) A shim denial at initialize while a fresh offline line sits in the
  // owner's acp-server log of its previous agy child: the owner is neither
  // parked nor cooled, the answer is no network error and no re-login
  // command, and the denial is handled as a disablement (§6): the resume
  // moves to the sibling; with no sibling the start gets AGY_ACCOUNT_DISABLED.
  {
    const e = await admissionAuthEnv(t, ["own", "s2"]);
    startReq(e.w, 1, "t-deny", e.ws);
    await waitFor(() => e.w.replies(1).length === 1, 15_000, "deny: start");
    const ptid = e.w.replies(1)[0].result.providerThreadId;
    turnReq(e.w, 2, "t-deny", ptid, "pin the conversation");
    await waitFor(() => e.w.boundaries("t-deny").some((b) => b.status === "completed"), 15_000, "deny: first turn");
    const events = readNdjson(join(e.dir, "acp-shim", "events.ndjson"));
    const childPid = events.filter((ev) => ev.t === "prompt-result" && ev.threadId === "t-deny").at(-1)?.childPid;
    assert.ok(Number.isInteger(childPid) && childPid > 0, `prompt-result carries childPid: ${childPid}`);
    const logDir = join(e.dir, "accounts", "own", ".gemini", "antigravity-cli", "log");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, `acp-server-20261216_185452-${childPid}.log`), `${OFFLINE_ACP_LOG}\n`);
    e.w.send({
      jsonrpc: "2.0",
      id: 3,
      method: "thread/stop",
      params: { threadId: "t-deny", providerThreadId: ptid, intent: "release", activeTurnId: null },
    });
    await waitFor(() => e.w.replies(3).length === 1, 10_000, "deny: stop");
    const ownRuns = e.agyRuns("own");

    e.armSpawnPause();
    resumeReq(e.w, 4, "t-deny", e.ws, ptid);
    await e.shimAtSpawn("owner");
    mutatePoolState(e.dir, { kind: "setEnabled", label: "own", enabled: false });
    unlinkSync(e.spawnPause);
    await waitFor(() => e.w.replies(4).length === 1, 20_000, "deny: resume answered");
    const resumed = e.w.replies(4)[0];
    assert.equal(resumed.error, undefined, `deny: ${JSON.stringify(resumed.error)}`);
    assert.equal(e.agyRuns("own"), ownRuns, "deny: 0 agy runs on the denied owner");
    assert.ok(e.agyRuns("s2") > 0, "deny: moved to s2 as a disablement");
    assert.equal(e.entry("own").parkedReason, undefined, "deny: the owner is not parked");
    assert.ok((e.entry("own").cooldownUntilMs ?? 0) <= Date.now(), "deny: no cooldown on the owner");
    assert.ok(!/offline OAuth refresh/u.test(e.wrapperLog()), "deny: no offline classification");

    // No sibling: s2 disabled too; a new thread/start picks the re-enabled
    // owner, which is disabled again at the spawn barrier.
    mutatePoolState(e.dir, { kind: "setEnabled", label: "own", enabled: true });
    mutatePoolState(e.dir, { kind: "setEnabled", label: "s2", enabled: false });
    e.armSpawnPause();
    startReq(e.w, 5, "t-deny2", e.ws);
    await e.shimAtSpawn("owner");
    mutatePoolState(e.dir, { kind: "setEnabled", label: "own", enabled: false });
    unlinkSync(e.spawnPause);
    await waitFor(() => e.w.replies(5).length === 1, 20_000, "deny: start answered");
    const denied = e.w.replies(5)[0].error;
    assert.equal(denied?.data?.code, "AGY_ACCOUNT_DISABLED", `deny: ${JSON.stringify(denied)}`);
    assert.doesNotMatch(denied.message, /network error|login --no-browser|auth_required/u);
    assert.doesNotMatch(denied.message, /AGY_SHIM_ACCOUNT_DISABLED/u);
    assert.equal(e.entry("own").parkedReason, undefined);
    assert.ok(!e.wrapperLog().includes("AGY_SHIM_ACCOUNT_DISABLED"));
    e.w.close();
  }

  // (3) A deferred offline thread/resume (auth-network) of the pinned
  // conversation, then the owner is disabled. The keepalive ends in place
  // with the offline warning and no launch; the ordinary turn restores the
  // pinned conversation by the thread/resume row of §6: exactly one move to
  // the sibling, or AGY_ACCOUNT_DISABLED without one. The owner HOME gets no
  // shim and no agy; no parking and no cooldown.
  for (const withSibling of [true, false]) {
    const name = withSibling ? "offline/sibling" : "offline/no sibling";
    const e = await admissionAuthEnv(t, withSibling ? ["own", "s2"] : ["own"]);
    e.pin("conv-off", "own");
    e.setControl({ loadFailByLabel: { own: ["auth-network"] } });
    resumeReq(e.w, 1, "t-off", e.ws, "conv-off");
    await waitFor(() => e.w.replies(1).length === 1, 15_000, `${name}: resume answered`);
    assert.equal(e.w.replies(1)[0].error, undefined, `${name}: the offline resume is deferred`);
    assert.equal(e.entry("own").parkedReason, undefined);
    mutatePoolState(e.dir, { kind: "setEnabled", label: "own", enabled: false });
    const ownRuns = e.agyRuns("own");
    // Every pool shim reports its pid at the spawn barrier: from here on the
    // report tells which HOME a shim was launched for.
    e.clearSpawnReport();

    turnReq(e.w, 2, "t-off", "conv-off", "[orchestrator:keepalive] Проверка кэша.");
    await waitFor(() => e.w.boundaries("t-off").length === 1, 15_000, `${name}: keepalive boundary`);
    assert.equal(e.w.boundaries("t-off")[0].status, "completed", `${name}: keepalive ends in place`);
    assert.ok(e.warnings("t-off").some((x) => /network was unavailable/iu.test(x.summary ?? "")), `${name}: offline warning`);
    assert.equal(e.w.errors("t-off").length, 0, `${name}: no AGY_ACCOUNT_DISABLED for the ping`);
    assert.equal(e.w.replaced("t-off").length, 0, `${name}: no move for the ping`);

    e.setControl({});
    turnReq(e.w, 3, "t-off", "conv-off", "a real turn after the network is back");
    if (withSibling) {
      await waitFor(() => e.w.boundaries("t-off").some((b, i) => i > 0 && b.status === "completed"), 20_000, `${name}: turn on s2`);
      const moves = e.w.replaced("t-off");
      assert.equal(moves.length, 1, `${name}: exactly one move`);
      assert.equal(moves[0].params.contextLost, true);
      assert.ok(e.agyRuns("s2") > 0, `${name}: the turn ran on s2`);
    } else {
      await waitFor(() => e.w.replies(3).length === 1 || e.w.boundaries("t-off").length > 1, 20_000, `${name}: turn answered`);
      const failure = e.w.replies(3)[0]?.error?.message ?? e.w.errors("t-off").at(-1)?.message ?? "";
      assert.match(failure, /Pinned Antigravity account “own” is disabled and no enabled account is available for this model\./u, `${name}: ${failure}`);
      assert.equal(e.w.replaced("t-off").length, 0, `${name}: no move`);
    }
    assert.equal(e.agyRuns("own"), ownRuns, `${name}: 0 agy runs on the disabled owner`);
    assert.equal(
      e.spawnReportLabel(),
      withSibling ? "s2" : null,
      `${name}: no shim launched for the disabled owner`,
    );
    assert.ok(!readShimRows(e.dir).some((r) => r.label === "own"), `${name}: no shim registered for the owner`);
    assert.equal(e.entry("own").parkedReason, undefined, `${name}: no parking`);
    assert.ok((e.entry("own").cooldownUntilMs ?? 0) <= Date.now(), `${name}: no cooldown`);
    e.w.close();
  }

  // (4) The shim's `session-init-error` event and `childPid` in
  // `prompt-result` keep ADR-0082's format; childPid names the agy child
  // whose acp-server log the offline check reads.
  {
    const { dir, fakeBin, transcript, fakeCtl } = setupPoolDir(t, ["own"]);
    writeFileSync(fakeCtl, `${JSON.stringify({ startFailByLabel: { own: ["auth-dead"] } })}\n`);
    const eventsFile = join(dir, "events-adr0082.ndjson");
    const geminiDir = join(dir, "accounts", "own", ".gemini");
    const p = spawnShimDirect({
      AGY_SHIM_ADMISSION_MODE: "direct",
      AGY_SHIM_REAL_BIN: fakeBin,
      AGY_SHIM_EVENTS: eventsFile,
      AGY_SHIM_CONTROL: join(dir, "ctl-adr0082.ndjson"),
      AGY_SHIM_THREAD_ID: "t-fmt",
      AGY_SHIM_NONCE: "nfmt",
      AGY_FAKE_TRANSCRIPT: transcript,
      AGY_FAKE_CONTROL: fakeCtl,
    }, [shimScript, "acp", "--gemini-dir", geminiDir]);
    t.after(() => { try { p.kill("SIGKILL"); } catch {} });
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "fmt: initialize");
    p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: join(dir, "ws"), mcpServers: [] } });
    await waitFor(() => p.replies(2).length === 1, 5_000, "fmt: session/new");
    assert.equal(p.replies(2)[0].error?.message, "Authentication required");
    await waitFor(() => readNdjson(eventsFile).some((ev) => ev.t === "session-init-error"), 5_000, "fmt: session-init-error");
    const initErr = readNdjson(eventsFile).find((ev) => ev.t === "session-init-error");
    assert.deepEqual(Object.keys(initErr).sort(), ["childPid", "error", "method", "nonce", "sessionId", "t", "threadId"]);
    assert.equal(initErr.method, "session/new");
    assert.deepEqual(initErr.error, { code: -32000, message: "Authentication required" });
    assert.ok(Number.isInteger(initErr.childPid) && initErr.childPid > 0);
    assert.ok(
      existsSync(join(geminiDir, "antigravity-cli", "log", `acp-server-20261216_185452-${initErr.childPid}.log`)),
      "childPid names the agy child's acp-server log",
    );
    p.send({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: join(dir, "ws"), mcpServers: [] } });
    await waitFor(() => p.replies(3).length === 1, 5_000, "fmt: second session/new");
    const sessionId = p.replies(3)[0].result.sessionId;
    p.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hello" }] } });
    await waitFor(() => p.replies(4).length === 1, 5_000, "fmt: prompt");
    await waitFor(() => readNdjson(eventsFile).some((ev) => ev.t === "prompt-result"), 5_000, "fmt: prompt-result");
    const promptResult = readNdjson(eventsFile).find((ev) => ev.t === "prompt-result");
    for (const key of ["nonce", "threadId", "sessionId", "childPid", "toolCalls", "usage", "error"]) {
      assert.ok(Object.hasOwn(promptResult, key), `prompt-result keeps ${key}`);
    }
    assert.equal(promptResult.childPid, initErr.childPid, "the same agy child answered both");
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "fmt: exit");
  }
});

// The compaction fallback on a parked owner (pool spec §6.3 п. 2): the
// sibling that takes the seed passes the same admission as every launch. A
// sibling disabled before its pre-admission, or denied by the shim barrier
// on the seed's start, gets no agy run and no parking; the pick goes on to
// the next sibling, or without one the fallback fails with compactParked's
// owner message.
const compactReq = (w, id, tid, providerThreadId) =>
  w.send({
    jsonrpc: "2.0",
    id,
    method: "turn/start",
    params: {
      threadId: tid,
      providerThreadId,
      clientRequestId: creq(),
      options: fullOpts(),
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
const COMPACT_PARKED_OWN =
  "account own lost its Google sign-in (auth_required) and no free pool account can take over the compaction fallback";

test("ACP admission covers the compaction fallback's sibling of an auth-dead owner; a shim denial on the seed skips it", async (t) => {
  for (const barrier of ["preadmit", "shim"]) {
    for (const withNext of [true, false]) {
      const name = `compact/${barrier}/${withNext ? "next sibling" : "no sibling"}`;
      const e = await admissionAuthEnv(t, withNext ? ["own", "s1", "s2"] : ["own", "s1"]);
      startReq(e.w, 1, "t-cmp", e.ws);
      await waitFor(() => e.w.replies(1).length === 1, 15_000, `${name}: start`);
      assert.equal(e.w.replies(1)[0].error, undefined, `${name}: ${JSON.stringify(e.w.replies(1)[0].error)}`);
      const ptid = e.w.replies(1)[0].result.providerThreadId;
      // agy cannot compact; the seed's fresh start on the owner is auth-dead.
      e.setControl({ compactMode: "fail", startFailByLabel: { own: ["auth-dead", "auth-dead", "auth-dead"] } });
      e.armSpawnPause();
      compactReq(e.w, 2, "t-cmp", ptid);
      // The seed respawns the owner's shim: hold it, then hold the wrapper
      // at the next pre-admission — the sibling's.
      await e.shimAtSpawn("owner");
      e.armPreadmitPause();
      unlinkSync(e.spawnPause);
      await waitFor(() => e.entry("own").parkedReason === "auth-dead", 15_000, `${name}: owner parks`);
      await e.atPreadmit("s1");
      if (barrier === "preadmit") {
        mutatePoolState(e.dir, { kind: "setEnabled", label: "s1", enabled: false });
        unlinkSync(e.preadmitPause);
      } else {
        e.armSpawnPause();
        unlinkSync(e.preadmitPause);
        await e.shimAtSpawn("s1");
        mutatePoolState(e.dir, { kind: "setEnabled", label: "s1", enabled: false });
        unlinkSync(e.spawnPause);
      }
      const fallbackFailed = () =>
        e.w.errors("t-cmp").some((x) => (x.message ?? "").includes("no free pool account can take over the compaction fallback"));
      const seedOn = (label) =>
        readNdjson(e.transcript).some((l) => l.home === label && l.method === "session/prompt");
      if (withNext) {
        await waitFor(() => seedOn("s2") || fallbackFailed(), 20_000, `${name}: the seed runs on s2`);
        await sleep(300);
        assert.ok(seedOn("s2"), `${name}: the compaction seed ran on s2`);
        assert.ok(!fallbackFailed(), `${name}: no fallback failure`);
      } else {
        await waitFor(() => e.w.errors("t-cmp").length > 0, 20_000, `${name}: fallback fails`);
        const message = e.w.errors("t-cmp").at(-1).message;
        assert.equal(message, COMPACT_PARKED_OWN, `${name}: compactParked's owner message`);
        assert.doesNotMatch(message, AUTH_LOGIN_HINT, `${name}: no re-login command`);
      }
      assert.equal(e.agyRuns("s1"), 0, `${name}: 0 agy runs on the disabled sibling`);
      assert.equal(e.entry("s1").parkedReason, undefined, `${name}: the disabled sibling is not parked`);
      assert.ok((e.entry("s1").cooldownUntilMs ?? 0) <= Date.now(), `${name}: no cooldown on the disabled sibling`);
      assert.equal(e.entry("own").parkedReason, "auth-dead", `${name}: the owner stays parked auth-dead`);
      assert.ok(
        !e.w.errors("t-cmp").some((x) => x.data?.code === "AGY_ACCOUNT_DISABLED" || /AGY_SHIM_ACCOUNT_DISABLED/u.test(x.message ?? "")),
        `${name}: the denial is not surfaced as a disablement of the thread`,
      );
      assert.ok(!e.wrapperLog().includes("AGY_SHIM_ACCOUNT_DISABLED"), `${name}: no marker in the log`);
      e.w.close();
    }
  }
});

test("ACP shim without node:sqlite answers AGY_SHIM_ADMISSION_ERROR with the minimum Node version at startup and on session/prompt", async (t) => {
  const { dir, ws, fakeBin, transcript } = setupPoolDir(t, ["a1"]);
  const minimum =
    "account pool requires Node >= 22.18.0 (22.x) or >= 23.6.0 (node:sqlite and type stripping without a flag); running v22.17.0";
  // The preload pins the reported version and drops node:sqlite while `gone` exists;
  // `broken` keeps the module but its DatabaseSync throws (an ordinary lock failure).
  const gone = join(dir, "sqlite-gone");
  const broken = join(dir, "sqlite-broken");
  const preload = (runtime) => `
    import { existsSync } from "node:fs";
    Object.defineProperty(process, "version", { value: "v22.17.0" });
    const get = process.getBuiltinModule;
    const missing = ${JSON.stringify(runtime)};
    if (missing === "no-getBuiltinModule" && existsSync(${JSON.stringify(gone)})) delete process.getBuiltinModule;
    else process.getBuiltinModule = (id) => {
      if (id !== "node:sqlite") return get(id);
      if (existsSync(${JSON.stringify(broken)})) {
        return { DatabaseSync: class { constructor() { throw new Error("disk I/O error"); } } };
      }
      if (!existsSync(${JSON.stringify(gone)})) return get(id);
      if (missing === "unknown-builtin") {
        throw Object.assign(new TypeError("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
      }
      return undefined;
    };
  `;
  const spawnPoolShim = (tag, runtime) => {
    const secret = tag.slice(0, 1).toUpperCase().repeat(43);
    const pre = preAdmitAndRegisterShim(dir, { label: "a1", threadId: `t-node-${tag}`, newSecret: secret });
    assert.equal(pre.ok, true, `${tag}: pre-admission`);
    const p = spawnShimDirect(
      {
        AGY_SHIM_ADMISSION_MODE: "pool",
        AGY_SHIM_REAL_BIN: fakeBin,
        AGY_SHIM_EVENTS: join(dir, `events-${tag}.ndjson`),
        AGY_SHIM_CONTROL: join(dir, `ctl-${tag}.ndjson`),
        AGY_SHIM_THREAD_ID: `t-node-${tag}`,
        AGY_SHIM_NONCE: `nnode${tag.length}`,
        AGY_SHIM_SESSION_SECRET: secret,
        AGY_SHIM_ADMISSION_DATA_DIR: dir,
        AGY_SHIM_ADMISSION_LABEL: "a1",
        AGY_SHIM_ADMISSION_ENABLED_EPOCH: String(pre.enabledEpoch),
        AGY_SHIM_ADMISSION_INSTALL: JSON.stringify(pre.install ?? null),
        AGY_FAKE_TRANSCRIPT: transcript,
      },
      ["--import", `data:text/javascript,${encodeURIComponent(preload(runtime))}`, shimScript, "acp"],
    );
    t.after(() => { try { p.kill("SIGKILL"); } catch {} });
    return p;
  };
  const rowsOf = (tag) => readShimRows(dir).filter((r) => r.thread_id === `t-node-${tag}`);

  // Startup: the lock cannot open, so agy never starts and no instance is registered.
  for (const runtime of ["behind-flag", "unknown-builtin", "no-getBuiltinModule"]) {
    writeFileSync(gone, "");
    const tag = `start-${runtime}`;
    const p = spawnPoolShim(tag, runtime);
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, `${tag}: initialize reply`);
    const { error } = p.replies(1)[0];
    assert.equal(error?.data?.code, "AGY_SHIM_ADMISSION_ERROR", tag);
    assert.equal(error.message, `Antigravity account admission check failed: ${minimum}`, tag);
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, `${tag}: exit`);
    assert.equal(p.getExit().code, 78, `${tag}: rejection exit`);
    assert.ok(p.getStderr().includes(`account admission lock failed at startup: ${minimum}`), `${tag}: diag names the version`);
    assert.equal(readNdjson(transcript).length, 0, `${tag}: 0 agy runs`);
    // Pre-admission registers the row at active_seq 0; a shim start would raise it to 1.
    assert.deepEqual(rowsOf(tag).map((r) => r.active_seq), [0], `${tag}: no shim instance started`);
  }

  // An ordinary lock failure keeps the plain message without a version.
  {
    rmSync(gone, { force: true });
    writeFileSync(broken, "");
    const p = spawnPoolShim("plain", "behind-flag");
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "plain: initialize reply");
    assert.deepEqual(p.replies(1)[0].error?.data, { code: "AGY_SHIM_ADMISSION_ERROR" });
    assert.equal(p.replies(1)[0].error.message, "Antigravity account admission check failed");
    assert.ok(!p.getStderr().includes("requires Node"), "plain: diag without a version");
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "plain: exit");
    assert.equal(readNdjson(transcript).length, 0, "plain: 0 agy runs");
    rmSync(broken, { force: true });
  }

  // session/prompt: the module disappears after a normal start; the prompt never reaches agy.
  {
    const p = spawnPoolShim("prompt", "behind-flag");
    p.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await waitFor(() => p.replies(1).length === 1, 5_000, "prompt: initialize reply");
    assert.equal(p.replies(1)[0].error, undefined, "prompt: normal start");
    p.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: ws, mcpServers: [] } });
    await waitFor(() => p.replies(2).length === 1, 5_000, "prompt: session/new");
    const sid = p.replies(2)[0].result.sessionId;
    writeFileSync(gone, "");
    p.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "no sqlite now" }] } });
    await waitFor(() => p.replies(3).length === 1, 5_000, "prompt: reply");
    const { error } = p.replies(3)[0];
    assert.equal(error?.data?.code, "AGY_SHIM_ADMISSION_ERROR");
    assert.equal(error.message, `Antigravity account admission check failed: ${minimum}`);
    assert.equal(
      readNdjson(transcript).filter((m) => m.method === "session/prompt").length,
      0,
      "prompt: agy never sees the prompt",
    );
    p.proc.stdin.end();
    await waitFor(() => p.getExit() !== null, 5_000, "prompt: exit");
    rmSync(gone, { force: true });
  }
});

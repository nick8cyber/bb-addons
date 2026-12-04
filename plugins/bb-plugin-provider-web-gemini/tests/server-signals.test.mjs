import "./fixtures/test-watchdog.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = join(pluginRoot, "acp-server.mjs");

function cleanBaseEnv(stateDir) {
  const env = { ...process.env, WEB_GEMINI_STATE_DIR: stateDir };
  delete env.BB_THREAD_ID;
  return env;
}

async function waitFor(messages, predicate, label, child, stderr = () => "") {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const found = messages.find(predicate);
    if (found) return found;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited while waiting for ${label}: ${stderr()}`);
    }
    await delay(25);
  }
  throw new Error(`timeout waiting for ${label}: ${stderr()}`);
}

test("signal handlers belong to the started server", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "wg-server-signals-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const importCheck = join(tmp, "import-check.mjs");
  writeFileSync(importCheck, `
const beforeTerm = process.listenerCount("SIGTERM");
const beforeInt = process.listenerCount("SIGINT");
await import(${JSON.stringify(new URL("./fixtures/isolated-server.mjs", import.meta.url).href)});
if (process.listenerCount("SIGTERM") !== beforeTerm || process.listenerCount("SIGINT") !== beforeInt) process.exit(3);
`);
  const importResult = spawnSync(process.execPath, [importCheck], {
    env: cleanBaseEnv(tmp), encoding: "utf8",
  });
  assert.equal(importResult.status, 0, importResult.stderr || importResult.stdout);

  const poolFile = join(tmp, "pool.json");
  writeFileSync(poolFile, JSON.stringify({ accounts: [{ id: "signal-account", profileDir: join(tmp, "profile"), cdpPort: 9222, priority: 10 }] }));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...cleanBaseEnv(tmp),
      WEB_GEMINI_FAKE: "1",
      WEB_GEMINI_FAKE_DELAY_MS: "1200",
      WEB_GEMINI_POOL_FILE: poolFile,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const messages = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try { messages.push(JSON.parse(line)); } catch {}
  });
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");

  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  await waitFor(messages, (message) => message.id === 1, "initialize", child, () => stderr);
  send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmp } });
  const created = await waitFor(messages, (message) => message.id === 2, "session/new", child, () => stderr);
  const sessionId = created.result.sessionId;
  send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hold the lease" }] } });
  await waitFor(messages, (message) => message.method === "session/update", "prompt update", child, () => stderr);

  const statePath = join(tmp, "accounts-state.json");
  assert.ok(existsSync(statePath), "state file must exist while the fake prompt holds a lease");
  const before = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(before.leases?.["signal-account"]?.pid, child.pid);

  const exitEvents = once(child, "exit");
  child.kill("SIGTERM");
  const [code, signal] = await Promise.race([
    exitEvents,
    delay(10_000).then(() => { throw new Error("server did not exit after SIGTERM"); }),
  ]);
  assert.equal(code, 0, `stderr: ${stderr}`);
  assert.equal(signal, null);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(after.leases ?? {}, {});
});

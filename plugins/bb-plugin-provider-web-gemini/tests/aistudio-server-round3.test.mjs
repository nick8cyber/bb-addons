import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const driver = path.join(root, "tests", "test-driver.js");
const { BB_THREAD_ID: inheritedThread, ...testEnv } = process.env;

function rpc(proc) {
  const lines = [];
  let buf = "";
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) { try { lines.push(JSON.parse(line)); } catch {} }
    }
  });
  const send = (msg) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const wait = async (id, timeout = 20_000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      const i = lines.findIndex((x) => x.id === id);
      if (i >= 0) return lines.splice(i, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timeout waiting for ACP response ${id}`);
  };
  return { send, wait, lines };
}

test("journal conversation IDs belong to one transport", async () => {
  const { conversationForSite } = await import("../src/turn-journal.mjs");
  const old = { convId: "old-web" };
  const saved = { convId: "temporary-conversation", site: "aistudio" };
  assert.equal(conversationForSite(old, "aistudio"), null);
  assert.equal(conversationForSite(old, "gemini"), old.convId);
  assert.equal(conversationForSite(saved, "gemini"), null);
  assert.equal(conversationForSite(saved, "aistudio"), saved.convId);
});

test("AI Studio server tool round keeps conversation, files and Drive warning separate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-server-round3-"));
  const notes = path.join(dir, "notes");
  fs.mkdirSync(notes);
  const secret = path.join(notes, "secret.txt");
  fs.writeFileSync(secret, "SERVER_ROUND3_SECRET");
  const pool = path.join(dir, "pool.json");
  fs.writeFileSync(pool, JSON.stringify({ accounts: [{ id: "mock", cdpPort: 9232, profileDir: dir }] }));
  const calls = path.join(dir, "calls.jsonl");
  const proc = spawn(process.execPath, [path.join(root, "acp-server.mjs")], {
    cwd: root,
    env: {
      ...testEnv,
      WEB_GEMINI_SITE: "aistudio",
      WEB_GEMINI_STATE_DIR: dir,
      WEB_GEMINI_POOL_FILE: pool,
      WEB_GEMINI_DRIVER_MODULE: driver,
      WEB_GEMINI_TEST_DRIVER_MODE: "aistudio_tools",
      WEB_GEMINI_TEST_DRIVER_LOG: calls,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const r = rpc(proc);
  try {
    r.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await r.wait(1);
    r.send({ id: 2, method: "session/new", params: { cwd: dir } });
    const sessionId = (await r.wait(2)).result.sessionId;
    r.send({ id: 7, method: "session/set_mode", params: { sessionId, modeId: "write" } });
    assert.match(JSON.stringify((await r.wait(7)).error), /AI Studio provider is read-only/);
    r.send({ id: 3, method: "session/set_config_option", params: { sessionId, configId: "aistudio_files", value: "upload" } });
    const configured = await r.wait(3);
    assert.ok(configured.result.configOptions.some((x) => x.id === "aistudio_files" && x.currentValue === "upload"));
    r.send({
      id: 4,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [
          { type: "text", text: "ROUND2: read notes/secret.txt and return the secret." },
          { type: "resource_link", uri: pathToFileURL(secret).href, name: "secret.txt" },
        ],
      },
    });
    const response = await r.wait(4, 30_000);
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response));
    const updates = r.lines.filter((x) => x.method === "session/update").map((x) => x.params.update);
    const warning = updates.find((x) => x.sessionUpdate === "tool_call" && /Google Drive/.test(x.title || ""));
    assert.ok(warning, "Drive warning must be a separate tool update");
    assert.ok(!updates.some((x) => x.sessionUpdate === "agent_message_chunk" && /Google Drive/.test(x.content?.text || "")));
    const logged = fs.readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(logged.length, 2);
    assert.equal(logged[0].isNewChat, true);
    assert.equal(logged[1].isNewChat, false);
    assert.equal(logged[0].convId, null);
    assert.equal(logged[1].convId, "mock-aistudio-conv");
    assert.ok(logged[0].files?.some((x) => String(x).endsWith("secret.txt")));
    assert.ok(updates.some((x) => x.content?.text?.includes("FINAL_SECRET READ_OK")));
  } finally {
    proc.stdin.end();
    await new Promise((resolve) => proc.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server accepts the next ordinary prompt after cancellation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-server-cancel-"));
  const pool = path.join(dir, "pool.json");
  fs.writeFileSync(pool, JSON.stringify({ accounts: [{ id: "mock", cdpPort: 9232, profileDir: dir }] }));
  const proc = spawn(process.execPath, [path.join(root, "acp-server.mjs")], {
    cwd: root,
    env: { ...testEnv, WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_STATE_DIR: dir, WEB_GEMINI_POOL_FILE: pool, WEB_GEMINI_DRIVER_MODULE: driver, WEB_GEMINI_TEST_DRIVER_MODE: "slow_cancel", WEB_GEMINI_TEST_CLEANUP_MS: "15500" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const r = rpc(proc);
  try {
    r.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } }); await r.wait(1);
    r.send({ id: 2, method: "session/new", params: { cwd: dir } });
    const sessionId = (await r.wait(2)).result.sessionId;
    r.send({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "long" }] } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    r.send({ method: "session/cancel", params: { sessionId } });
    await new Promise((resolve) => setTimeout(resolve, 15100));
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, "accounts-state.json"), "utf8"));
    assert.equal(ledger.leases.mock?.pid, proc.pid);
    const cancelled = await r.wait(3);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "accounts-state.json"), "utf8")).leases, {});
    assert.equal(cancelled.result?.stopReason, "cancelled");
    r.send({ id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "next" }] } });
    const next = await r.wait(4, 10_000);
    assert.equal(next.result?.stopReason, "end_turn", JSON.stringify(next));
  } finally {
    proc.stdin.end();
    await new Promise((resolve) => proc.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

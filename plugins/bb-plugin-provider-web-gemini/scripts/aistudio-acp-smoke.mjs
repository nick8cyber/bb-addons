#!/usr/bin/env node
// Start acp-server.mjs by hand (no bb, nothing installed) with WEB_GEMINI_SITE=aistudio and send one prompt
// over ACP. The child acquires and renews the real account lease for its entire driver call.
//
//   node scripts/aistudio-acp-smoke.mjs --account acc1 --model flash-lite --thinking low --text "2+2?"
//        [--prompt-file review.md --bb-thread-id ID --cwd PATH] [--timeout-min 20]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const shared = [ "provider-web-gemini", "provider-argon" ].map((id) => path.join(os.homedir(), ".bb", "plugins", id)).find((p) => fs.existsSync(p));
if (!shared) throw new Error("Shared account state is missing");
const { values: a } = parseArgs({
  options: {
    account: { type: "string" }, model: { type: "string", default: "flash-lite" }, thinking: { type: "string", default: "low" },
    text: { type: "string", default: "Reply with the single word: OK" }, headless: { type: "string", default: "xvfb" },
    pool: { type: "string", default: path.join(shared, "pool.json") },
    "timeout-min": { type: "string", default: "20" },
    cwd: { type: "string", default: "/tmp" },
    "prompt-file": { type: "string" },
    "bb-thread-id": { type: "string" },
  },
});
if (!a.account) { console.error("usage: node scripts/aistudio-acp-smoke.mjs --account ID [--model flash-lite] [--thinking low] [--text ...]"); process.exit(2); }
if (a.headless !== "xvfb") throw new Error("AI Studio requires --headless xvfb");
const prompt = a["prompt-file"] ? fs.readFileSync(a["prompt-file"], "utf8") : a.text;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pool = JSON.parse(fs.readFileSync(a.pool, "utf8"));
const acc = (pool.accounts || []).find((x) => x.id === a.account);
if (!acc) { console.error(`account ${a.account} not in ${a.pool}`); process.exit(2); }
const state = shared;
if (fs.realpathSync(a.pool) !== fs.realpathSync(path.join(state, "pool.json"))) {
  throw new Error("Smoke requires the shared pool and its lease ledger");
}
const env = { ...process.env, WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_STATE_DIR: state, WEB_GEMINI_POOL_FILE: a.pool, WEB_GEMINI_HEADLESS: "xvfb" };
delete env.BB_THREAD_ID;
const args = [path.join(root, "acp-server.mjs"), "--session-access=read-only"];
if (a["bb-thread-id"]) args.push("--bb-thread-id=" + a["bb-thread-id"]);
const proc = spawn(process.execPath, args, { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
const lines = [];
let buf = "";
proc.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) try { lines.push(JSON.parse(l)); } catch {} } });
proc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
const send = (o) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const waitFor = async (pred, ms) => { const t = Date.now(); for (;;) { const i = lines.findIndex(pred); if (i >= 0) return lines.splice(i, 1)[0]; if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 100)); } };

let code = 0;
try {
  send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
  await waitFor((l) => l.id === 1, 15000);
  send({ id: 2, method: "session/new", params: { cwd: a.cwd } });
  const session = await waitFor((l) => l.id === 2, 15000);
  if (session.error) throw new Error(session.error.message);
  const sid = session.result.sessionId;
  send({ id: 3, method: "session/set_model", params: { sessionId: sid, modelId: a.model } });
  await waitFor((l) => l.id === 3, 15000);
  send({ id: 4, method: "session/set_config_option", params: { sessionId: sid, configId: "thought_level", value: a.thinking } });
  await waitFor((l) => l.id === 4, 15000);
  send({ id: 6, method: "session/set_config_option", params: { sessionId: sid, configId: "account", value: a.account } });
  const selected = await waitFor((l) => l.id === 6, 15000);
  if (selected.error) throw new Error(selected.error.message);
  const t0 = Date.now();
  send({ id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: prompt }] } });
  const res = await waitFor((l) => l.id === 5, Number(a["timeout-min"]) * 60_000);
  const chunks = lines.filter((l) => l.method === "session/update" && l.params?.update?.sessionUpdate === "agent_message_chunk").map((l) => l.params.update.content?.text || "").join("");
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - t0) / 1000), stopReason: res.result?.stopReason ?? null, error: res.error ?? null, answer: chunks }, null, 2));
  if (res.error) code = 1;
} catch (e) {
  console.error("smoke failed:", e.message);
  code = 1;
} finally {
  try { proc.kill("SIGTERM"); } catch {}
  if (proc.exitCode === null && proc.signalCode === null) await new Promise((resolve) => proc.once("exit", resolve));
}
process.exit(code);

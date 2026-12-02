#!/usr/bin/env node
// Start acp-server.mjs by hand (no bb, nothing installed) with WEB_GEMINI_SITE=aistudio and send one prompt
// over the ACP stdio protocol, exactly as bb's provider would. Uses a throw-away state dir with a pool that
// holds one account copied from the real pool file (read only); the real state dir is never written.
//
//   node scripts/aistudio-acp-smoke.mjs --account g2 --model flash-lite --thinking low --text "2+2?"
//        [--headless xvfb] [--pool ~/.bb/plugins/provider-web-gemini/pool.json] [--timeout-min 20]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const { values: a } = parseArgs({
  options: {
    account: { type: "string" }, model: { type: "string", default: "flash-lite" }, thinking: { type: "string", default: "low" },
    text: { type: "string", default: "Reply with the single word: OK" }, headless: { type: "string", default: "xvfb" },
    pool: { type: "string", default: path.join(os.homedir(), ".bb/plugins/provider-web-gemini/pool.json") },
    "timeout-min": { type: "string", default: "20" },
    cwd: { type: "string", default: "/tmp" },
  },
});
if (!a.account) { console.error("usage: node scripts/aistudio-acp-smoke.mjs --account ID [--model flash-lite] [--thinking low] [--text ...]"); process.exit(2); }
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pool = JSON.parse(fs.readFileSync(a.pool, "utf8"));
const acc = (pool.accounts || []).find((x) => x.id === a.account);
if (!acc) { console.error(`account ${a.account} not in ${a.pool}`); process.exit(2); }
const state = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-acp-smoke-"));
fs.writeFileSync(path.join(state, "pool.json"), JSON.stringify({ accounts: [acc] }));

const env = { ...process.env, WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_STATE_DIR: state, WEB_GEMINI_POOL_FILE: path.join(state, "pool.json"), WEB_GEMINI_HEADLESS: a.headless };
delete env.BB_THREAD_ID;
const proc = spawn(process.execPath, [path.join(root, "acp-server.mjs")], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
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
  const sid = (await waitFor((l) => l.id === 2, 15000)).result.sessionId;
  send({ id: 3, method: "session/set_model", params: { sessionId: sid, modelId: a.model } });
  await waitFor((l) => l.id === 3, 15000);
  send({ id: 4, method: "session/set_config_option", params: { sessionId: sid, configId: "thought_level", value: a.thinking } });
  await waitFor((l) => l.id === 4, 15000);
  const t0 = Date.now();
  send({ id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: a.text }] } });
  const res = await waitFor((l) => l.id === 5, Number(a["timeout-min"]) * 60_000);
  const chunks = lines.filter((l) => l.method === "session/update" && l.params?.update?.sessionUpdate === "agent_message_chunk").map((l) => l.params.update.content?.text || "").join("");
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - t0) / 1000), stopReason: res.result?.stopReason ?? null, error: res.error ?? null, answer: chunks }, null, 2));
  if (res.error) code = 1;
} catch (e) {
  console.error("smoke failed:", e.message);
  code = 1;
} finally {
  try { proc.kill("SIGTERM"); } catch {}
  console.error(`throw-away state dir: ${state}`);
}
process.exit(code);

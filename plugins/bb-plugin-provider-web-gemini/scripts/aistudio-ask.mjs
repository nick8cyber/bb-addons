#!/usr/bin/env node
// Send one prompt (a file) to a model through aistudio.google.com using an account of the shared pool,
// and save the answer. Same pool, leases and Chrome handling as the provider.
//
//   node scripts/aistudio-ask.mjs --prompt-file spec-audit.md --out result-aistudio
//        [--account acc1] [--model neon] [--thinking high] [--headless xvfb]
//        [--no-temporary] [--grounding] [--wait-min 0] [--stall-min 30] [--max-min 60]
//
// Writes <out>.md (answer, Markdown), <out>-meta.json (settings seen on the page, timings, account),
// <out>.log (progress). Failure evidence follows shared state retention.
// Exit code: 0 answer saved, 1 failed (kind in the log/meta), 3 no free account within --wait-min.
// Real accounts use the installed plugin's lease ledger.
import fs from "node:fs";
import path from "node:path";
import { maskForWeb } from "../src/web-tools.mjs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { loadPool, withStateLock, pickBackendFromState, acquireInState, releaseLease, resolveDefaultStateDir } from "../acp-server.mjs";

const require = createRequire(import.meta.url);
const driver = require("../src/aistudio-driver.js");

const { values: a } = parseArgs({
  options: {
    "prompt-file": { type: "string" }, out: { type: "string" }, account: { type: "string" },
    model: { type: "string", default: "neon" }, thinking: { type: "string", default: "high" },
    headless: { type: "string" }, "no-temporary": { type: "boolean", default: false }, grounding: { type: "boolean", default: false },
    "wait-min": { type: "string", default: "0" }, "stall-min": { type: "string", default: "30" }, "max-min": { type: "string", default: "60" },
  },
});
if (!a["prompt-file"] || !a.out) {
  console.error("usage: node scripts/aistudio-ask.mjs --prompt-file FILE --out PREFIX [--account ID] [--model neon] [--thinking high] [--headless xvfb] [--no-temporary] [--grounding] [--wait-min N]");
  process.exit(2);
}
const out = path.resolve(a.out);
fs.mkdirSync(path.dirname(out), { recursive: true });
const log = (m) => { const l = `${new Date().toISOString()} ${m}\n`; fs.appendFileSync(out + ".log", l); process.stderr.write(l); };
const stateDirNote = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || "(default plugin state dir)";
const shared = fs.realpathSync(resolveDefaultStateDir());
if (fs.realpathSync(process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || shared) !== shared ||
    fs.realpathSync(process.env.WEB_GEMINI_POOL_FILE || process.env.ARGON_POOL_FILE || path.join(shared, "pool.json")) !== fs.realpathSync(path.join(shared, "pool.json"))) {
  throw new Error("Account commands require the shared pool and lease ledger");
}

driver.resolveModelId(a.model, { allowExplicitModelId: true });
driver.baseUrl();
const poolModel = Object.hasOwn(driver.MODEL_IDS, a.model) ? a.model : null;
const { backends: allBackends, settings: poolSettings } = loadPool();
const backends = allBackends.filter((b) => !a.account || b.id === a.account);
if (!backends.length) { log(`ERROR no pool account${a.account ? ` "${a.account}"` : ""} in ${stateDirNote}`); process.exit(1); }
const owner = `${process.pid}:aistudio-ask`;

// take a lease the way the provider does; wait up to --wait-min for a free account
let backend = null;
const deadline = Date.now() + Number(a["wait-min"]) * 60_000;
for (;;) {
  const r = withStateLock((state) => {
    const p = pickBackendFromState(
      state,
      null,
      owner,
      Date.now(),
      poolModel,
      backends,
      shared,
      "aistudio",
      { poolSettings: a.account ? null : poolSettings },
    );
    if (p.backend) acquireInState(state, p.backend, owner, Date.now(), "aistudio", poolModel);
    return p;
  });
  if (r.backend) { backend = r.backend; break; }
  if (r.poolUnreadable || r.noneAllowed) {
    log(`ERROR account unavailable: accounts=${r.poolUnreadable ? "pool-unreadable" : "none-allowed"}`);
    process.exit(1);
  }
  if (Date.now() >= deadline) { log(`NO FREE ACCOUNT: ${JSON.stringify(r)}`); process.exit(3); }
  log(`waiting for a free account: ${JSON.stringify(r)}`);
  await new Promise((res) => setTimeout(res, 15_000));
}
log(`leased account ${backend.id} (cdp ${backend.cdp}, profile ${backend.profileDir || backend.profile}), state dir: ${stateDirNote}`);
const renew = setInterval(() => {
  try { withStateLock((s) => { if (s.leases?.[backend.id]?.pid === process.pid) s.leases[backend.id].acquiredMs = Date.now(); }); } catch {}
}, 60_000);
renew.unref?.();

let code = 0;
try {
  const prompt = fs.readFileSync(a["prompt-file"], "utf8");
  const res = await driver.sendPrompt({
    prompt, model: a.model, allowExplicitModelId: true, thinking: a.thinking, isNewChat: true, headless: a.headless || process.env.WEB_GEMINI_HEADLESS || null,
    profile: backend.profileDir || backend.profile || backend.id, cdpPort: backend.cdp, accountId: backend.id,
    stateDir: shared,
    temporary: !a["no-temporary"], grounding: a.grounding, screenshotDir: path.join(shared, "screenshots"),
    stallMs: Number(a["stall-min"]) * 60_000, maxMs: Number(a["max-min"]) * 60_000,
    maskText: maskForWeb,
    onEvent: (e) => log(maskForWeb(e.msg)),
  });
  fs.writeFileSync(out + ".md", res.text);
  fs.writeFileSync(out + "-meta.json", JSON.stringify({ ...res.meta, account: backend.id, finishedAt: new Date().toISOString(), answerChars: res.text.length }, null, 2) + "\n");
  log(`saved ${out}.md (${res.text.length} chars)`);
} catch (e) {
  log(`ERROR ${e.kind || e.code || e.name}: ${maskForWeb(String(e.message)).slice(0, 400)}`);
  fs.writeFileSync(out + "-meta.json", JSON.stringify({ account: backend.id, error: { kind: e.kind || null, code: e.code || null, message: maskForWeb(String(e.message)).slice(0, 400) }, finishedAt: new Date().toISOString() }, null, 2) + "\n");
  code = 1;
} finally {
  clearInterval(renew);
  await releaseLease(backend.id);
  log(`released account ${backend.id}`);
}
process.exit(code);

import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const isolated = fileURLToPath(new URL("./isolated-server.mjs", import.meta.url));
const driver = fileURLToPath(new URL("../../src/aistudio-driver.js", import.meta.url));
export const threadId = "t" + "hr_studiotest";
const projectId = "p" + "roj_studio";
const text = (value) => ({ type: "text", text: value });
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));

export function studioWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "studio-acp-"));
  const state = join(dir, "state");
  const cwd = join(dir, "repo");
  mkdirSync(state);
  mkdirSync(cwd);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, state, cwd };
}

export async function studioServer(t, {
  workspace = studioWorkspace(t), task = false, accounts = ["a"], env = {}, settings, model,
} = {}) {
  const { dir, state, cwd } = workspace;
  const launch = mkdtempSync(join(dir, "launch-"));
  const ledger = join(state, "accounts-state.json");
  const calls = join(launch, "calls.jsonl");
  const cli = join(launch, "bb-fixture");
  const entry = join(launch, "start.mjs");
  const thread = { thread: { id: threadId, projectId, originPluginId: "orchestrator" }, environment: { path: cwd } };
  const q = JSON.stringify;
  writeFileSync(cli, `#!${process.execPath}
const fs = require("node:fs");
const [area, action, arg, id, flag, destination] = process.argv.slice(2);
if (area === "thread" && action === "show" && arg === ${q(threadId)}) {
  console.log(${q(q(thread))});
} else if (area === "tasks" && action === "show") {
  console.log(JSON.stringify({ task: { key: arg }, project: { linkedBbProjectId: ${q(projectId)} },
    taskThreads: [{ threadId: ${q(threadId)} }], attachments: [{ id: "01H00000000000000000000001", fileName: "quota-notes.md" }] }));
} else if (area === "tasks" && action === "attachment" && id === "01H00000000000000000000001" && flag === "--out") {
  if (process.env.FIXTURE_ATTACHMENT_BODY === undefined) process.exitCode = 2;
  else fs.writeFileSync(destination, "a".repeat(Number(process.env.FIXTURE_ATTACHMENT_BODY)));
} else process.exitCode = 2;
`, { mode: 0o700 });
  writeFileSync(join(state, "pool.json"), q({ accounts: accounts.map((id, i) => ({ id, cdpPort: 19420 + i, profileDir: cwd })) }));
  if (settings) writeFileSync(join(state, "inner-agent.json"), q(settings));
  writeFileSync(entry, `
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { server } from ${q(isolated)};
const { AiStudioError } = createRequire(import.meta.url)(${q(driver)});
const ledger = ${q(ledger)};
let count = 0;
server.startServer({ webDriver: { async sendPrompt(options) {
  const { accountId, convId, isNewChat, model, prompt, fileMode, unavailableBudgetMs, unavailableRetries } = options;
  const call = { accountId, convId, isNewChat, model, prompt, fileMode, unavailableBudgetMs, unavailableRetries, count: ++count,
    files: (options.files ?? []).map((file) => readFileSync(file, "utf8")) };
  appendFileSync(${q(calls)}, JSON.stringify(call) + "\\n");
  options.onSubmitted?.();
  const response = await (${model ?? '(call) => ({ text: "ok" })'})(call, options);
  return { convId: convId || "studio-tab", ...response };
} } });
`);
  const inherited = { ...process.env };
  delete inherited.BB_THREAD_ID;
  const proc = spawn(process.execPath, [entry, ...(task ? ["--bb-thread-id=" + threadId, "--session-access=read-only"] : [])], {
    env: { ...inherited, BB_CLI: cli, WEB_GEMINI_STATE_DIR: state, WEB_GEMINI_SITE: "aistudio",
      WEB_GEMINI_FAKE: "0", ARGON_FAKE: "0", WEB_GEMINI_POOL_FILE: join(state, "pool.json"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const reader = createInterface({ input: proc.stdout });
  const updates = [];
  const pending = new Map();
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  proc.stdin.on("error", () => {});
  reader.on("line", (line) => {
    const message = JSON.parse(line);
    if (pending.has(message.id)) pending.get(message.id)(message);
    if (message.method === "session/update") updates.push(message.params.update);
  });
  const exited = once(proc, "exit");
  t.after(async () => {
    proc.stdin.end();
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([exited, delay(2500, null, { ref: false })]);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await exited;
      }
    }
  });
  let id = 0;
  const notify = (method, params) => proc.stdin.write(q({ jsonrpc: "2.0", method, params }) + "\n");
  function send(method, params) {
    const current = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(current);
        reject(new Error(`Timed out on ${method}\n${stderr}`));
      }, 35_000);
      timer.unref();
      pending.set(current, (message) => {
        clearTimeout(timer);
        pending.delete(current);
        resolve(message);
      });
      proc.stdin.write(q({ jsonrpc: "2.0", id: current, method, params }) + "\n");
    });
  }
  async function newSession() {
    const response = await send("session/new", { cwd });
    assert.ok(response.result, q(response));
    return response.result.sessionId;
  }
  return {
    ...workspace, proc, exited, updates, send, notify, newSession,
    requests: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
    ledger: () => readJSON(ledger),
    prompt: (sessionId, message, attachments = []) => send("session/prompt", { sessionId, prompt: [text(message), ...attachments] }),
  };
}

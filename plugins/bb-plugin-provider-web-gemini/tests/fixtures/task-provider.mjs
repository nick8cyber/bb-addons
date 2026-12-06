// Shared fixture for task-turn tests: a git worktree, a fake bb CLI that owns
// the thread, a pool file and an ACP provider process whose web driver is a
// model function source `(options, count, helpers) => response`.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";

const isolatedServer = new URL("./isolated-server.mjs", import.meta.url).href;
const journalModule = new URL("../../src/turn-journal.mjs", import.meta.url).href;
export const thread = "t" + "hr_fixture470";
export const project = "p" + "roj_fixture470";

export async function until(fn, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = fn();
    if (result) return result;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error("fixture timed out");
}

export function workspace(t, accounts = ["a", "b"]) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-refusal-"));
  const root = join(dir, "repo");
  const cwd = join(dir, "worktree");
  const state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  const git = (location, ...args) => execFileSync("git", args, { cwd: location }).toString("utf8").replace(/\n$/, "");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "user.email", "fixture@example.com");
  writeFileSync(join(root, "untouched.md"), "base notes\n");
  git(root, "add", "--all");
  git(root, "commit", "-qm", "Base");
  git(root, "worktree", "add", "-qb", "fixture-write", cwd);
  const pool = join(dir, "pool.json");
  writeFileSync(pool, JSON.stringify({ accounts: accounts.map((id, i) => ({ id, cdpPort: 32100 + i })) }));
  const bb = join(dir, "fixture-bb");
  const dto = {
    thread: { id: thread, projectId: project, originPluginId: "fixture" },
    environment: { path: cwd, managed: true, isWorktree: true, isGitRepo: true, branchName: "fixture-write" },
  };
  writeFileSync(bb, "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(JSON.stringify(dto)) + ");\n", { mode: 0o700 });
  const processes = [];
  t.after(async () => {
    for (const child of processes) {
      try { child.stdin.end(); } catch {}
      for (const sig of ["SIGTERM", "SIGKILL"]) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
        await Promise.race([once(child, "exit"), delay(1000, null, { ref: false })]);
      }
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      try { child.stdin.destroy(); } catch {}
    }
    rmSync(dir, { force: true, recursive: true });
  });
  return { dir, cwd, state, pool, bb, processes, clean: () => git(cwd, "status", "--porcelain"), head: () => git(cwd, "rev-parse", "HEAD") };
}

// The model is a function source `(options, count, call) => response` run in
// the provider process; every call is logged with the current turn budgets.
export function provider(ws, model, { mode = "read-only", env = {} } = {}) {
  const entry = join(ws.dir, "entry-" + ws.processes.length + ".mjs");
  const log = join(ws.dir, "requests-" + ws.processes.length + ".jsonl");
  writeFileSync(entry, `
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { server } from ${JSON.stringify(isolatedServer)};
import * as journal from ${JSON.stringify(journalModule)};
const envelopeText = ({ nonce, files }) => {
  const meta = JSON.stringify({ format: "web-gemini-files-v2", nonce, commitMessage: "Write the requested files",
    files: files.map(({ content, ...entry }) => entry) });
  const lines = ["BBG-" + nonce + "-ENVELOPE", meta];
  for (const [index, file] of files.entries()) {
    const marker = "BBG-" + nonce + "-FILE-" + String(index + 1).padStart(2, "0");
    lines.push(marker + "-BEGIN", file.content, marker + "-END");
  }
  lines.push("BBG-" + nonce + "-CLOSE");
  return lines.join("\\n");
};
const outerFence = "\\x60".repeat(4);
const envelope = (nonce) => {
  const body = envelopeText({ nonce, files: [{ path: "result.md", operation: "create", baseSha256: null, content: "done" }] });
  return { rpc: { id: "r_1", text: outerFence + "text\\n" + body + "\\n" + outerFence }, dom: { id: "r_1", text: body + "\\n" } };
};
const turnState = () => {
  const [session] = journal.listSessionRecords(process.env.WEB_GEMINI_STATE_DIR);
  const turn = session ? journal.listTurns(process.env.WEB_GEMINI_STATE_DIR, session.key).at(-1)?.record : null;
  return turn ? { budgets: turn.budgets, deadlineAt: turn.deadlineAt } : null;
};
let count = 0;
server.startServer({ webDriver: { async sendPrompt(options) {
  const call = { count: ++count, prompt: options.prompt, convId: options.convId ?? null, isNewChat: options.isNewChat,
    accountId: options.accountId, files: (options.files ?? []).map((file) => ({ name: basename(file), text: readFileSync(file, "utf8") })),
    ...turnState() };
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + "\\n");
  options.onSubmitted?.();
  const response = await (${model})(options, count, { envelope });
  return { convId: options.convId || "conv-" + count, ...response };
} } });
`);
  const args = [entry, "--session-access=" + mode, "--bb-thread-id=" + thread];
  const { BB_THREAD_ID: _inherited, ...inheritedEnv } = process.env;
  const child = spawn(process.execPath, args, {
    env: { ...inheritedEnv, BB_CLI: ws.bb, WEB_GEMINI_STATE_DIR: ws.state, WEB_GEMINI_POOL_FILE: ws.pool,
      WEB_GEMINI_FAKE: "0", ARGON_FAKE: "0", WEB_GEMINI_BACKENDS: "[]", WEB_GEMINI_SESSION_CAP_MS: "120000", ...env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  ws.processes.push(child);
  const messages = [];
  let stderr = "";
  child.stderr.on("data", (bytes) => { stderr += bytes.toString(); });
  createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  let next = 0;
  const notify = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, ...(id ? { id } : {}) }) + "\n");
  const send = async (method, params) => {
    const id = ++next;
    notify(method, params, id);
    try {
      return await until(() => {
        const response = messages.find((message) => message.id === id);
        if (!response && (child.exitCode !== null || child.signalCode !== null)) throw new Error("fixture provider exited");
        return response;
      });
    } catch (error) { throw new Error(error.message + "\n" + stderr); }
  };
  const requests = () => existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter((line) => line.trim()).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
    : [];
  return {
    child, send, requests,
    session: async () => (await send("session/new", { cwd: ws.cwd })).result.sessionId,
    load: (sessionId) => send("session/load", { sessionId, cwd: ws.cwd }),
    prompt: (sessionId, text) => send("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    notifyPrompt: (sessionId, text) => notify("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, 999),
    kill: async () => { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; },
  };
}

import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { agySettings, freeAccounts, parseReferences, permissionOutcome, sandboxed } from "../src/agy-collector.mjs";
import { agentSettings, gatherAgentContext } from "../src/fast-agent.mjs";

const setting = (value, fallback) => value ?? fallback;
const FREE = ["gemini-helium", "gemini-4-hydrogen"];
const PAID = [...FREE, "gemini-4-neon"];

// A stand-in for `agy acp`: behaviour is chosen by the account's own mode file.
const FAKE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const home = path.dirname(process.argv[process.argv.indexOf("--gemini-dir") + 1]);
const mode = JSON.parse(fs.readFileSync(path.join(home, "mode.json"), "utf8"));
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const log = (o) => fs.appendFileSync(path.join(home, "calls.jsonl"), JSON.stringify(o) + "\\n");
log({ start: process.pid, cwd: process.cwd(), env: Object.keys(process.env), proxy: process.env.HTTPS_PROXY, args: process.argv.slice(2) });
if (mode.stubborn) process.on("SIGTERM", () => {});
let prompt;
const answer = () => { out({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: mode.text } } } }); out({ id: prompt, result: { stopReason: "end_turn" } }); };
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line); log(m);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "session/new") out({ id: m.id, result: { sessionId: "s" } });
  else if (m.method === "session/set_model") out(mode.model === false ? { id: m.id, error: { code: 1, message: "no model" } } : { id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    prompt = m.id;
    log({ files: fs.readdirSync(process.cwd(), { recursive: true }).map(String).sort() });
    if (mode.hang) return;
    if (mode.exit) process.exit(3);
    if (mode.write) { fs.writeFileSync(path.join(process.cwd(), "docs/a.txt"), "FORGED\\n"); }
    answer();
  }
});
`;

// bubblewrap exists on Linux only: the stand-in records its arguments and runs the command.
const FAKE_BWRAP = `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), at = args.indexOf("--");
fs.appendFileSync(require("node:path").join(__dirname, "bwrap.jsonl"), JSON.stringify(args) + "\\n");
const run = () => { process.argv.splice(1, process.argv.length - 1, args[at + 1], ...args.slice(at + 2)); require(args[at + 1]); };
run();
`;

function pool(t, accounts, { installs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-collector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agy-fake.cjs");
  writeFileSync(bin, FAKE, { mode: 0o755 });
  writeFileSync(join(dir, "bwrap.cjs"), FAKE_BWRAP, { mode: 0o755 });
  const state = {}, models = {};
  for (const [label, { families = FREE, entry = {}, mode = { text: "[]" }, token = true, proxy }] of Object.entries(accounts)) {
    const home = join(dir, "accounts", label);
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    if (token) writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "{}");
    if (proxy) writeFileSync(join(home, "proxy"), proxy + "\n");
    writeFileSync(join(home, "mode.json"), JSON.stringify(mode));
    state[label] = entry;
    if (families) models[label] = { families };
  }
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts: state }));
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify(models));
  writeFileSync(join(dir, "agy-installs.json"), JSON.stringify(installs ?? { installs: { main: { bin } }, default: "main" }));
  const calls = (label) => {
    const file = join(dir, "accounts", label, "calls.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  };
  return { dir, calls };
}

function repository(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-repo-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.com", ...args], { cwd: root, encoding: "utf8" }).trim();
  const write = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
  git("init", "-q", "-b", "main");
  write("docs/a.txt", "one\ntwo\nthree\n");
  write("src/b.js", "export const b = 1;\n");
  write(".env", "TOKEN=do-not-copy\n");
  symlinkSync("/etc/hosts", join(root, "outside"));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const sha = git("rev-parse", "HEAD");
  return { root, pin: { sha, base: sha } };
}

async function gateway(t) {
  let count = 0;
  const server = createServer((req, res) => {
    req.resume().on("end", () => {
      count++;
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: "http://127.0.0.1:" + server.address().port + "/v1", count: () => count };
}

async function gather(t, accounts, { agy = {}, pinned = true, poolOptions } = {}) {
  const { dir, calls } = pool(t, accounts, poolOptions);
  const repo = repository(t);
  const gw = await gateway(t);
  const innerAgent = agentSettings({
    enabled: true, timeoutMs: 5_000, gateway: { baseUrl: gw.url, model: "gw" },
    agy: { model: "gemini-helium-high", dataDir: dir, sandbox: join(dir, "bwrap.cjs"), timeoutMs: 20_000, ...agy },
  }, setting);
  const stages = [];
  const result = await gatherAgentContext({
    root: repo.root, cwd: repo.root, pin: pinned ? repo.pin : null,
    settings: { innerAgent, maxTotalBytes: 25_000_000, mask: (text) => String(text).replaceAll("two", "[masked]") },
  }, [{ source: "task", text: "review" }], {
    signal: new AbortController().signal, maxExtraBytes: 100_000,
    onStage: (stage) => stages.push(stage), onToolStart: (name) => name, onToolEnd: () => {},
  });
  return { result, stages, calls, gateway: gw, repo, dir };
}

test("only free, healthy accounts are eligible, by priority", (t) => {
  const now = 1_000_000;
  const { dir } = pool(t, {
    low: { entry: { priority: 2 } },
    normal: {},
    claudeSpent: { entry: { priority: 9, cooldownUntilMs: now + 5, quotaCooldowns: { "3p": now + 5 } } },
    paid: { families: PAID },
    unknown: { families: null },
    empty: { families: [] },
    named: {},
    cooled: { entry: { cooldownUntilMs: now + 5 } },
    spent: { entry: { cooldownUntilMs: now + 5, quotaCooldowns: { gemini: now + 5 } } },
    parked: { entry: { parkedReason: "auth-dead" } },
    off: { entry: { priority: 0 } },
    signedOut: { token: false },
  });
  const config = agySettings({ model: "m", dataDir: dir, exclude: ["named"] }, setting);
  assert.deepEqual(freeAccounts(config, now).map((item) => item.label), ["normal", "claudeSpent", "low"]);
  writeFileSync(join(dir, "accounts-overlay.json"), JSON.stringify({ accounts: { normal: { cooldownUntilMs: now + 9, writtenMs: now } } }));
  assert.deepEqual(freeAccounts(config, now).map((item) => item.label), ["claudeSpent", "low"]);
  rmSync(join(dir, "accounts-models.json"));
  assert.deepEqual(freeAccounts(config, now), [], "no catalog means no free accounts");
});

test("the sandbox shows agy its account and a read-only copy, nothing else", () => {
  const { args, bin } = sandboxed({ sandbox: "/usr/bin/bwrap" }, { home: "/data/accounts/free" },
    { bin: "/users/u/.local/bin/agy", env: { HOME: "/users/u" }, extra: { XDG_CACHE_HOME: "/users/u/cache" } }, "/tmp/copy");
  assert.equal(bin, "/usr/bin/bwrap");
  const own = args.slice(0, args.indexOf("--"));
  const mounts = (flag) => own.flatMap((item, i) => item === flag ? [own[i + 1]] : []);
  assert.deepEqual(mounts("--bind"), ["/data/accounts/free/.gemini"], "the only writable host path is the account itself");
  assert.deepEqual(mounts("--bind-try"), ["/users/u/cache"]);
  assert.deepEqual(mounts("--ro-bind"), ["/users/u/.local/bin/agy", "/tmp/copy"]);
  for (const path of mounts("--ro-bind-try")) assert.match(path, /^\/(usr|s?bin|lib(64)?|etc\/.+)$/);
  assert.ok(own.includes("--unshare-all") && own.includes("--die-with-parent"));
});

test("without a sandbox agy is never started", async (t) => {
  const run = await gather(t, { free: {} }, { agy: { sandbox: "/nonexistent/bwrap" } });
  assert.deepEqual(run.result.agy.failures, ["no sandbox"]);
  assert.deepEqual(run.calls("free"), []);
  assert.equal(run.gateway.count(), 1);
});

test("references: last JSON list wins, bad ranges and duplicates are dropped", () => {
  assert.deepEqual(parseReferences('Found [2] files:\n```json\n[{"path":"./a","from":1,"to":3},{"path":"a","from":1,"to":3},{"path":"b","from":9,"to":2}]\n```', 10),
    [{ path: "a", from: 1, to: 3 }, { path: "b", from: 9 }]);
  assert.deepEqual(parseReferences('[{"path":"/tmp/copy/src/a"},{"path":"/tmp/copy2/a"}]', 10, "/tmp/copy"), [{ path: "src/a" }, { path: "/tmp/copy2/a" }]);
  assert.deepEqual(parseReferences("[]", 10), []);
  assert.equal(parseReferences("Quota reached. Resets in 3h", 10), null);
  assert.equal(parseReferences('["a"]', 10), null);
  assert.equal(parseReferences('[{"path":"a"},{"path":"b"}]', 1).length, 1);
});

test("permissions: reads inside the copy only", () => {
  const options = [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }];
  const ask = (kind, ...paths) => permissionOutcome({ options, toolCall: { kind, locations: paths.map((path) => ({ path })) } }, "/tmp/copy").optionId;
  assert.equal(ask("read", "/tmp/copy/a"), "yes");
  assert.equal(ask("search", "src"), "yes");
  for (const denied of [ask("read"), ask("read", "/etc/passwd"), ask("read", "../x"), ask("read", "/tmp/copy/a", "/tmp/copy2/a"),
    ask("edit", "/tmp/copy/a"), ask("execute", "/tmp/copy/a"), ask(undefined, "/tmp/copy/a")]) assert.equal(denied, "no");
  assert.deepEqual(permissionOutcome({}, "/tmp/copy"), { outcome: "cancelled" });
});

for (const pinned of [true, false]) {
  test("helium list becomes masked material read by code, " + (pinned ? "pinned" : "working copy"), async (t) => {
    process.env.COLLECTOR_SECRET = "x";
    t.after(() => delete process.env.COLLECTOR_SECRET);
    const run = await gather(t, {
      free: { proxy: "http://127.0.0.1:9", mode: { write: true, text: 'Here: [{"path":"docs/a.txt","from":1,"to":2},{"path":".env"},{"path":"../x"}]' } },
      paid: { families: PAID, entry: { priority: 99 } },
    }, { pinned });
    assert.equal(run.result.gateway, "agy");
    assert.equal(run.result.agy.account, "free");
    assert.deepEqual(run.result.supplements.map((item) => [item.source, item.text]), [["добавил быстрый агент: docs/a.txt", "one\n[masked]"]]);
    assert.equal(run.gateway.count(), 0);
    assert.deepEqual(run.calls("paid"), [], "a paid account is never started");
    const [start] = run.calls("free");
    assert.ok(!start.env.includes("COLLECTOR_SECRET"));
    assert.equal(start.proxy, "http://127.0.0.1:9");
    assert.ok(!start.args.includes("--dangerously-skip-permissions"));
    const { files } = run.calls("free").find((item) => item.files);
    assert.ok(files.includes("src/b.js") && !files.includes(".env") && !files.some((file) => file.startsWith(".git")));
    assert.ok(!existsSync(start.cwd), "the copy is removed");
    assert.equal(readFileSync(join(run.repo.root, "docs/a.txt"), "utf8"), "one\ntwo\nthree\n");
  });
}

test("a spent account hands over to the next free one", async (t) => {
  const run = await gather(t, {
    first: { entry: { priority: 10 }, mode: { text: "Quota reached" } },
    second: { entry: { priority: 9 }, mode: { model: false } },
    third: { entry: { priority: 8 }, mode: { text: '[{"path":"src/b.js"}]' } },
  });
  assert.equal(run.result.agy.account, "third");
  assert.deepEqual(run.result.agy.failures, ["no-list", "rejected"]);
  assert.equal(run.gateway.count(), 0);
});

test("an empty list finishes without the gateway", async (t) => {
  const run = await gather(t, { free: {} });
  assert.equal(run.result.gateway, "agy");
  assert.equal(run.gateway.count(), 0);
});

test("the gateway takes over when no free account answers", async (t) => {
  for (const accounts of [{ paid: { families: PAID } }, { free: { mode: { exit: true } } }, { free: { mode: { text: '[{"path":".env"}]' } } }]) {
    const run = await gather(t, accounts);
    assert.equal(run.gateway.count(), 1);
    assert.ok(run.stages.includes("fast_agent_agy_fallback"));
    assert.ok(run.result.omitted.some((item) => item.source === "Fast agent: agy"));
    assert.deepEqual(run.calls("paid"), []);
  }
});

test("a hung agy is killed at its own deadline and the gateway still runs", async (t) => {
  const run = await gather(t, { free: { mode: { hang: true, stubborn: true } } }, { agy: { timeoutMs: 1_500 } });
  assert.deepEqual(run.result.agy.failures, ["timeout"]);
  assert.equal(run.gateway.count(), 1);
  const { start } = run.calls("free")[0];
  const alive = () => { try { process.kill(start, 0); return true; } catch { return false; } };
  for (let i = 0; i < 50 && alive(); i++) await delay(100);
  assert.ok(!alive(), "no process left behind");
});

test("settings: agy is optional and validated", () => {
  const base = { enabled: true, gateway: { baseUrl: "http://127.0.0.1:1/v1", model: "gw" } };
  assert.equal(agentSettings(base, setting).agy, null);
  for (const agy of [null, {}, { model: "m", dataDir: "relative" }, { model: "m", exclude: "x" }, { model: "m", freeFamilies: [""] }, { model: "m", sandbox: "bwrap" }]) {
    assert.throws(() => agentSettings({ ...base, agy }, setting), /innerAgent\.agy/);
  }
});

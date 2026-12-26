// PLUG-600 (provider-argon.md §3.5 r42, §6 п. 38 (а)–(о); aistudio r15;
// inner-agent r28; ADR-0097): per-model account order (`accountOrder`),
// busy wait (`busyWaitMs`), cross-site already-waited refusal, strict-list
// restarts, unreadable pool refusal, `pool-add.mjs --check`, and logging.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  BUSY_WAITED_TTL_MS,
  busyVerdict,
  formatBusyRefusalReason,
  orderCandidates,
  parsePoolSettings,
  resolveOrderRule,
} from "../src/account-order.mjs";
import {
  BUILTIN_QUOTA_PATTERNS,
  BUILTIN_UNAVAILABLE_PATTERNS,
  createWatchdogPatternRegExp,
} from "../src/watchdog-patterns.mjs";
import * as journal from "../src/turn-journal.mjs";
import { server } from "./fixtures/isolated-server.mjs";

const {
  MODELS,
  resolveModelId,
  pickBackendFromState,
  acquireInState,
  formatNonAnswerReason,
  studioRefusalReason,
  loadState,
} = server;

const isolatedServerHref = new URL("./fixtures/isolated-server.mjs", import.meta.url).href;
const aistudioDriverPath = fileURLToPath(new URL("../src/aistudio-driver.js", import.meta.url));
const poolAddScript = fileURLToPath(new URL("../scripts/pool-add.mjs", import.meta.url));

process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";

const T0 = Date.parse("2026-12-26T00:00:00.000Z");
const THR_PREFIX = "t" + "hr_";
const PROJ_PREFIX = "p" + "roj_";
const THREAD_ID = THR_PREFIX + "plug600test";
const PROJECT_ID = PROJ_PREFIX + "plug600test";
const REFUSAL_TEXT = "Я не могу вам с этим помочь. Я просто языковая модель, и у меня нет нужных данных и возможностей.";
const TASK_PROMPT = "# P600-1 · Review notes\n\n## Description\n\nReview untouched.md and report.\n\nEnd with {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N}";
const OK_ANSWER = "Review complete.\n{\"verdict\":\"OK\",\"blockers\":0}";

const DEFAULT_ACCOUNTS = [
  { id: "acc1", email: "user1@example.org", cdpPort: 33101, priority: 10, tier: "pro" },
  { id: "acc2", email: "user2@example.org", cdpPort: 33102, priority: 15, tier: "ultra" },
];

function makeWorkspace(t, poolContent = { accounts: DEFAULT_ACCOUNTS }, { writePool = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plug600-"));
  const root = join(dir, "repo");
  const cwd = join(dir, "worktree");
  const state = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const git = (loc, ...args) => execFileSync("git", args, { cwd: loc }).toString("utf8").trim();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Plug600");
  git(root, "config", "user.email", "plug600@example.com");
  writeFileSync(join(root, "untouched.md"), "base notes\n");
  git(root, "add", "--all");
  git(root, "commit", "-qm", "Base");
  git(root, "worktree", "add", "-qb", "plug600-wt", cwd);

  const pool = join(state, "pool.json");
  if (writePool) {
    if (typeof poolContent === "string") writeFileSync(pool, poolContent);
    else writeFileSync(pool, JSON.stringify(poolContent, null, 2) + "\n");
  }

  const bb = join(dir, "fixture-bb");
  writeFileSync(bb, `#!${process.execPath}
const tid = process.argv.find((a) => a.startsWith(${JSON.stringify(THR_PREFIX)})) || ${JSON.stringify(THREAD_ID)};
const dto = {
  thread: { id: tid, projectId: ${JSON.stringify(PROJECT_ID)}, originPluginId: "fixture" },
  environment: { path: ${JSON.stringify(cwd)}, managed: true, isWorktree: true, isGitRepo: true, branchName: "plug600-wt" },
};
console.log(JSON.stringify(dto));
`, { mode: 0o700 });

  const processes = [];
  t.after(async () => {
    for (const child of processes) {
      try { child.stdin.end(); } catch {}
      for (const sig of ["SIGTERM", "SIGKILL"]) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
        await Promise.race([once(child, "exit"), delay(1000, null, { ref: false })]);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const ledgerFile = join(state, "accounts-state.json");
  const writeState = (obj) => writeFileSync(ledgerFile, JSON.stringify(obj, null, 2) + "\n");
  const readState = () => (existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8")) : { accounts: {}, leases: {} });
  const readLog = (stage = null) => {
    const logPath = join(state, "acp-server.log");
    if (!existsSync(logPath)) return [];
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const out = [];
    for (const line of lines) {
      const m = line.match(/pid=\d+ (\S+)(?: (\{.*\}))?$/);
      if (!m) continue;
      if (stage && m[1] !== stage) continue;
      out.push({ stage: m[1], data: m[2] ? JSON.parse(m[2]) : null, raw: line });
    }
    return out;
  };
  const lastTurn = () => {
    const sessions = journal.listSessionRecords(state);
    if (!sessions.length) return null;
    const turns = journal.listTurns(state, sessions.at(-1).key);
    return turns.at(-1)?.record ?? null;
  };

  return { dir, root, cwd, state, pool, bb, processes, writeState, readState, readLog, lastTurn };
}

function foreignLease(id, { startedMs = T0 - 30_000, acquiredMs = T0, model = "neon", site = "gemini", cdp = "33101", waitedOut = undefined } = {}) {
  const lease = { pid: process.pid, acquiredMs, startedMs, cdp, model, site };
  if (waitedOut) lease.waitedOut = waitedOut;
  return lease;
}

function launchProvider(ws, {
  site = "gemini",
  task = true,
  threadId = THREAD_ID,
  modelFn = `() => ({ text: ${JSON.stringify(OK_ANSWER)} })`,
  initialNow = T0,
  collectMs = 0,
  onTickFn = null,
  env = {},
} = {}) {
  const idx = ws.processes.length;
  const entry = join(ws.dir, `entry-${idx}.mjs`);
  const reqLog = join(ws.dir, `requests-${idx}.jsonl`);
  const collectLog = join(ws.dir, `collect-${idx}.jsonl`);
  const stateFile = join(ws.state, "accounts-state.json");

  writeFileSync(entry, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { server } from ${JSON.stringify(isolatedServerHref)};
const { AiStudioError } = createRequire(import.meta.url)(${JSON.stringify(aistudioDriverPath)});

let fakeNow = ${JSON.stringify(initialNow)};
const onTick = ${onTickFn || "null"};

server._setClockHooks({
  now: () => fakeNow,
  sleep: async (ms) => {
    fakeNow += ms;
    if (onTick) onTick(fakeNow, { stateFile: ${JSON.stringify(stateFile)}, readFileSync, writeFileSync, existsSync });
    await new Promise((r) => setImmediate(r));
  },
});

server._setCollectHook(async (info) => {
  appendFileSync(${JSON.stringify(collectLog)}, JSON.stringify({ ...info, at: fakeNow }) + "\\n");
  if (${JSON.stringify(collectMs)} > 0) fakeNow += ${JSON.stringify(collectMs)};
});

let count = 0;
const handler = ${modelFn};
server.startServer({
  webDriver: {
    async sendPrompt(options) {
      const call = { count: ++count, accountId: options.accountId, model: options.model, convId: options.convId ?? null, isNewChat: options.isNewChat, at: fakeNow };
      appendFileSync(${JSON.stringify(reqLog)}, JSON.stringify(call) + "\\n");
      options.onSubmitted?.();
      const res = await handler(options, count, { AiStudioError, now: () => fakeNow, advance: (ms) => { fakeNow += ms; }, stateFile: ${JSON.stringify(stateFile)}, readFileSync, writeFileSync });
      return { convId: options.convId || "conv-" + options.accountId + "-" + count, ...res };
    },
  },
});
`);

  const args = [entry, ...(task ? ["--session-access=read-only", `--bb-thread-id=${threadId}`] : [])];
  const { BB_THREAD_ID: _ignored, ...inheritedEnv } = process.env;
  const child = spawn(process.execPath, args, {
    env: {
      ...inheritedEnv,
      BB_CLI: ws.bb,
      WEB_GEMINI_STATE_DIR: ws.state,
      WEB_GEMINI_POOL_FILE: ws.pool,
      WEB_GEMINI_SITE: site,
      WEB_GEMINI_FAKE: "0",
      ARGON_FAKE: "0",
      WEB_GEMINI_BACKENDS: "[]",
      WEB_GEMINI_SESSION_CAP_MS: "1200000",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  ws.processes.push(child);

  const pending = new Map();
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    }
  });

  let nextId = 0;
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC ${method} timed out\n${stderr}`));
    }, 25_000);
    timer.unref();
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  const readJsonl = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

  return {
    child,
    send,
    requests: () => readJsonl(reqLog),
    collects: () => readJsonl(collectLog),
    newSession: async () => {
      const r = await send("session/new", { cwd: ws.cwd });
      assert.ok(r.result?.sessionId, JSON.stringify(r));
      return r.result.sessionId;
    },
    loadSession: (sessionId) => send("session/load", { sessionId, cwd: ws.cwd }),
    setModel: (sessionId, value) => send("session/set_config_option", { sessionId, configId: "model", value }),
    setAccount: (sessionId, value) => send("session/set_config_option", { sessionId, configId: "account", value }),
    prompt: (sessionId, text = TASK_PROMPT) => send("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    close: async () => {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([once(child, "exit"), delay(1500, null, { ref: false })]);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    },
  };
}

// ---------------------------------------------------------------------------
// (а) neon: ["*", "acc2"] — both free: Neon -> acc1, Carbon -> acc2; acc1 busy -> Neon -> acc2
// ---------------------------------------------------------------------------
test("(a) neon: ['*', 'acc2'] prefers acc1 when free, falls back to acc2 when acc1 busy; carbon picks acc2", async (t) => {
  const ws = makeWorkspace(t, {
    accounts: DEFAULT_ACCOUNTS,
    accountOrder: { neon: ["*", "acc2"] },
  });
  const p1 = launchProvider(ws, { threadId: THR_PREFIX + "plug600a01" });
  const rNeonFree = await p1.prompt(await p1.newSession());
  assert.equal(rNeonFree.result?.stopReason, "end_turn", JSON.stringify(rNeonFree));
  assert.equal(p1.requests().at(-1).accountId, "acc1");

  const p2 = launchProvider(ws, { threadId: THR_PREFIX + "plug600a02" });
  const s2 = await p2.newSession();
  await p2.setModel(s2, "carbon");
  const rCarbon = await p2.prompt(s2);
  assert.equal(rCarbon.result?.stopReason, "end_turn", JSON.stringify(rCarbon));
  assert.equal(p2.requests().at(-1).accountId, "acc2");

  // acc1 busy -> Neon takes acc2 because ["*", "acc2"] allows acc2 last
  ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { model: "pro", site: "gemini" }) } });
  const p3 = launchProvider(ws, { threadId: THR_PREFIX + "plug600a03" });
  const rNeonBusy = await p3.prompt(await p3.newSession());
  assert.equal(rNeonBusy.result?.stopReason, "end_turn", JSON.stringify(rNeonBusy));
  assert.equal(p3.requests().at(-1).accountId, "acc2");
});

// ---------------------------------------------------------------------------
// (а2) exclusion neon: ["*", "!acc2"] and equivalent forms
// ---------------------------------------------------------------------------
test("(a2) exclusion ['*', '!acc2']: waits for acc1, skips acc2 with not-in-order, restarts on acc3, fails none-left without acc3, picks acc4 after restart, explicit acc2 works", async (t) => {
  // Equivalent list forms
  for (const list of [["*", "!acc2"], ["!acc2", "*"], ["!acc2"], ["*", "acc2", "!acc2"]]) {
    const parsed = parsePoolSettings({ accountOrder: { neon: list } }, ["acc1", "acc2", "acc3"], { models: MODELS, resolveModelId });
    const rule = parsed.accountOrder.neon;
    assert.equal(rule.strict, true, JSON.stringify(list));
    assert.equal(rule.allowed.has("acc1"), true);
    assert.equal(rule.allowed.has("acc3"), true);
    assert.equal(rule.allowed.has("acc2"), false);
  }

  // 1. acc1 busy, acc2 free -> Neon waits for acc1 (released at +20s); bind:pick has acc2: not-in-order; Carbon picks acc2; explicit acc2 works
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!acc2"] },
    });
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { model: "neon", site: "gemini" }) } });
    const p = launchProvider(ws, {
      threadId: THR_PREFIX + "plug600b01",
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T0 + 20_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc1) { delete st.leases.acc1; writeFileSync(stateFile, JSON.stringify(st)); }
        }
      }`,
    });
    const s = await p.newSession();
    const res = await p.prompt(s);
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.equal(p.requests().at(-1).accountId, "acc1");
    const pick = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick.by, "order");
    assert.equal(pick.skipped.find((x) => x.account === "acc2")?.why, "not-in-order");
    assert.equal(pick.wait?.outcome, "acquired");

    // Carbon without its own key picks acc2
    const pc = launchProvider(ws, { threadId: THR_PREFIX + "plug600b02" });
    const sc = await pc.newSession();
    await pc.setModel(sc, "carbon");
    const rc = await pc.prompt(sc);
    assert.equal(rc.result?.stopReason, "end_turn", JSON.stringify(rc));
    assert.equal(pc.requests().at(-1).accountId, "acc2");

    // Explicit acc2 works for Neon even though !acc2 is in accountOrder
    const pe = launchProvider(ws, { threadId: THR_PREFIX + "plug600b03" });
    const se = await pe.newSession();
    await pe.setAccount(se, "acc2");
    const re = await pe.prompt(se);
    assert.equal(re.result?.stopReason, "end_turn", JSON.stringify(re));
    assert.equal(pe.requests().at(-1).accountId, "acc2");
    assert.equal(ws.readLog("bind:pick").at(-1).data.by, "explicit");
  }

  // 2. Non-answer on acc1 with only acc1 & acc2 -> accounts=none-left
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!acc2"] },
    });
    const p = launchProvider(ws, { modelFn: `() => ({ text: ${JSON.stringify(REFUSAL_TEXT)} })` });
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /model refused:.*accounts=none-left/);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1"]);
  }

  // 3. Non-answer on acc1 with free acc3 -> restarts on acc3; acc4 added after restart picked without list edit
  {
    const accounts3 = [
      ...DEFAULT_ACCOUNTS,
      { id: "acc3", email: "user3@example.org", cdpPort: 33103, priority: 10, tier: "pro" },
    ];
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["*", "!acc2"] },
    });
    const p1 = launchProvider(ws, {
      modelFn: `(opt) => opt.accountId === "acc1" ? { text: ${JSON.stringify(REFUSAL_TEXT)} } : { text: ${JSON.stringify(OK_ANSWER)} }`,
    });
    const res1 = await p1.prompt(await p1.newSession());
    assert.equal(res1.result?.stopReason, "end_turn", JSON.stringify(res1));
    assert.deepEqual(p1.requests().map((r) => r.accountId), ["acc1", "acc3"]);
    await p1.close();

    // Add acc4 to pool.json and keep acc1, acc3 busy -> new process picks acc4 without editing accountOrder
    writeFileSync(ws.pool, JSON.stringify({
      accounts: [
        ...accounts3,
        { id: "acc4", email: "user4@example.org", cdpPort: 33104, priority: 10, tier: "pro" },
      ],
      accountOrder: { neon: ["*", "!acc2"] },
    }));
    ws.writeState({
      accounts: {},
      leases: {
        acc1: foreignLease("acc1", { cdp: "33101" }),
        acc3: foreignLease("acc3", { cdp: "33103" }),
      },
    });
    const p2 = launchProvider(ws, { threadId: THR_PREFIX + "plug600b04" });
    const res2 = await p2.prompt(await p2.newSession());
    assert.equal(res2.result?.stopReason, "end_turn", JSON.stringify(res2));
    assert.deepEqual(p2.requests().map((r) => r.accountId), ["acc4"]);
  }
});

// ---------------------------------------------------------------------------
// (а3) none-allowed: all banned, default !acc2 for Carbon on Gemini vs AI Studio,
// ordinary chat, and architect note (modelCooldowns on allowed account)
// ---------------------------------------------------------------------------
test("(a3) none-allowed: immediate refusal before collect on both sites, chat, default !acc2 Carbon, and modelCooldowns case", async (t) => {
  for (const site of ["gemini", "aistudio"]) {
    for (const busyWaitMs of [undefined, { neon: 60_000 }]) {
      const ws = makeWorkspace(t, {
        accounts: DEFAULT_ACCOUNTS,
        accountOrder: { neon: ["*", "!acc1", "!acc2"], default: ["*"] },
        ...(busyWaitMs ? { busyWaitMs } : {}),
      });
      const p = launchProvider(ws, { site });
      const s = await p.newSession();
      const r1 = await p.prompt(s);
      assert.equal(r1.error?.message, "[web-gemini:failed] account unavailable: accounts=none-allowed evidence=none", `${site}`);
      assert.equal(p.collects().length, 0, "collector must not be called");
      assert.deepEqual(p.requests(), []);
      assert.deepEqual(ws.readState().leases, {});

      // Second prompt in same process -> pool:settings-invalid still logged ONCE
      await p.prompt(await p.newSession());
      const invalids = ws.readLog("pool:settings-invalid").filter((e) => e.data?.why === "none-allowed");
      assert.equal(invalids.length, 1, "pool:settings-invalid(none-allowed) logged once per process");
      const refused = ws.readLog("bind:refused").at(-1).data;
      assert.equal(refused.accounts, "none-allowed");
      assert.equal(refused.wait, null);
      assert.equal(refused.beforeCollect, true);
    }
  }

  // default: ["*", "!acc2"] -> Carbon on Gemini Web gets none-allowed, on AI Studio picks acc1
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { default: ["*", "!acc2"] },
    });
    const pg = launchProvider(ws, { site: "gemini" });
    const sg = await pg.newSession();
    await pg.setModel(sg, "carbon");
    const rg = await pg.prompt(sg);
    assert.equal(rg.error?.message, "[web-gemini:failed] account unavailable: accounts=none-allowed evidence=none");
    assert.equal(pg.collects().length, 0);

    const pa = launchProvider(ws, { site: "aistudio" });
    const sa = await pa.newSession();
    await pa.setModel(sa, "carbon");
    const ra = await pa.prompt(sa);
    assert.equal(ra.result?.stopReason, "end_turn", JSON.stringify(ra));
    assert.equal(pa.requests().at(-1).accountId, "acc1");
  }

  // Ordinary chat gets the same none-allowed reason
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!acc1", "!acc2"] },
    });
    const pc = launchProvider(ws, { task: false });
    const rc = await pc.prompt(await pc.newSession(), "hello");
    assert.match(rc.error?.message ?? "", /accounts=none-allowed/);
    assert.deepEqual(pc.requests(), []);
  }

  // Architect note: allowed account exists (acc1) but has modelCooldowns.neon, while banned acc2 is free ->
  // none-allowed refusal with bind:refused.skipped distinguishing model-cooldown vs not-in-order
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!acc2"] },
    });
    ws.writeState({
      accounts: { acc1: { modelCooldowns: { neon: T0 + 6 * 3600_000 } } },
      leases: {},
    });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.equal(res.error?.message, "[web-gemini:failed] account unavailable: accounts=none-allowed evidence=none");
    assert.equal(p.collects().length, 0);
    const refused = ws.readLog("bind:refused").at(-1).data;
    assert.equal(refused.accounts, "none-allowed");
    assert.equal(refused.skipped.find((x) => x.account === "acc1")?.why, "model-cooldown");
    assert.equal(refused.skipped.find((x) => x.account === "acc2")?.why, "not-in-order");
  }
});

// ---------------------------------------------------------------------------
// (б) without settings: legacy behavior preserved
// ---------------------------------------------------------------------------
test("(b) without settings: Neon picks higher-prio acc2, waits 130s with collect inside, no pre-collect check, no waitedOut, same-account restart", async (t) => {
  // 1. Neon picks acc2 (prio 15 > 10), by: "priority", order: null
  {
    const ws = makeWorkspace(t, { accounts: DEFAULT_ACCOUNTS });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.equal(p.requests().at(-1).accountId, "acc2");
    const pick = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick.by, "priority");
    assert.equal(pick.order, null);
  }

  // 2. Busy account waited 130s from dequeue with collect inside (at any holder age), no waitedOut written, 2nd site waits its own 130s
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc2", email: "u2@e", cdpPort: 33102, priority: 15, tier: "ultra" }] });
    ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { startedMs: T0 - 20 * 60_000, model: "carbon", site: "aistudio", cdp: "33102" }) } });
    const p1 = launchProvider(ws, { site: "gemini", collectMs: 30_000 });
    const r1 = await p1.prompt(await p1.newSession());
    assert.equal(p1.collects().length, 1, "no pre-collect busy check without busyWaitMs");
    assert.match(r1.error?.message ?? "", /account unavailable: reason=busy .* holder=carbon .* rule=timeout evidence=none/);
    assert.equal(ws.readState().leases.acc2.waitedOut, undefined, "waitedOut must not be written without busyWaitMs");
    const ref1 = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref1.beforeCollect, false);
    assert.equal(ref1.wait.limitMs, 100_000);
    assert.ok(ref1.wait.waitedMs >= 100_000 && ref1.wait.waitedMs <= 115_000);

    // Second site (aistudio) also waits its own 130s
    const p2 = launchProvider(ws, { site: "aistudio", collectMs: 0 });
    const r2 = await p2.prompt(await p2.newSession());
    assert.equal(p2.collects().length, 1);
    assert.match(r2.error?.message ?? "", /rule=timeout/);
    const ref2 = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref2.wait.limitMs, 130_000);
    assert.ok(ref2.wait.waitedMs >= 130_000);
  }

  // 3. Non-answer with no other free account restarts on the same account
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc1", email: "u1@e", cdpPort: 33101, priority: 10, tier: "pro" }] });
    const p = launchProvider(ws, {
      modelFn: `(_opt, count) => count === 1 ? { text: ${JSON.stringify(REFUSAL_TEXT)} } : { text: ${JSON.stringify(OK_ANSWER)} }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc1"]);
    const picks = ws.readLog("bind:pick").map((e) => e.data);
    assert.equal(picks.at(-1).by, "same-account");
  }
});

// ---------------------------------------------------------------------------
// (в) strict list neon: ["acc1"] — never takes acc2; non-answer & delivery fail with accounts=none-left
// ---------------------------------------------------------------------------
test("(c) strict list ['acc1']: never takes free acc2, non-answer (both sites) and delivery failure fail with accounts=none-left", async (t) => {
  // 1. acc1 busy, acc2 free -> refuses busy without taking acc2
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1"] },
      busyWaitMs: { neon: 0 },
    });
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { model: "neon", site: "gemini" }) } });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /reason=busy .* rule=no-wait/);
    assert.deepEqual(p.requests(), []);
  }

  // 2. Non-answer on acc1 on Gemini Web and AI Studio -> accounts=none-left, no 2nd send, acc2 untouched
  for (const site of ["gemini", "aistudio"]) {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1"] },
    });
    const p = launchProvider(ws, { site, modelFn: `() => ({ text: ${JSON.stringify(REFUSAL_TEXT)} })` });
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /^\[web-gemini:failed\] model refused: .* retried=no match=phrase accounts=none-left evidence=none$/, site);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1"], site);
    const refusedEvt = ws.readLog("task:refused").at(-1).data;
    assert.equal(refusedEvt.accountsLeft, false, site);
  }

  // 3. Delivery failure on acc1 -> accounts=none-left, no 2nd send, task:delivery-failed has accountsLeft: false
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1"] },
    });
    const p = launchProvider(ws, {
      modelFn: `() => { throw Object.assign(new Error("attachment upload failed"), { code: "WEB_GEMINI_DELIVERY_FAILED", deliveryStep: "attachment" }); }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.error?.message, "[web-gemini:failed] mandatory task context could not be delivered to the web model: accounts=none-left");
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1"]);
    const delEvt = ws.readLog("task:delivery-failed").at(-1).data;
    assert.equal(delEvt.accountsLeft, false);
  }
});

// ---------------------------------------------------------------------------
// (г) strict list ["acc1", "acc3"] — restart, busy wait, long cooldown, stall retry, recovery, delivery, AI Studio
// ---------------------------------------------------------------------------
test("(d) strict list ['acc1', 'acc3']: restart onto acc3, wait on busy acc3, long cooldown -> none-left, stall doesn't return to acc1, persists across recovery, delivery no-wait, AI Studio", async (t) => {
  const accounts3 = [
    ...DEFAULT_ACCOUNTS,
    { id: "acc3", email: "user3@example.org", cdpPort: 33103, priority: 10, tier: "pro" },
  ];

  // 1. Non-answer on acc1 -> acc3 busy -> waits fresh 130s (without busyWaitMs) -> acc3 frees at +50s -> succeeds without acc1/acc2
  {
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
    });
    ws.writeState({ accounts: {}, leases: { acc3: foreignLease("acc3", { cdp: "33103", model: "pro", site: "gemini" }) } });
    const p = launchProvider(ws, {
      collectMs: 100_000, // initial collect eats 100s; restart gets fresh 130s!
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T0 + 150_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc3) { delete st.leases.acc3; writeFileSync(stateFile, JSON.stringify(st)); }
        }
      }`,
      modelFn: `(opt) => opt.accountId === "acc1" ? { text: ${JSON.stringify(REFUSAL_TEXT)} } : { text: ${JSON.stringify(OK_ANSWER)} }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc3"]);
  }

  // 2. Non-answer on acc1 -> acc3 in cooldown longer than wait limit -> accounts=none-left
  {
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
      busyWaitMs: { neon: 30_000 },
    });
    ws.writeState({ accounts: { acc3: { cooldownUntilMs: T0 + 300_000 } }, leases: {} });
    const p = launchProvider(ws, { modelFn: `() => ({ text: ${JSON.stringify(REFUSAL_TEXT)} })` });
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /model refused:.*accounts=none-left/);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1"]);
  }

  // 3. Stall on acc3 after non-answer on acc1 does NOT return to acc1; excludedAccounts survives turn recovery
  {
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
    });
    const p1 = launchProvider(ws, {
      modelFn: `(opt, count) => {
        if (opt.accountId === "acc1") return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        if (count === 2) throw Object.assign(new Error("generation stalled"), { code: "WEB_GEMINI_STALLED" });
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res1 = await p1.prompt(await p1.newSession());
    assert.equal(res1.result?.stopReason, "end_turn", JSON.stringify(res1));
    assert.deepEqual(p1.requests().map((r) => r.accountId), ["acc1", "acc3", "acc3"]);
    assert.deepEqual(ws.lastTurn().excludedAccounts, ["acc1"]);
    await p1.close();

    // Recovery: simulate crash after non-answer on acc1 (unfinished turn with excludedAccounts: ["acc1"])
    const ws2 = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
    });
    const pCrash = launchProvider(ws2, {
      modelFn: `(opt) => {
        if (opt.accountId === "acc1") return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        process.kill(process.pid, "SIGKILL");
      }`,
    });
    const sid = await pCrash.newSession();
    pCrash.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: TASK_PROMPT }] } }) + "\n");
    await once(pCrash.child, "exit");
    assert.deepEqual(ws2.lastTurn().excludedAccounts, ["acc1"]);

    // Resume in new process: acc1 is free, yet excludedAccounts persists so it picks acc3!
    const pResume = launchProvider(ws2);
    const loaded = await pResume.loadSession(sid);
    assert.ok(loaded.result, JSON.stringify(loaded));
    const resumed = await pResume.prompt(sid, TASK_PROMPT);
    assert.equal(resumed.result?.stopReason, "end_turn", JSON.stringify(resumed));
    assert.deepEqual(pResume.requests().map((r) => r.accountId), ["acc3"]);
  }

  // 4. Delivery failure on acc1 when acc3 is busy -> fails immediately without waiting
  {
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
      busyWaitMs: { neon: 60_000 },
    });
    ws.writeState({ accounts: {}, leases: { acc3: foreignLease("acc3", { cdp: "33103" }) } });
    const p = launchProvider(ws, {
      modelFn: `() => { throw Object.assign(new Error("upload fail"), { code: "WEB_GEMINI_DELIVERY_FAILED", deliveryStep: "attachment" }); }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.error?.message, "[web-gemini:failed] mandatory task context could not be delivered to the web model: accounts=none-left");
    assert.equal(ws.readLog("bind:busy").length, 0, "delivery retry must not wait");
  }

  // 5. AI Studio: site-unavailable on acc1 -> acc3 non-answer -> accounts=none-left, does not return to acc1
  {
    const ws = makeWorkspace(t, {
      accounts: accounts3,
      accountOrder: { neon: ["acc1", "acc3"] },
    });
    const p = launchProvider(ws, {
      site: "aistudio",
      modelFn: `(opt, _c, { AiStudioError }) => {
        if (opt.accountId === "acc1") throw new AiStudioError("unavailable", "capacity", { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
        return { text: ${JSON.stringify(REFUSAL_TEXT)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /model refused:.*accounts=none-left/);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc3"]);
  }
});

// ---------------------------------------------------------------------------
// (д2) same-account restart after stall: bind:pick.skipped reports turn-excluded
// accounts as "excluded", not "later" (review fix: excludeId was dropped)
// ---------------------------------------------------------------------------
test("(d2) stall same-account restart keeps why=excluded for excludedAccounts in bind:pick.skipped", async (t) => {
  const accounts3 = [
    ...DEFAULT_ACCOUNTS,
    { id: "acc3", email: "user3@example.org", cdpPort: 33103, priority: 10, tier: "pro" },
  ];
  const ws = makeWorkspace(t, {
    accounts: accounts3,
    accountOrder: { neon: ["acc1", "acc3"] },
  });
  const p = launchProvider(ws, {
    modelFn: `(opt, count) => {
      if (opt.accountId === "acc1") return { text: ${JSON.stringify(REFUSAL_TEXT)} };
      if (count === 2) throw Object.assign(new Error("generation stalled"), { code: "WEB_GEMINI_STALLED" });
      return { text: ${JSON.stringify(OK_ANSWER)} };
    }`,
  });
  const res = await p.prompt(await p.newSession());
  assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
  assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc3", "acc3"]);
  const pick = ws.readLog("bind:pick").at(-1).data;
  assert.equal(pick.by, "same-account");
  assert.equal(pick.skipped.find((x) => x.account === "acc1")?.why, "excluded");
  assert.equal(pick.skipped.find((x) => x.account === "acc2")?.why, "not-in-order");
});

// ---------------------------------------------------------------------------
// (д) default, priority 0 / lockedModels / modelCooldowns / tier, explicit, sticky vs convId
// ---------------------------------------------------------------------------
test("(e) default fallback, hard exclusions still enforced, explicit ignores order, s.backend without convId re-selected while convId stays pinned", async (t) => {
  const backends = [
    { id: "acc1", cdp: "33101", priority: 10, tier: "pro" },
    { id: "acc2", cdp: "33102", priority: 15, tier: "ultra" },
    { id: "acc3", cdp: "33103", priority: 0, tier: "pro" },
  ];
  const settings = parsePoolSettings({ accountOrder: { default: ["acc3", "acc1", "acc2"] } }, backends.map((b) => b.id), { models: MODELS, resolveModelId });
  const state = {
    accounts: {
      acc1: { lockedModels: ["pro"], modelCooldowns: { hydrogen: T0 + 60_000 } },
    },
    leases: {},
  };
  // acc3 has priority 0 -> skipped; acc1 wins for neon
  assert.equal(pickBackendFromState(state, null, "o", T0, "neon", backends, tmpdir(), "gemini", { poolSettings: settings }).backend.id, "acc1");
  // acc1 has lockedModels: ["pro"] -> acc2 wins for pro
  assert.equal(pickBackendFromState(state, null, "o", T0, "pro", backends, tmpdir(), "gemini", { poolSettings: settings }).backend.id, "acc2");
  // acc1 has modelCooldowns.hydrogen -> acc2 wins for hydrogen
  assert.equal(pickBackendFromState(state, null, "o", T0, "hydrogen", backends, tmpdir(), "gemini", { poolSettings: settings }).backend.id, "acc2");
  // acc1 is pro tier -> acc2 wins for carbon on gemini
  assert.equal(pickBackendFromState(state, null, "o", T0, "carbon", backends, tmpdir(), "gemini", { poolSettings: settings }).backend.id, "acc2");

  // Sticky s.backend without convId is NOT reused when accountOrder is set, whereas with convId it stays pinned
  const ws = makeWorkspace(t, {
    accounts: DEFAULT_ACCOUNTS,
    accountOrder: { neon: ["acc1", "*"] },
  });
  const p = launchProvider(ws, {
    task: false,
    modelFn: `(_opt, count) => count === 1 ? { convId: null, text: "turn1" } : { convId: "conv-kept", text: "turn2" }`,
  });
  const s = await p.newSession();
  // First turn with acc1 busy -> takes acc2, returns convId: null (no conversation started!)
  ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1") } });
  const r1 = await p.prompt(s, "hi 1");
  assert.equal(r1.result?.stopReason, "end_turn");
  assert.equal(p.requests().at(-1).accountId, "acc2");
  // Free acc1 -> next turn has s.backend=acc2 but !s.convId -> re-selects acc1!
  ws.writeState({ accounts: {}, leases: {} });
  const r2 = await p.prompt(s, "hi 2");
  assert.equal(r2.result?.stopReason, "end_turn");
  assert.equal(p.requests().at(-1).accountId, "acc1");
  // Now convId="conv-kept" on acc1! Even if we switch model to carbon or acc1 is outside order, convId stays pinned on acc1
  const r3 = await p.prompt(s, "hi 3");
  assert.equal(r3.result?.stopReason, "end_turn");
  assert.equal(p.requests().at(-1).accountId, "acc1");
  assert.equal(ws.readLog("bind:pick").at(-1).data.by, "pinned");
});

// ---------------------------------------------------------------------------
// (е) invalid settings: pool:settings-invalid once, fallback to default, bans survive
// ---------------------------------------------------------------------------
test("(f) every settings error logs pool:settings-invalid once, default fallback works, known bans survive", async (t) => {
  // Unit coverage of every error reason
  const p1 = parsePoolSettings({
    accountOrder: "bad",
    busyWaitMs: [],
  }, ["acc1", "acc2"], { models: MODELS, resolveModelId });
  assert.deepEqual(p1.issues, [
    { field: "accountOrder", key: null, item: null, why: "not-object" },
    { field: "busyWaitMs", key: null, item: null, why: "not-object" },
  ]);

  const p2 = parsePoolSettings({
    accountOrder: {
      bogus: ["acc1"],
      pro: "not-array",
      hydrogen: [],
      carbon: [123, "missing-id", "acc2", "acc2", "!acc2", "!missing"],
      neon: ["missing-only"],
      "flash-lite": ["missing-id", "!acc2"],
    },
    busyWaitMs: {
      bogus: 1000,
      neon: -1,
      pro: 1_200_001,
      carbon: 1.5,
      default: 0,
    },
  }, ["acc1", "acc2"], { models: MODELS, resolveModelId });

  const whys = p2.issues.map((i) => `${i.field}:${i.key}:${i.item}:${i.why}`);
  assert.ok(whys.includes("accountOrder:bogus:null:unknown-model"));
  assert.ok(whys.includes("accountOrder:pro:null:not-array"));
  assert.ok(whys.includes("accountOrder:hydrogen:null:empty"));
  assert.ok(whys.includes("accountOrder:carbon:123:not-string"));
  assert.ok(whys.includes("accountOrder:carbon:missing-id:unknown-id"));
  assert.ok(whys.includes("accountOrder:carbon:acc2:denied"));
  assert.ok(whys.includes("accountOrder:carbon:acc2:duplicate"));
  assert.ok(whys.includes("accountOrder:carbon:!missing:unknown-id"));
  assert.ok(whys.includes("accountOrder:neon:null:empty"));
  assert.ok(whys.includes("busyWaitMs:bogus:null:unknown-model"));
  assert.ok(whys.includes("busyWaitMs:neon:null:bad-value"));
  assert.ok(whys.includes("busyWaitMs:pro:null:bad-value"));
  assert.ok(whys.includes("busyWaitMs:carbon:null:bad-value"));

  // ["missing-id", "!acc2"] -> ban acc2 stays, others allowed
  assert.equal(p2.accountOrder["flash-lite"].strict, true);
  assert.equal(p2.accountOrder["flash-lite"].allowed.has("acc1"), true);
  assert.equal(p2.accountOrder["flash-lite"].allowed.has("acc2"), false);

  // ["*", "!unknown"] -> unknown skipped, list becomes non-strict
  const p3 = parsePoolSettings({ accountOrder: { neon: ["*", "!нет-такого"] } }, ["acc1", "acc2"], { models: MODELS, resolveModelId });
  assert.equal(p3.accountOrder.neon.strict, false);
  assert.deepEqual(p3.issues, [{ field: "accountOrder", key: "neon", item: "!нет-такого", why: "unknown-id" }]);

  // ["*", "acc2", "!acc2"] -> only acc2 skipped with why: "denied"
  const p4 = parsePoolSettings({ accountOrder: { neon: ["*", "acc2", "!acc2"] } }, ["acc1", "acc2"], { models: MODELS, resolveModelId });
  assert.deepEqual(p4.issues, [{ field: "accountOrder", key: "neon", item: "acc2", why: "denied" }]);
  assert.equal(p4.accountOrder.neon.strict, true);
  assert.equal(p4.accountOrder.neon.allowed.has("acc2"), false);

  // Runtime: neon: [] + default: ["acc1"] and busyWaitMs: { neon: -1, default: 0 }
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: [], default: ["acc1"] },
      busyWaitMs: { neon: -1, default: 0 },
    });
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1") } });
    const p = launchProvider(ws);
    const r1 = await p.prompt(await p.newSession());
    assert.match(r1.error?.message ?? "", /reason=busy .* rule=no-wait/, "default busyWaitMs=0 and default accountOrder=['acc1'] apply");
    await p.prompt(await p.newSession());
    const inv = ws.readLog("pool:settings-invalid");
    assert.equal(inv.filter((e) => e.data.field === "accountOrder" && e.data.why === "empty").length, 1);
    assert.equal(inv.filter((e) => e.data.field === "busyWaitMs" && e.data.why === "bad-value").length, 1);
  }
});

// ---------------------------------------------------------------------------
// (е2) unreadable pool file + pool-add.mjs protection & preservation
// ---------------------------------------------------------------------------
test("(f2) unreadable pool file refuses auto before collect, allows explicit and continued conv, missing file keeps legacy, pool-add protects file", async (t) => {
  for (const badContent of ["{\"accounts\": [", "[]"]) {
    const ws = makeWorkspace(t, badContent);
    // Fallback accounts in accounts/<label>/backend.json
    for (const acc of DEFAULT_ACCOUNTS) {
      const d = join(ws.state, "accounts", acc.id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "backend.json"), JSON.stringify({ profile: acc.id, cdp: String(acc.cdpPort), priority: acc.priority, tier: acc.tier }));
    }

    const p = launchProvider(ws);
    // auto refuses before collect
    const rAuto = await p.prompt(await p.newSession());
    assert.equal(rAuto.error?.message, "[web-gemini:failed] account unavailable: accounts=pool-unreadable evidence=none");
    assert.equal(p.collects().length, 0);
    await p.prompt(await p.newSession());
    assert.equal(ws.readLog("pool:settings-invalid").filter((e) => e.data.why === "unreadable").length, 1);

    // explicit account works
    const sExp = await p.newSession();
    await p.setAccount(sExp, "acc1");
    const rExp = await p.prompt(sExp);
    assert.equal(rExp.result?.stopReason, "end_turn", JSON.stringify(rExp));

    // started conversation continues on auto (ordinary chat with convId)
    const pc = launchProvider(ws, { task: false });
    const sc = await pc.newSession();
    await pc.setAccount(sc, "acc1");
    const rc1 = await pc.prompt(sc, "first");
    assert.equal(rc1.result?.stopReason, "end_turn");
    // Now switch account option back? Setting account resets convId, so verify pinned conv via pre-saved chat record!
    await pc.close();
    await p.close();

    // pool-add.mjs on unreadable file exits 1, preserves bytes, creates no backend.json, spawns no Chrome
    const beforeBytes = readFileSync(ws.pool);
    const addRes = spawnSync(process.execPath, [poolAddScript, "newacc", "33999"], {
      env: { ...process.env, WEB_GEMINI_STATE_DIR: ws.state, WEB_GEMINI_POOL_FILE: ws.pool, GEMINI_NO_AUTOSPAWN: "1" },
      encoding: "utf8",
    });
    assert.equal(addRes.status, 1, addRes.stderr);
    assert.deepEqual(readFileSync(ws.pool), beforeBytes);
    assert.equal(existsSync(join(ws.state, "accounts", "newacc", "backend.json")), false);
  }

  // Started conversation continues even with unreadable pool.json (via restored chat with convId)
  {
    const ws = makeWorkspace(t, { accounts: DEFAULT_ACCOUNTS });
    for (const acc of DEFAULT_ACCOUNTS) {
      const d = join(ws.state, "accounts", acc.id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "backend.json"), JSON.stringify({ profile: acc.id, cdp: String(acc.cdpPort), priority: acc.priority, tier: acc.tier }));
    }
    const p1 = launchProvider(ws, { task: false });
    const sid = await p1.newSession();
    const r1 = await p1.prompt(sid, "hello 1");
    assert.equal(r1.result?.stopReason, "end_turn");
    await p1.close();

    // Corrupt pool.json before restart -> restored chat has convId, continues normally!
    writeFileSync(ws.pool, "{corrupt");
    const p2 = launchProvider(ws, { task: false });
    const loaded = await p2.loadSession(sid);
    assert.ok(loaded.result, JSON.stringify(loaded));
    const r2 = await p2.prompt(sid, "hello 2");
    assert.equal(r2.result?.stopReason, "end_turn", JSON.stringify(r2));
  }

  // Missing pool file is NOT an error -> legacy behavior
  {
    const ws = makeWorkspace(t, null, { writePool: false });
    for (const acc of DEFAULT_ACCOUNTS) {
      const d = join(ws.state, "accounts", acc.id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "backend.json"), JSON.stringify({ profile: acc.id, cdp: String(acc.cdpPort), priority: acc.priority, tier: acc.tier }));
    }
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.equal(ws.readLog("pool:settings-invalid").length, 0);
  }

  // Valid pool.json: pool-add.mjs preserves accountOrder and busyWaitMs
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!acc2"] },
      busyWaitMs: { carbon: 0, default: 60_000 },
    });
    // GEMINI_NO_AUTOSPAWN=1 ensures ensureChrome fails cleanly after atomic write without launching Chrome
    spawnSync(process.execPath, [poolAddScript, "acc3", "33103", "10", "u3@example.com", "pro"], {
      env: { ...process.env, WEB_GEMINI_STATE_DIR: ws.state, WEB_GEMINI_POOL_FILE: ws.pool, GEMINI_NO_AUTOSPAWN: "1" },
      encoding: "utf8",
    });
    const updated = JSON.parse(readFileSync(ws.pool, "utf8"));
    assert.ok(updated.accounts.some((a) => a.id === "acc3"));
    assert.deepEqual(updated.accountOrder, { neon: ["*", "!acc2"] });
    assert.deepEqual(updated.busyWaitMs, { carbon: 0, default: 60_000 });
  }
});

// ---------------------------------------------------------------------------
// (е3) pool-add.mjs --check
// ---------------------------------------------------------------------------
test("(f3) pool-add.mjs --check validates settings, matches provider issues, never writes state or pool", async (t) => {
  const runCheck = (ws) => spawnSync(process.execPath, [poolAddScript, "--check"], {
    env: { ...process.env, WEB_GEMINI_STATE_DIR: ws.state, WEB_GEMINI_POOL_FILE: ws.pool },
    encoding: "utf8",
  });

  // Valid strict config -> exit 0, acc2 among closed, state dir untouched
  {
    const ws = makeWorkspace(t, {
      accounts: [...DEFAULT_ACCOUNTS, { id: "acc3", cdpPort: 33103, priority: 10, tier: "pro" }],
      accountOrder: { neon: ["*", "!acc2"], default: ["acc1", "*"] },
      busyWaitMs: { carbon: 0, default: 60_000 },
    });
    const beforePool = readFileSync(ws.pool, "utf8");
    const beforeFiles = readdirSync(ws.state).sort();
    const res = runCheck(ws);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp(`^pool: .*pool\\.json`));
    assert.match(res.stdout, /neon: свой ключ; разрешены: \{acc1, acc3\}; закрыты: acc2; busyWaitMs: 60000 \(default\)/);
    assert.match(res.stdout, /carbon: default; разрешены: acc1 → \{acc2, acc3\}; закрыты: нет; busyWaitMs: 0/);
    assert.equal(readFileSync(ws.pool, "utf8"), beforePool);
    assert.deepEqual(readdirSync(ws.state).sort(), beforeFiles, "state dir unchanged (no log/ledger created)");
  }

  // Typo in !id -> exit 1, names skipped item, acc2 among allowed; issues match provider's pool:settings-invalid
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["*", "!нет-такого"], pro: [] },
      busyWaitMs: { carbon: -5 },
    });
    const check = runCheck(ws);
    assert.equal(check.status, 1);
    assert.match(check.stdout, /neon:.*разрешены:.*acc2.*закрыты: нет/);
    assert.match(check.stdout, /accountOrder\.neon: пропущен "!нет-такого" — unknown-id/);
    assert.match(check.stdout, /accountOrder\.pro: empty/);
    assert.match(check.stdout, /busyWaitMs\.carbon: bad-value/);

    const p = launchProvider(ws);
    await p.newSession();
    await p.close();
    const providerIssues = ws.readLog("pool:settings-invalid").map((e) => e.data);
    assert.equal(providerIssues.length, 3);
    assert.ok(providerIssues.some((i) => i.field === "accountOrder" && i.key === "neon" && i.item === "!нет-такого" && i.why === "unknown-id"));
    assert.ok(providerIssues.some((i) => i.field === "accountOrder" && i.key === "pro" && i.why === "empty"));
    assert.ok(providerIssues.some((i) => i.field === "busyWaitMs" && i.key === "carbon" && i.why === "bad-value"));
  }

  // none-allowed, unreadable, missing -> exit 1
  {
    const wsNone = makeWorkspace(t, { accounts: DEFAULT_ACCOUNTS, accountOrder: { neon: ["*", "!acc1", "!acc2"] } });
    const rNone = runCheck(wsNone);
    assert.equal(rNone.status, 1);
    assert.match(rNone.stdout, /none-allowed/);

    const wsBad = makeWorkspace(t, "{bad");
    const rBad = runCheck(wsBad);
    assert.equal(rBad.status, 1);
    assert.match(rBad.stdout, /unreadable/);

    const wsMissing = makeWorkspace(t, null, { writePool: false });
    const rMissing = runCheck(wsMissing);
    assert.equal(rMissing.status, 1);
  }
});

// ---------------------------------------------------------------------------
// (ж) busyWaitMs: 0 -> immediate refusal, rule=no-wait waited=0m0s, no collect, no lease
// ---------------------------------------------------------------------------
test("(g) busyWaitMs: 0 refuses immediately with rule=no-wait waited=0m0s without collecting or leasing", async (t) => {
  const ws = makeWorkspace(t, {
    accounts: [{ id: "acc2", cdpPort: 33102, priority: 15, tier: "ultra" }],
    busyWaitMs: { carbon: 0 },
  });
  ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { startedMs: T0 - 90_000, model: "neon", site: "gemini", cdp: "33102" }) } });
  const p = launchProvider(ws);
  const s = await p.newSession();
  await p.setModel(s, "carbon");
  const res = await p.prompt(s);
  assert.match(res.error?.message ?? "", /^\[web-gemini:failed\] account unavailable: reason=busy until=\S+ holder=neon age=1m30s waited=0m0s rule=no-wait evidence=none$/);
  assert.equal(p.collects().length, 0);
  assert.deepEqual(p.requests(), []);
  assert.equal(ws.readState().leases.acc2.pid, process.pid);
});

// ---------------------------------------------------------------------------
// (з) busyWaitMs: 60000 — exact 60s regardless of holder age, freed at 59s succeeds, AI Studio model-missing resets timer
// ---------------------------------------------------------------------------
test("(h) busyWaitMs: 60000 refuses at exact 60s regardless of holder age, acquires when freed at 59s, resets after AI Studio model-missing", async (t) => {
  for (const ageSec of [30, 300, 1200]) {
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc2", cdpPort: 33102, priority: 15, tier: "ultra" }],
      busyWaitMs: { carbon: 60_000 },
    });
    ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { startedMs: T0 - ageSec * 1000, acquiredMs: T0, model: "neon", site: "gemini", cdp: "33102" }) } });
    const p = launchProvider(ws, { collectMs: 25_000 });
    const s = await p.newSession();
    await p.setModel(s, "carbon");
    const res = await p.prompt(s);
    assert.match(res.error?.message ?? "", /waited=1m0s rule=timeout evidence=none/, `ageSec=${ageSec}`);
    const ref = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref.wait.waitedMs, 60_000, `ageSec=${ageSec}`);
    assert.equal(ref.wait.limitMs, 60_000, `ageSec=${ageSec}`);
  }

  // Freed at 59th second -> acquires it
  {
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc2", cdpPort: 33102, priority: 15, tier: "ultra" }],
      busyWaitMs: { carbon: 60_000 },
    });
    ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { startedMs: T0 - 10_000, model: "neon", site: "gemini", cdp: "33102" }) } });
    const p = launchProvider(ws, {
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T0 + 59_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc2) { delete st.leases.acc2; writeFileSync(stateFile, JSON.stringify(st)); }
        }
      }`,
    });
    const s = await p.newSession();
    await p.setModel(s, "carbon");
    const res = await p.prompt(s);
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    const pick = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick.wait.outcome, "acquired");
    assert.equal(pick.wait.limitMs, 60_000);
    assert.ok(pick.wait.waitedMs <= 60_000);
  }

  // AI Studio: acc1 returns MODEL_MISSING, then acc2 is busy -> fresh 60s wait starts from next busy
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "acc2"] },
      busyWaitMs: { neon: 60_000 },
    });
    ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { startedMs: T0 - 10_000, model: "carbon", site: "gemini", cdp: "33102" }) } });
    const p = launchProvider(ws, {
      site: "aistudio",
      modelFn: `(opt, _c, { AiStudioError, advance }) => {
        advance(40_000);
        throw new AiStudioError("missing", "not in list", { code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING" });
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /waited=1m0s rule=timeout/);
    const ref = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref.wait.waitedMs, 60_000);
    assert.equal(ref.wait.limitMs, 60_000);
  }
});

// ---------------------------------------------------------------------------
// (и) ordinary chat and continued conv wait 130s even at busyWaitMs: 0; explicit task refuses immediately
// ---------------------------------------------------------------------------
test("(i) ordinary chat and continued conv ignore busyWaitMs: 0 and wait 130s; explicit account in new task refuses immediately", async (t) => {
  // 1. Ordinary chat with busyWaitMs: 0 waits 130s
  {
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }],
      busyWaitMs: { neon: 0 },
    });
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1") } });
    const p = launchProvider(ws, { task: false });
    const res = await p.prompt(await p.newSession(), "hello");
    assert.ok(res.error);
    const ref = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref.wait.rule, "timeout");
    assert.ok(ref.wait.waitedMs >= 130_000);
  }

  // 2. Continued conversation (task with s.convId) ignores busyWaitMs: 0 and waits 130s
  {
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }],
      busyWaitMs: { neon: 0 },
    });
    const p = launchProvider(ws);
    const s = await p.newSession();
    const r1 = await p.prompt(s);
    assert.equal(r1.result?.stopReason, "end_turn");
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1") } });
    const r2 = await p.prompt(s, "# P600-2 · Follow-up\n\n## Description\n\nFollow up on untouched.md.\n\nEnd with {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N}");
    assert.match(r2.error?.message ?? "", /rule=timeout/);
    const ref = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref.wait.rule, "timeout");
    assert.ok(ref.wait.waitedMs >= 130_000);
  }

  // 3. Explicit account in new task turn refuses immediately at busyWaitMs: 0
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      busyWaitMs: { neon: 0 },
    });
    ws.writeState({ accounts: {}, leases: { acc2: foreignLease("acc2", { cdp: "33102" }) } });
    const p = launchProvider(ws);
    const s = await p.newSession();
    await p.setAccount(s, "acc2");
    const res = await p.prompt(s);
    assert.match(res.error?.message ?? "", /rule=no-wait/);
    assert.equal(p.collects().length, 0);
  }
});

// ---------------------------------------------------------------------------
// (к) cooldown vs busy interaction
// ---------------------------------------------------------------------------
test("(j) cooldown interaction: long cooldown ignored for wait, short cooldown waited if <= limit, legacy 5m cooldown treated as busy", async (t) => {
  const accounts2 = [
    { id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" },
    { id: "acc3", cdpPort: 33103, priority: 10, tier: "pro" },
  ];

  // 1. acc1 busy, acc3 in cooldown 1h -> only acc1 waited; waitedOut on acc1 makes 2nd site refuse immediately
  {
    const ws = makeWorkspace(t, { accounts: accounts2, busyWaitMs: { neon: 60_000 } });
    ws.writeState({
      accounts: { acc3: { cooldownUntilMs: T0 + 3600_000, sites: { aistudio: { cooldownUntilMs: T0 + 3600_000 } } } },
      leases: { acc1: foreignLease("acc1", { model: "pro", site: "gemini" }) },
    });
    const pg = launchProvider(ws, { site: "gemini" });
    const rg = await pg.prompt(await pg.newSession());
    assert.match(rg.error?.message ?? "", /rule=timeout/);
    const refG = ws.readLog("bind:refused").at(-1).data;
    assert.deepEqual(refG.wait.holders.map((h) => h.account), ["acc1"]);

    const pa = launchProvider(ws, { site: "aistudio", initialNow: T0 + 65_000 });
    const ra = await pa.prompt(await pa.newSession());
    assert.match(ra.error?.message ?? "", /rule=already-waited/);
    assert.equal(pa.collects().length, 0);
  }

  // 2. All candidates in cooldown longer than limit -> immediate refusal WITHOUT reason=busy
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }], busyWaitMs: { neon: 30_000 } });
    ws.writeState({ accounts: { acc1: { cooldownUntilMs: T0 + 60_000 } }, leases: {} });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.doesNotMatch(res.error.message, /reason=busy/);
  }

  // 3. acc1 cooldown ends in 60s: busyWaitMs=130000 acquires it; 30000 and 0 refuse immediately without reason=busy
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }], busyWaitMs: { neon: 130_000 } });
    ws.writeState({ accounts: { acc1: { cooldownUntilMs: T0 + 60_000 } }, leases: {} });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    const pick = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick.wait.outcome, "acquired");
    assert.deepEqual(pick.wait.holders, [{ account: "acc1", model: null, site: null, ageMs: null }]);

    const ws0 = makeWorkspace(t, { accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }], busyWaitMs: { neon: 0 } });
    ws0.writeState({ accounts: { acc1: { cooldownUntilMs: T0 + 60_000 } }, leases: {} });
    const p0 = launchProvider(ws0);
    const r0 = await p0.prompt(await p0.newSession());
    assert.doesNotMatch(r0.error?.message ?? "", /reason=busy/);
  }

  // 4. Without settings and cooldown 5 min -> waits 130s and refuses with reason=busy ... holder=unknown age=-
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }] });
    ws.writeState({ accounts: { acc1: { cooldownUntilMs: T0 + 5 * 60_000 } }, leases: {} });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.match(res.error?.message ?? "", /account unavailable: reason=busy until=\S+ holder=unknown age=- waited=\d+m\d+s rule=timeout evidence=none/);
  }
});

// ---------------------------------------------------------------------------
// (л) neighbor route with busyWaitMs: 60000 — already-waited vs all 5 wait-own-term cases
// ---------------------------------------------------------------------------
test("(k) cross-site already-waited refuses before collect; same site, other model, new lease, >5m mark, or unmarked second candidate wait their own term", async (t) => {
  const accounts2 = [
    { id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" },
    { id: "acc3", cdpPort: 33103, priority: 10, tier: "pro" },
  ];
  const single = [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }];

  // 1. Gemini Web times out at 60s -> AI Studio refuses before collect with rule=already-waited
  const ws = makeWorkspace(t, { accounts: single, busyWaitMs: { neon: 60_000, pro: 60_000 } });
  ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { model: "carbon", site: "gemini" }) } });
  const pg = launchProvider(ws, { site: "gemini" });
  const rg = await pg.prompt(await pg.newSession());
  assert.match(rg.error?.message ?? "", /rule=timeout/);
  assert.equal(ws.readState().leases.acc1.waitedOut.neon.site, "gemini");
  const markedAt = ws.readState().leases.acc1.waitedOut.neon.at;

  // Other site (aistudio), same model (neon), fresh mark -> already-waited before collect!
  const pa = launchProvider(ws, { site: "aistudio", initialNow: markedAt + 10_000 });
  const ra = await pa.prompt(await pa.newSession());
  assert.match(ra.error?.message ?? "", /rule=already-waited/);
  assert.equal(pa.collects().length, 0);
  assert.equal(ws.readLog("bind:refused").at(-1).data.beforeCollect, true);

  // Same site (gemini) -> waits its own 60s
  const pg2 = launchProvider(ws, { site: "gemini", initialNow: markedAt + 10_000 });
  const rg2 = await pg2.prompt(await pg2.newSession());
  assert.match(rg2.error?.message ?? "", /waited=1m0s rule=timeout/);
  assert.equal(pg2.collects().length, 1);

  // Different model (pro) on other site -> waits its own 60s
  const paPro = launchProvider(ws, { site: "aistudio", initialNow: markedAt + 10_000 });
  const sPro = await paPro.newSession();
  await paPro.setModel(sPro, "pro");
  const rPro = await paPro.prompt(sPro);
  assert.match(rPro.error?.message ?? "", /waited=1m0s rule=timeout/);
  assert.equal(paPro.collects().length, 1);

  // Mark older than 5 minutes (> 300_000 ms) -> waits its own 60s
  ws.writeState({
    accounts: {},
    leases: {
      acc1: foreignLease("acc1", {
        acquiredMs: markedAt + BUSY_WAITED_TTL_MS + 1000,
        startedMs: T0,
        waitedOut: { neon: { at: markedAt, site: "gemini" } },
      }),
    },
  });
  const paOld = launchProvider(ws, { site: "aistudio", initialNow: markedAt + BUSY_WAITED_TTL_MS + 1000 });
  const rOld = await paOld.prompt(await paOld.newSession());
  assert.match(rOld.error?.message ?? "", /waited=1m0s rule=timeout/);

  // New lease on same account (without waitedOut) -> waits its own 60s
  ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { acquiredMs: markedAt + 10_000, startedMs: markedAt + 10_000 }) } });
  const paNew = launchProvider(ws, { site: "aistudio", initialNow: markedAt + 10_000 });
  const rNew = await paNew.prompt(await paNew.newSession());
  assert.match(rNew.error?.message ?? "", /waited=1m0s rule=timeout/);

  // Second busy candidate without mark -> waits its own 60s
  const ws2 = makeWorkspace(t, { accounts: accounts2, busyWaitMs: { neon: 60_000 } });
  ws2.writeState({
    accounts: {},
    leases: {
      acc1: foreignLease("acc1", { waitedOut: { neon: { at: T0, site: "gemini" } } }),
      acc3: foreignLease("acc3", { cdp: "33103" }),
    },
  });
  const pa2 = launchProvider(ws2, { site: "aistudio", initialNow: T0 + 10_000 });
  const r2 = await pa2.prompt(await pa2.newSession());
  assert.match(r2.error?.message ?? "", /waited=1m0s rule=timeout/);
});

// ---------------------------------------------------------------------------
// (м) shared lease across sites, startedMs preserved across renewal, legacy lease -> holder=unknown age=-
// ---------------------------------------------------------------------------
test("(l) cross-site lease reports holder model & age; renewal preserves startedMs; lease without startedMs gives holder=unknown age=-", async (t) => {
  // acquireInState sets startedMs, model, site; renewal only updates acquiredMs
  const state = { accounts: {}, leases: {} };
  const b = { id: "acc1", cdp: "33101" };
  acquireInState(state, b, `${process.pid}:s1`, T0, "aistudio", "carbon");
  assert.equal(state.leases.acc1.startedMs, T0);
  assert.equal(state.leases.acc1.acquiredMs, T0);
  assert.equal(state.leases.acc1.model, "carbon");
  assert.equal(state.leases.acc1.site, "aistudio");
  state.leases.acc1.acquiredMs = T0 + 60_000;
  assert.equal(state.leases.acc1.startedMs, T0);

  // Account held by aistudio turn -> gemini sees holder=carbon and exact age
  const ws = makeWorkspace(t, { accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }], busyWaitMs: { neon: 0 } });
  ws.writeState({
    accounts: {},
    leases: { acc1: foreignLease("acc1", { startedMs: T0 - 125_000, acquiredMs: T0 - 5_000, model: "carbon", site: "aistudio" }) },
  });
  const pg = launchProvider(ws, { site: "gemini" });
  const rg = await pg.prompt(await pg.newSession());
  assert.match(rg.error?.message ?? "", /holder=carbon age=2m5s waited=0m0s rule=no-wait/);
  assert.deepEqual(ws.readLog("bind:refused").at(-1).data.wait.holders, [
    { account: "acc1", model: "carbon", site: "aistudio", ageMs: 125_000 },
  ]);

  // Legacy lease without startedMs -> holder=unknown age=-
  ws.writeState({
    accounts: {},
    leases: { acc1: { pid: process.pid, acquiredMs: T0, cdp: "33101" } },
  });
  const rgLegacy = await pg.prompt(await pg.newSession());
  assert.match(rgLegacy.error?.message ?? "", /holder=unknown age=- waited=0m0s rule=no-wait/);
  assert.deepEqual(ws.readLog("bind:refused").at(-1).data.wait.holders, [
    { account: "acc1", model: null, site: null, ageMs: null },
  ]);
});

// ---------------------------------------------------------------------------
// (н) Gemini Web pinned/explicit cooldown/parked string, identical busy string, no ms / .429 / account names, watchdog patterns
// ---------------------------------------------------------------------------
test("(m) Gemini Web pinned/explicit cooldown & parked use account unavailable; busy string identical across sites without ms/.429/account names; none-left clean of watchdog patterns", async (t) => {
  const watchdogRe = createWatchdogPatternRegExp([...BUILTIN_QUOTA_PATTERNS, ...BUILTIN_UNAVAILABLE_PATTERNS]);

  // 1. Explicit and pinned account in cooldown / parked on Gemini Web WITHOUT settings
  const ws = makeWorkspace(t, { accounts: DEFAULT_ACCOUNTS });
  const p = launchProvider(ws, { site: "gemini" });

  const sExp = await p.newSession();
  await p.setAccount(sExp, "acc1");
  // Until with .429 ms!
  const until429 = Date.parse("2026-12-26T01:02:03.429Z");
  for (const [health, expectedReason] of [
    [{ cooldownUntilMs: until429, parkedReason: null }, "cooldown"],
    [{ cooldownUntilMs: until429, parkedReason: "auth-dead" }, "parked"],
  ]) {
    ws.writeState({ accounts: { acc1: health }, leases: {} });
    const res = await p.prompt(sExp);
    assert.equal(res.error?.message, `[web-gemini:failed] account unavailable: reason=${expectedReason} until=2026-12-26T01:02:03Z evidence=none`);
    assert.equal(watchdogRe.test(res.error.message), false, "no .429 watchdog match");
    watchdogRe.lastIndex = 0;
  }

  // Pinned conversation (s.convId) in cooldown / parked on Gemini Web
  ws.writeState({ accounts: {}, leases: {} });
  const sPin = await p.newSession();
  const rOk = await p.prompt(sPin);
  assert.equal(rOk.result?.stopReason, "end_turn");
  const pinnedId = p.requests().at(-1).accountId;
  ws.writeState({ accounts: { [pinnedId]: { cooldownUntilMs: until429, parkedReason: "unknown-dialog" } }, leases: {} });
  const rPin = await p.prompt(sPin, "# P600-3 · Second\n\n## Description\n\nCheck untouched.md.\n\nEnd with {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N}");
  assert.equal(rPin.error?.message, "[web-gemini:failed] account unavailable: reason=parked until=2026-12-26T01:02:03Z evidence=none");

  // 2. Busy string identical on both sites, no milliseconds (.429 stripped), no account names, no watchdog pattern match
  const wsBusy = makeWorkspace(t, {
    accounts: [{ id: "secret-account-name", email: "priv@example.com", cdpPort: 33101, priority: 10, tier: "pro" }],
    busyWaitMs: { neon: 0 },
  });
  const leaseAt429 = Date.parse("2026-12-26T00:00:00.429Z");
  wsBusy.writeState({
    accounts: {},
    leases: { "secret-account-name": foreignLease("secret-account-name", { acquiredMs: leaseAt429, startedMs: leaseAt429 - 65_000, model: "carbon", site: "aistudio" }) },
  });
  const pgBusy = launchProvider(wsBusy, { site: "gemini", initialNow: leaseAt429 + 1000 });
  const paBusy = launchProvider(wsBusy, { site: "aistudio", initialNow: leaseAt429 + 1000 });
  const mg = (await pgBusy.prompt(await pgBusy.newSession())).error?.message;
  const ma = (await paBusy.prompt(await paBusy.newSession())).error?.message;
  assert.equal(mg, ma, "busy refusal string must be identical on both sites");
  assert.equal(mg, "[web-gemini:failed] account unavailable: reason=busy until=2026-12-26T00:10:00Z holder=carbon age=1m6s waited=0m0s rule=no-wait evidence=none");
  assert.doesNotMatch(mg, /secret-account-name/);
  assert.doesNotMatch(mg, /\.\d{3}Z/);
  assert.equal(watchdogRe.test(mg), false);
  watchdogRe.lastIndex = 0;

  // 3. accounts=none-left strings do not match any builtin watchdog pattern
  const noneLeftStrings = [
    formatNonAnswerReason("refused", { match: "phrase", chars: 50, generationMs: 4000, rounds: 0, retried: false, accountsNoneLeft: true }),
    formatNonAnswerReason("errored", { chars: 40, generationMs: 3000, rounds: 1, retried: false, accountsNoneLeft: true }),
    "mandatory task context could not be delivered to the web model: accounts=none-left",
  ];
  for (const s of noneLeftStrings) {
    assert.match(s, /accounts=none-left/);
    assert.equal(watchdogRe.test(s), false, s);
    watchdogRe.lastIndex = 0;
  }
});

// ---------------------------------------------------------------------------
// (о) bind:pick, bind:refused, accountPicks, busyRefusal, limitMs 85000 & 0, every why including upload-failed
// ---------------------------------------------------------------------------
test("(n) bind:pick, bind:refused, accountPicks, busyRefusal fields, limitMs after 45s & >130s collect, no emails, and every why value incl. upload-failed", async (t) => {
  // 1. Without setting: 45s collect -> limitMs = 85_000; 140s collect -> limitMs = 0; no email in logs/record
  {
    const ws = makeWorkspace(t, { accounts: [{ id: "acc1", email: "private-mail@example.org", cdpPort: 33101, priority: 10, tier: "pro" }] });
    ws.writeState({ accounts: {}, leases: { acc1: foreignLease("acc1", { model: "neon", site: "gemini" }) } });

    const p45 = launchProvider(ws, { collectMs: 45_000 });
    await p45.prompt(await p45.newSession());
    const ref45 = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref45.wait.limitMs, 85_000);
    assert.equal(ref45.wait.outcome, "refused");
    assert.equal(ref45.wait.rule, "timeout");
    const turn45 = ws.lastTurn();
    assert.equal(turn45.busyRefusal.wait.limitMs, 85_000);
    assert.equal(JSON.stringify(turn45.busyRefusal).includes("private-mail@example.org"), false);
    assert.equal(readFileSync(join(ws.state, "acp-server.log"), "utf8").includes("private-mail@example.org"), false);

    const p140 = launchProvider(ws, { collectMs: 140_000 });
    await p140.prompt(await p140.newSession());
    const ref140 = ws.readLog("bind:refused").at(-1).data;
    assert.equal(ref140.wait.limitMs, 0);
    assert.equal(ref140.wait.waitedMs, 0);
  }

  // 2. accountPicks persisted with `at` and no emails
  {
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "*"] },
    });
    const p = launchProvider(ws);
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn");
    const turn = ws.lastTurn();
    assert.ok(Array.isArray(turn.accountPicks) && turn.accountPicks.length === 1);
    assert.equal(turn.accountPicks[0].account, "acc1");
    assert.equal(turn.accountPicks[0].by, "order");
    assert.deepEqual(turn.accountPicks[0].order, ["acc1", "*"]);
    assert.equal(typeof turn.accountPicks[0].at, "number");
    assert.equal(JSON.stringify(turn.accountPicks).includes("example.org"), false);
  }

  // 3. Every `why` value in orderCandidates, including `upload-failed` with injected state
  {
    const backends = [
      { id: "a-win", cdp: "1", priority: 10, tier: "ultra" },
      { id: "a-later", cdp: "2", priority: 10, tier: "ultra" },
      { id: "a-busy", cdp: "3", priority: 10, tier: "ultra" },
      { id: "a-reap", cdp: "4", priority: 10, tier: "ultra" },
      { id: "a-cool", cdp: "5", priority: 10, tier: "ultra" },
      { id: "a-park", cdp: "6", priority: 10, tier: "ultra" },
      { id: "a-lock", cdp: "7", priority: 10, tier: "ultra" },
      { id: "a-mcool", cdp: "8", priority: 10, tier: "ultra" },
      { id: "a-tier", cdp: "9", priority: 10, tier: "pro" },
      { id: "a-dis", cdp: "10", priority: 0, tier: "ultra" },
      { id: "a-excl", cdp: "11", priority: 10, tier: "ultra" },
      { id: "a-noord", cdp: "12", priority: 10, tier: "ultra" },
      { id: "a-upfail", cdp: "13", priority: 10, tier: "ultra" },
    ];
    const parsed = parsePoolSettings({ accountOrder: { carbon: ["*", "!a-noord"] } }, backends.map((b) => b.id), { models: MODELS, resolveModelId });
    const rule = resolveOrderRule(parsed, "carbon").rule;

    const infoMap = {
      "a-win": { priority: 10, tier: "ultra", lastUsedMs: 100, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-later": { priority: 10, tier: "ultra", lastUsedMs: 200, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-busy": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: { until: T0 + 60_000, startedMs: T0 - 5000, model: "neon", site: "gemini" }, reapingUntil: 0 },
      "a-reap": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: T0 + 10_000 },
      "a-cool": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: T0 + 60_000, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-park": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: T0 + 60_000, parkedReason: "auth-dead", uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-lock": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: true, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-mcool": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: T0 + 60_000, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-tier": { priority: 10, tier: "pro", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-dis": { priority: 0, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-excl": { priority: 10, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-noord": { priority: 0, tier: "pro", lastUsedMs: 0, locked: true, modelCooldownUntil: T0 + 60_000, cooldownUntil: T0 + 60_000, parkedReason: "auth-dead", uploadFailedUntil: 0, lease: null, reapingUntil: 0 },
      "a-upfail": { priority: 20, tier: "ultra", lastUsedMs: 0, locked: false, modelCooldownUntil: 0, cooldownUntil: 0, parkedReason: null, uploadFailedUntil: T0 + 6 * 3600_000, lease: null, reapingUntil: 0 },
    };

    const res = orderCandidates({
      backends,
      orderRule: rule,
      excludeId: "a-excl",
      site: "gemini",
      model: "carbon",
      now: T0,
      hasFiles: true,
      inspect: (b) => infoMap[b.id],
    });
    assert.equal(res.winner.id, "a-win");
    const byAcc = Object.fromEntries(res.skipped.map((x) => [x.account, x]));
    assert.equal(byAcc["a-later"].why, "later");
    assert.equal(byAcc["a-busy"].why, "busy");
    assert.equal(byAcc["a-busy"].model, "neon");
    assert.equal(byAcc["a-busy"].ageMs, 5000);
    assert.equal(byAcc["a-reap"].why, "reaping");
    assert.equal(byAcc["a-cool"].why, "cooldown");
    assert.equal(byAcc["a-park"].why, "parked");
    assert.equal(byAcc["a-lock"].why, "model-locked");
    assert.equal(byAcc["a-mcool"].why, "model-cooldown");
    assert.equal(byAcc["a-tier"].why, "tier");
    assert.equal(byAcc["a-dis"].why, "disabled");
    assert.equal(byAcc["a-excl"].why, "excluded");
    assert.equal(byAcc["a-noord"].why, "not-in-order", "disallowed account always reports not-in-order even with other reasons");
    assert.equal(byAcc["a-upfail"].why, "upload-failed");

    // Verify loadState cleans expired/invalid uploadFailedUntilMs (r39)
    const dir = mkdtempSync(join(tmpdir(), "upload-fail-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const lf = join(dir, "accounts-state.json");
    const future = Date.now() + 3600_000;
    writeFileSync(lf, JSON.stringify({
      accounts: {
        a: { uploadFailedUntilMs: Date.now() - 1000 },
        b: { uploadFailedUntilMs: "bad" },
        c: { uploadFailedUntilMs: future },
      },
      leases: {},
    }));
    const loaded = loadState(lf);
    assert.equal(Object.hasOwn(loaded.accounts.a, "uploadFailedUntilMs"), false);
    assert.equal(Object.hasOwn(loaded.accounts.b, "uploadFailedUntilMs"), false);
    assert.equal(loaded.accounts.c.uploadFailedUntilMs, future);
  }
});

// ---------------------------------------------------------------------------
// (о) aistudio-ask --model: alias any case and full AI Studio id resolve to the
// pool key used by accountOrder/busyWaitMs (review fix: poolModelKey)
// ---------------------------------------------------------------------------
test("(o) poolModelKey: case-insensitive alias and full model id map to pool key", () => {
  const require = createRequire(import.meta.url);
  const driver = require(aistudioDriverPath);
  assert.equal(driver.poolModelKey("neon"), "neon");
  assert.equal(driver.poolModelKey("NEON"), "neon");
  assert.equal(driver.poolModelKey(" Neon "), "neon");
  assert.equal(driver.poolModelKey("gemini-4-neon"), "neon");
  assert.equal(driver.poolModelKey("Gemini-4-Carbon"), "carbon");
  assert.equal(driver.poolModelKey("gemini-3.5-flash-lite"), "flash-lite");
  assert.equal(driver.poolModelKey("fast"), "fast");
  assert.equal(driver.poolModelKey("gemini-9-unknown"), null);
});

// ---------------------------------------------------------------------------
// PLUG-598 (provider-argon.md §6 п. 39 (л), §2.3, §3.5.2; tools §3 r16):
// Non-answer restart on a turn older than SEND_DEADLINE_MS (20 min) under a
// larger WEB_GEMINI_SESSION_CAP_MS follows the current stage deadline, and
// busy wait restarts freshly (busyWaitMs or 130s on any list, both sites).
// ---------------------------------------------------------------------------
test("39(l): non-answer after >20 min restarts under current stage deadline and waits freshly for busy accounts across all 4 variants", async (t) => {
  const CAP_2H = { WEB_GEMINI_SESSION_CAP_MS: String(2 * 3600_000) };

  // 0. Plain restart >20 min (25 min) on both Gemini Web and AI Studio -> second send goes out, no deadline exceeded
  for (const site of ["gemini", "aistudio"]) {
    const ws = makeWorkspace(t, { accounts: DEFAULT_ACCOUNTS });
    const p = launchProvider(ws, {
      site,
      env: CAP_2H,
      modelFn: `(options, count, { advance }) => {
        if (count === 1) {
          advance(25 * 60_000);
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", `${site}: ${JSON.stringify(res)}`);
    assert.equal(p.requests().length, 2, `${site}: second send must go out`);
  }

  // Variant 1: busyWaitMs=60000 set, acc2 occupied until +40s after >20m restart -> acquired & passed
  {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "acc2"] },
      busyWaitMs: { neon: 60_000 },
    });
    ws.writeState({
      accounts: {},
      leases: { acc2: foreignLease("acc2", { startedMs: T_RESTART - 10_000, acquiredMs: T_RESTART, model: "carbon", site: "gemini", cdp: "33102" }) },
    });
    const p = launchProvider(ws, {
      site: "gemini",
      env: CAP_2H,
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T_RESTART + 40_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc2?.pid === ${process.pid}) {
            delete st.leases.acc2;
            writeFileSync(stateFile, JSON.stringify(st));
          }
        }
      }`,
      modelFn: `(options, count, { advance }) => {
        if (count === 1) {
          advance(25 * 60_000);
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", `variant 1: ${JSON.stringify(res)}`);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc2"]);
    const pick2 = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick2.wait.outcome, "acquired");
    assert.equal(pick2.wait.limitMs, 60_000);
    assert.ok(pick2.wait.waitedMs >= 40_000 && pick2.wait.waitedMs < 60_000, JSON.stringify(pick2.wait));
  }

  // Variant 2: busyWaitMs NOT set, non-strict list (single account in pool occupied by another turn
  // right after Send 1 returns on >20m turn, freed at +60s) -> acquired & passed on both sites!
  for (const site of ["gemini", "aistudio"]) {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }],
    });
    const p = launchProvider(ws, {
      site,
      env: CAP_2H,
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T_RESTART + 60_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc1?.pid === ${process.pid}) {
            delete st.leases.acc1;
            writeFileSync(stateFile, JSON.stringify(st));
          }
        }
      }`,
      modelFn: `(options, count, { advance, stateFile, readFileSync, writeFileSync }) => {
        if (count === 1) {
          advance(25 * 60_000);
          // Another turn takes acc1 as soon as server releases it (replace lease pid -> foreign pid
          // so releaseLease leaves the foreign lease intact, simulating an immediate takeover).
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          st.leases.acc1 = { pid: ${process.pid}, acquiredMs: ${T_RESTART}, startedMs: ${T_RESTART}, cdp: "33101", model: "carbon", site: ${JSON.stringify(site)} };
          writeFileSync(stateFile, JSON.stringify(st));
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", `variant 2 (${site}): ${JSON.stringify(res)}`);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc1"]);
    const pick2 = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick2.wait.outcome, "acquired");
    assert.equal(pick2.wait.limitMs, 130_000);
    assert.ok(pick2.wait.waitedMs >= 60_000 && pick2.wait.waitedMs <= 80_000, JSON.stringify(pick2.wait));
  }

  // Variant 3: busyWaitMs NOT set, strict list ["acc1", "acc2"], acc2 occupied until +60s -> acquired & passed
  {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "acc2"] },
    });
    ws.writeState({
      accounts: {},
      leases: { acc2: foreignLease("acc2", { startedMs: T_RESTART - 10_000, acquiredMs: T_RESTART, model: "carbon", site: "gemini", cdp: "33102" }) },
    });
    const p = launchProvider(ws, {
      site: "gemini",
      env: CAP_2H,
      onTickFn: `(now, { stateFile, readFileSync, writeFileSync }) => {
        if (now >= ${T_RESTART + 60_000}) {
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          if (st.leases?.acc2?.pid === ${process.pid}) {
            delete st.leases.acc2;
            writeFileSync(stateFile, JSON.stringify(st));
          }
        }
      }`,
      modelFn: `(options, count, { advance }) => {
        if (count === 1) {
          advance(25 * 60_000);
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", `variant 3: ${JSON.stringify(res)}`);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["acc1", "acc2"]);
    const pick2 = ws.readLog("bind:pick").at(-1).data;
    assert.equal(pick2.wait.outcome, "acquired");
    assert.equal(pick2.wait.limitMs, 130_000);
    assert.ok(pick2.wait.waitedMs >= 60_000 && pick2.wait.waitedMs <= 80_000, JSON.stringify(pick2.wait));
  }

  // Variant 4: account never frees after >20m restart -> rule=timeout after N (60s) or 130s (+<=15s poll step), NOT instant
  // 4a: busyWaitMs=60000
  {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "acc2"] },
      busyWaitMs: { neon: 60_000 },
    });
    ws.writeState({
      accounts: {},
      leases: { acc2: foreignLease("acc2", { startedMs: T_RESTART - 10_000, acquiredMs: T_RESTART, model: "carbon", site: "gemini", cdp: "33102" }) },
    });
    const p = launchProvider(ws, {
      site: "gemini",
      env: CAP_2H,
      modelFn: `(options, count, { advance }) => {
        if (count === 1) {
          advance(25 * 60_000);
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.match(res.error.message, /reason=busy .* waited=1m0s rule=timeout/);
    const refused = ws.readLog("bind:refused").at(-1).data;
    assert.equal(refused.wait.rule, "timeout");
    assert.equal(refused.wait.waitedMs, 60_000);
    assert.equal(refused.wait.limitMs, 60_000);
  }

  // 4b: busyWaitMs NOT set, non-strict single account -> waits 130s (+<=15s poll), NOT instant
  {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: [{ id: "acc1", cdpPort: 33101, priority: 10, tier: "pro" }],
    });
    const p = launchProvider(ws, {
      site: "gemini",
      env: CAP_2H,
      modelFn: `(options, count, { advance, stateFile, readFileSync, writeFileSync }) => {
        if (count === 1) {
          advance(25 * 60_000);
          const st = JSON.parse(readFileSync(stateFile, "utf8"));
          st.leases.acc1 = { pid: ${process.pid}, acquiredMs: ${T_RESTART}, startedMs: ${T_RESTART}, cdp: "33101", model: "carbon", site: "gemini" };
          writeFileSync(stateFile, JSON.stringify(st));
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.match(res.error.message, /reason=busy .* rule=timeout/);
    assert.doesNotMatch(res.error.message, /waited=0m0s/);
    const refused = ws.readLog("bind:refused").at(-1).data;
    assert.equal(refused.wait.rule, "timeout");
    assert.equal(refused.wait.limitMs, 130_000);
    assert.ok(refused.wait.waitedMs >= 130_000 && refused.wait.waitedMs <= 145_000, JSON.stringify(refused.wait));
  }

  // 4c: busyWaitMs NOT set, strict list ["acc1", "acc2"] -> waits 130s (+<=15s poll), NOT instant
  {
    const T_RESTART = T0 + 25 * 60_000;
    const ws = makeWorkspace(t, {
      accounts: DEFAULT_ACCOUNTS,
      accountOrder: { neon: ["acc1", "acc2"] },
    });
    ws.writeState({
      accounts: {},
      leases: { acc2: foreignLease("acc2", { startedMs: T_RESTART - 10_000, acquiredMs: T_RESTART, model: "carbon", site: "gemini", cdp: "33102" }) },
    });
    const p = launchProvider(ws, {
      site: "gemini",
      env: CAP_2H,
      modelFn: `(options, count, { advance }) => {
        if (count === 1) {
          advance(25 * 60_000);
          return { text: ${JSON.stringify(REFUSAL_TEXT)} };
        }
        return { text: ${JSON.stringify(OK_ANSWER)} };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.match(res.error.message, /reason=busy .* rule=timeout/);
    assert.doesNotMatch(res.error.message, /waited=0m0s/);
    const refused = ws.readLog("bind:refused").at(-1).data;
    assert.equal(refused.wait.rule, "timeout");
    assert.equal(refused.wait.limitMs, 130_000);
    assert.ok(refused.wait.waitedMs >= 130_000 && refused.wait.waitedMs <= 145_000, JSON.stringify(refused.wait));
  }
});

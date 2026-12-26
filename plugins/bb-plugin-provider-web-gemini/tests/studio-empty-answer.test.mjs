// PLUG-598 (provider-web-gemini-aistudio.md §6.1, §8, §9; inner-agent.md §7.3,
// §7.4.1, §7.4.3–§7.4.5; provider-argon.md §6 п. 39 (а)–(к); ADR-0098):
// AI Studio empty-answer recovery (ask in same chat -> new chat on same account
// and lease with accumulated context), limits, recovery timeout, resume preservation
// including legacy budgets without emptyAsks/emptyRestarts, and empty-answer evidence.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import * as journal from "../src/turn-journal.mjs";
import { BUDGET_FINAL_MESSAGE, forceFinalMessage } from "../src/web-tools.mjs";
import { findStudioTab, makeStudioPage } from "./fixtures/studio-page.mjs";

const isolatedServerHref = new URL("./fixtures/isolated-server.mjs", import.meta.url).href;
const aistudioDriverPath = fileURLToPath(new URL("../src/aistudio-driver.js", import.meta.url));
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";

const T0 = Date.parse("2026-12-26T10:00:00.000Z");
const THR_ID = "t" + "hr_plug598test";
const PROJ_ID = "p" + "roj_plug598test";
const VERDICT_TASK =
  "# P598-1 · Review spec\n\n## Description\n\nInspect sample.txt and review.\n\n" +
  'End with {"verdict":"OK"|"CHANGES","blockers":N}';
const OK_ANSWER = 'Review complete.\n{"verdict":"OK","blockers":0}';

function makeWorkspace(t, { accounts = ["a"], settings = null, sampleBody = "sample line 1\nsample line 2\n" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plug598-empty-"));
  const root = join(dir, "repo");
  const cwd = join(dir, "worktree");
  const state = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const git = (loc, ...args) => execFileSync("git", args, { cwd: loc }).toString("utf8").trim();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Plug598");
  git(root, "config", "user.email", "plug598@example.com");
  writeFileSync(join(root, "sample.txt"), sampleBody);
  git(root, "add", "--all");
  git(root, "commit", "-qm", "Base");
  git(root, "worktree", "add", "-qb", "plug598-wt", cwd);

  const pool = join(state, "pool.json");
  writeFileSync(pool, JSON.stringify({
    accounts: accounts.map((id, i) => ({ id, cdpPort: 34100 + i, priority: 10, profileDir: cwd })),
  }, null, 2));
  if (settings) writeFileSync(join(state, "inner-agent.json"), JSON.stringify(settings));

  const bb = join(dir, "fixture-bb");
  const dto = {
    thread: { id: THR_ID, projectId: PROJ_ID, originPluginId: "orchestrator" },
    environment: { path: cwd, managed: true, isWorktree: true, isGitRepo: true, branchName: "plug598-wt" },
  };
  writeFileSync(bb, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(dto))});\n`, { mode: 0o700 });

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

  const readLog = (stage = null) => {
    const p = join(state, "acp-server.log");
    if (!existsSync(p)) return [];
    const out = [];
    for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) {
      const m = line.match(/pid=\d+ (\S+)(?: (\{.*\}))?$/);
      if (!m) continue;
      if (stage && m[1] !== stage) continue;
      out.push({ stage: m[1], data: m[2] ? JSON.parse(m[2]) : null });
    }
    return out;
  };
  const lastTurn = () => {
    const sessions = journal.listSessionRecords(state);
    if (!sessions.length) return null;
    const s = sessions.at(-1);
    const tRec = journal.listTurns(state, s.key).at(-1);
    if (!tRec) return null;
    return { sessKey: s.key, turn: tRec.record, dir: tRec.dir };
  };
  const readExchanges = (dirPath) => {
    const p = join(dirPath, "exchanges.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  };
  const readState = () => {
    const p = join(state, "accounts-state.json");
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { accounts: {}, leases: {} };
  };

  return { dir, root, cwd, state, pool, bb, processes, readLog, lastTurn, readExchanges, readState };
}

function launchStudio(ws, {
  task = true,
  modelFn,
  env = {},
  initialNow = null,
  leaseRenewMs = null,
} = {}) {
  const idx = ws.processes.length;
  const entry = join(ws.dir, `entry-${idx}.mjs`);
  const reqLog = join(ws.dir, `requests-${idx}.jsonl`);
  const stateFile = join(ws.state, "accounts-state.json");

  writeFileSync(entry, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createRequire } from "node:module";
import { server } from ${JSON.stringify(isolatedServerHref)};
const { AiStudioError } = createRequire(import.meta.url)(${JSON.stringify(aistudioDriverPath)});

let fakeNow = ${JSON.stringify(initialNow)};
if (fakeNow !== null) {
  server._setClockHooks({
    now: () => fakeNow,
    ${leaseRenewMs ? `leaseRenewMs: ${JSON.stringify(leaseRenewMs)},` : ""}
  });
}

function writeEmptyEvidence(options, emptyIndex, { code = "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER" } = {}) {
  const dir = join(options.screenshotDir, "evidence");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const isTurn = options.screenshotDir && options.screenshotDir.includes("turn-");
  const stem = isTurn
    ? \`a\${options.attempt ?? 1}-s\${options.sendNo ?? 1}-empty-\${emptyIndex}\`
    : \`chat-empty-\${emptyIndex}\`;
  const file = join(dir, stem + ".json");
  const record = {
    schema: "web-gemini-stall-evidence/1",
    site: "aistudio",
    code,
    branch: "empty-answer",
    at: new Date(fakeNow ?? Date.now()).toISOString(),
    attempt: options.attempt ?? 1,
    account: options.accountId,
    page: {
      visibleTextTail: "thinking only",
      turnChars: { total: 13, answer: 0, thought: 13 },
      targetOutline: "0:ms-chat-turn",
      copyChars: null,
    },
    snapshot: null,
    errors: [],
  };
  writeFileSync(file, JSON.stringify(record));
  return { path: relative(process.env.WEB_GEMINI_STATE_DIR, file), record };
}

let count = 0;
const handler = ${modelFn};
server.startServer({
  webDriver: {
    async sendPrompt(options) {
      const call = {
        count: ++count,
        accountId: options.accountId,
        convId: options.convId ?? null,
        isNewChat: options.isNewChat,
        askForText: options.askForText,
        closeOldConvId: options.closeOldConvId ?? null,
        emptyIndexBase: options.emptyIndexBase ?? 0,
        emptyRecoveryMs: options.emptyRecoveryMs ?? null,
        emptyRecoveryDeadline: options.emptyRecoveryDeadline ?? null,
        sendNo: options.sendNo ?? null,
        prompt: options.prompt,
        files: (options.files ?? []).map((f) => readFileSync(f, "utf8")),
      };
      appendFileSync(${JSON.stringify(reqLog)}, JSON.stringify(call) + "\\n");
      const helpers = {
        AiStudioError,
        writeEmptyEvidence: (n, opts) => writeEmptyEvidence(options, n, opts),
        now: () => (fakeNow ?? Date.now()),
        advance: (ms) => { if (fakeNow !== null) fakeNow += ms; },
        readState: () => (existsSync(${JSON.stringify(stateFile)}) ? JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8")) : { accounts: {}, leases: {} }),
        stateDir: process.env.WEB_GEMINI_STATE_DIR,
      };
      return await handler(options, count, helpers);
    },
  },
});
`);

  const { BB_THREAD_ID: _ignored, ...inherited } = process.env;
  const child = spawn(process.execPath, [entry, ...(task ? [`--bb-thread-id=${THR_ID}`, "--session-access=read-only"] : [])], {
    env: {
      ...inherited,
      BB_CLI: ws.bb,
      WEB_GEMINI_STATE_DIR: ws.state,
      WEB_GEMINI_POOL_FILE: ws.pool,
      WEB_GEMINI_SITE: "aistudio",
      WEB_GEMINI_FAKE: "0",
      ARGON_FAKE: "0",
      WEB_GEMINI_BACKENDS: "[]",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  ws.processes.push(child);

  const updates = [];
  const pending = new Map();
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    } else if (msg.method === "session/update") {
      updates.push(msg.params.update);
    }
  });

  let nextId = 0;
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC ${method} timed out\n${stderr}`));
    }, 30_000);
    timer.unref();
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  return {
    child,
    updates,
    send,
    requests: () => existsSync(reqLog) ? readFileSync(reqLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
    newSession: async () => {
      const r = await send("session/new", { cwd: ws.cwd });
      assert.ok(r.result?.sessionId, JSON.stringify(r));
      return r.result.sessionId;
    },
    loadSession: (sessionId) => send("session/load", { sessionId, cwd: ws.cwd }),
    prompt: (sessionId, text = VERDICT_TASK) =>
      send("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
  };
}

// ---------------------------------------------------------------------------
// 39(a): empty answer, then text on ask -> 1 ask, no new chat, emptyAnswers
// has generationMs of empty answer (not ask), both events, no stallEvidence/driver:stall
// ---------------------------------------------------------------------------
test("39(a): empty answer saved by ask in same chat logs both events, keeps empty generationMs, no stallEvidence", async (t) => {
  const ws = makeWorkspace(t);
  const p = launchStudio(ws, {
    modelFn: `async (options, count, { writeEmptyEvidence }) => {
      options.onSubmitted?.();
      const n = (options.emptyIndexBase ?? 0) + 1;
      const ev = writeEmptyEvidence(n);
      options.onEmptyAnswer?.({ phase: "detected", n, action: "ask", generationMs: 42_000, evidence: ev });
      options.onEmptyAnswer?.({ phase: "resolved", n, action: "ask", result: "answered", generationMs: 7_500 });
      return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-1", generationMs: 7_500, meta: { askedForText: true } };
    }`,
  });
  const sid = await p.newSession();
  const res = await p.prompt(sid);
  assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
  assert.equal(p.requests().length, 1, "no new chat opened");
  assert.equal(p.requests()[0].askForText, true);

  const { turn } = ws.lastTurn();
  assert.equal(turn.outcome, "passed");
  assert.equal(turn.budgets.emptyAsks, 1);
  assert.equal(turn.budgets.emptyRestarts, 0);
  assert.equal(turn.stallEvidence, undefined);
  assert.equal(ws.readLog("driver:stall").length, 0);

  assert.equal(turn.emptyAnswers.length, 1);
  assert.equal(turn.emptyAnswers[0].n, 1);
  assert.equal(turn.emptyAnswers[0].sendNo, 1);
  assert.equal(turn.emptyAnswers[0].action, "ask");
  assert.equal(turn.emptyAnswers[0].result, "answered");
  assert.equal(turn.emptyAnswers[0].generationMs, 42_000, "record generationMs must be from empty answer, not ask");
  assert.match(turn.emptyAnswers[0].evidence, /a1-s1-empty-1\.json$/);

  const emptyEvs = ws.readLog("aistudio:empty-answer");
  const recovEvs = ws.readLog("aistudio:empty-recovery");
  assert.equal(emptyEvs.length, 1);
  assert.equal(emptyEvs[0].data.generationMs, 42_000);
  assert.equal(emptyEvs[0].data.action, "ask");
  assert.equal(emptyEvs[0].data.n, 1);
  assert.equal(recovEvs.length, 1);
  assert.equal(recovEvs[0].data.action, "ask");
  assert.equal(recovEvs[0].data.result, "answered");
  assert.equal(recovEvs[0].data.generationMs, 7_500);

  assert.ok(
    p.updates.some((u) => u.sessionUpdate === "tool_call" && u.title === "AI Studio: пришёл пустой ответ, прошу прислать текст"),
    "visible thread notice for ask"
  );
});

// ---------------------------------------------------------------------------
// 39(b): two empty answers after tool round, then text in new chat -> passed;
// package + tool results + instruction + contract; same account, same lease
// renewed across >10 min shift; toolRounds preserved, contextBytes = new delivery,
// no restart in exchanges.jsonl
// ---------------------------------------------------------------------------
test("39(b): two empty answers after tool round recover in new chat with same account/lease (>10m renewal), preserved rounds, no restart record", async (t) => {
  const ws = makeWorkspace(t, { accounts: ["a", "b"] });
  let leaseSnapBefore = null;
  let leaseSnapNewChat = null;
  const snapFile = join(ws.dir, "lease-snaps.json");
  const p = launchStudio(ws, {
    initialNow: T0,
    leaseRenewMs: 15,
    modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence, now, advance, readState }) => {
      const fs = (await import("node:fs"));
      options.onSubmitted?.();
      if (count === 1) {
        const s = readState().leases[options.accountId];
        fs.writeFileSync(${JSON.stringify(snapFile)}, JSON.stringify({ before: s }));
        return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-old", generationMs: 3_000 };
      }
      if (count === 2) {
        // Empty #1 -> ask -> Empty #2; advance fake clock >10 min (11m in 1m steps)
        // so the real renew timer keeps the lease alive across >10m TTL without expiry!
        const ev1 = writeEmptyEvidence(1);
        options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 5_000, evidence: ev1 });
        for (let m = 0; m < 11; m++) {
          advance(60_000);
          await new Promise((r) => setTimeout(r, 30));
        }
        const ev2 = writeEmptyEvidence(2);
        options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 6_000 });
        throw new AiStudioError("empty", "model turn finished with an empty answer", {
          emptyAnswerConvId: "tab-old",
          emptyIndex: 2,
          generationMs: 6_000,
          emptyRecoveryDeadline: now() + 600_000,
          stallEvidence: ev2,
        });
      }
      // Step 2: new chat
      const prev = JSON.parse(fs.readFileSync(${JSON.stringify(snapFile)}, "utf8"));
      prev.newChat = readState().leases[options.accountId];
      prev.newChatNow = now();
      fs.writeFileSync(${JSON.stringify(snapFile)}, JSON.stringify(prev));
      return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-new", generationMs: 4_000 };
    }`,
  });

  const sid = await p.newSession();
  const res = await p.prompt(sid);
  assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));

  const reqs = p.requests();
  assert.equal(reqs.length, 3);
  assert.equal(reqs[2].accountId, reqs[0].accountId, "same account");
  assert.equal(reqs[2].convId, null);
  assert.equal(reqs[2].isNewChat, true);
  assert.equal(reqs[2].askForText, false, "no ask in new chat");
  assert.equal(reqs[2].closeOldConvId, "tab-old", "old tab closed after sending to new");
  assert.match(reqs[2].prompt, /Inspect sample\.txt and review\./, "contains saved package");
  assert.match(reqs[2].prompt, /sample line 1/, "contains tool round result");
  assert.match(reqs[2].prompt, /Прежний разговор прервался: на последнее сообщение пришёл пустой ответ\./);
  assert.match(reqs[2].prompt, /Осталось раундов инструментов: 7\./);
  assert.match(reqs[2].prompt, /verdict/i, "contains verdict contract");

  // Verify lease was NEVER released and WAS renewed across >10 min shift
  const snaps = JSON.parse(readFileSync(snapFile, "utf8"));
  leaseSnapBefore = snaps.before;
  leaseSnapNewChat = snaps.newChat;
  assert.ok(leaseSnapBefore && leaseSnapNewChat);
  assert.equal(leaseSnapNewChat.startedMs, leaseSnapBefore.startedMs, "same lease (startedMs unchanged, never released)");
  assert.ok(leaseSnapNewChat.acquiredMs >= T0 + 11 * 60_000, `lease acquiredMs must be renewed past +11m: ${JSON.stringify(leaseSnapNewChat)}`);
  assert.ok(leaseSnapNewChat.acquiredMs + 10 * 60_000 > snaps.newChatNow, "lease stays valid for other processes past 10m TTL");

  const { turn, dir } = ws.lastTurn();
  assert.equal(turn.outcome, "passed");
  assert.equal(turn.budgets.toolRounds, 1, "toolRounds preserved");
  assert.equal(turn.budgets.emptyAsks, 1);
  assert.equal(turn.budgets.emptyRestarts, 1);
  assert.equal(turn.budgets.contextBytes, Buffer.byteLength(reqs[2].prompt, "utf8"), "contextBytes equals new delivery size");
  assert.equal(turn.convId, "tab-new");
  assert.equal(turn.stallEvidence, undefined);
  assert.equal(ws.readLog("driver:stall").length, 0);

  const ex = ws.readExchanges(dir);
  assert.equal(ex.some((e) => e.kind === "restart"), false, "no restart entry in exchanges.jsonl");

  assert.equal(turn.emptyAnswers.length, 2);
  assert.deepEqual(turn.emptyAnswers.map((e) => [e.n, e.action, e.result]), [
    [1, "ask", "empty"],
    [2, "new-chat", "answered"],
  ]);
  assert.ok(
    p.updates.some((u) => u.sessionUpdate === "tool_call" && u.title === "AI Studio: снова пустой ответ, продолжаю в новом чате"),
    "visible thread notice for new-chat"
  );
});

// ---------------------------------------------------------------------------
// 39(c): exhausted tool rounds -> forceFinalMessage; remaining rounds -> count;
// exhausted material budget -> BUDGET_FINAL_MESSAGE
// ---------------------------------------------------------------------------
test("39(c): new-chat instruction uses forceFinalMessage when rounds exhausted, remaining count otherwise, and BUDGET_FINAL_MESSAGE when budget spent", async (t) => {
  // 1. Exhausted tool rounds (maxToolRounds = 1)
  {
    const ws = makeWorkspace(t);
    const p = launchStudio(ws, {
      env: { WEB_GEMINI_MAX_TOOL_ROUNDS: "1" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-1" };
        if (count === 2) {
          const ev = writeEmptyEvidence(1);
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 1000, stallEvidence: ev });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-2" };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.ok(p.requests()[2].prompt.includes(forceFinalMessage(1)), "must include forceFinalMessage(1)");
    assert.doesNotMatch(p.requests()[2].prompt, /Осталось раундов инструментов:/);
  }

  // 2. Remaining rounds (maxToolRounds = 5, 1 used -> 4 left)
  {
    const ws = makeWorkspace(t);
    const p = launchStudio(ws, {
      env: { WEB_GEMINI_MAX_TOOL_ROUNDS: "5" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-1" };
        if (count === 2) {
          const ev = writeEmptyEvidence(1);
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 1000, stallEvidence: ev });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-2" };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    assert.match(p.requests()[2].prompt, /Осталось раундов инструментов: 4\./);
  }

  // 3. Budget exhausted (BUDGET_FINAL_MESSAGE in tool-loop message)
  {
    const ws = makeWorkspace(t, {
      settings: { context: { maxTotalBytes: 60_000 } },
    });
    for (const f of ["f1.txt", "f2.txt", "f3.txt"]) {
      writeFileSync(join(ws.cwd, f), "x".repeat(37_000) + "\n");
    }
    const p = launchStudio(ws, {
      env: { WEB_GEMINI_MAX_TOOL_ROUNDS: "5" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) {
          return {
            text: '<tool name="read_file" path="f1.txt"/>\\n<tool name="read_file" path="f2.txt"/>\\n<tool name="read_file" path="f3.txt"/>',
            convId: "tab-1",
          };
        }
        if (count === 2) {
          const ev = writeEmptyEvidence(1);
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 1000, stallEvidence: ev });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-2" };
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.equal(res.result?.stopReason, "end_turn", JSON.stringify(res));
    // Verify BUDGET_FINAL_MESSAGE triggered on round 1 (in prompt or spill file) -> propagated to new chat
    assert.ok((p.requests()[1].prompt + p.requests()[1].files.join("\n")).includes(BUDGET_FINAL_MESSAGE));
    assert.ok(p.requests()[2].prompt.includes(BUDGET_FINAL_MESSAGE));
  }
});

// ---------------------------------------------------------------------------
// 39(d): three empty answers -> WEB_GEMINI_AISTUDIO_EMPTY_ANSWER,
// asked=yes newChat=yes last=empty, no ask in new chat, 3 distinct evidence files,
// last item action=fail result=null, no recovery event for n=3
// ---------------------------------------------------------------------------
test("39(d): three empty answers fail with WEB_GEMINI_AISTUDIO_EMPTY_ANSWER, 3 distinct evidence files, last fail/null", async (t) => {
  const ws = makeWorkspace(t);
  const p = launchStudio(ws, {
    modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence, now }) => {
      options.onSubmitted?.();
      if (count === 1) {
        const ev1 = writeEmptyEvidence(1);
        options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 4_000, evidence: ev1 });
        const ev2 = writeEmptyEvidence(2);
        options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 5_000 });
        throw new AiStudioError("empty", "empty 2", {
          emptyAnswerConvId: "tab-1",
          emptyIndex: 2,
          generationMs: 5_000,
          emptyRecoveryDeadline: now() + 600_000,
          stallEvidence: ev2,
        });
      }
      assert.equal(options.askForText, false);
      const ev3 = writeEmptyEvidence((options.emptyIndexBase ?? 0) + 1);
      throw new AiStudioError("empty", "empty 3", {
        emptyAnswerConvId: "tab-2",
        emptyIndex: 3,
        generationMs: 12_000,
        stallEvidence: ev3,
      });
    }`.replace("assert.equal(options.askForText, false);", "if (options.askForText !== false) throw new Error('expected askForText=false');"),
  });

  const res = await p.prompt(await p.newSession());
  assert.ok(res.error, JSON.stringify(res));
  assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
  assert.equal(
    res.error.data.reason,
    "empty answer: asked=yes newChat=yes last=empty generation=0m12s rounds=0 evidence=turn-0001/evidence/a1-s1-empty-3.json"
  );
  assert.equal(res.error.message, "[web-gemini:failed] " + res.error.data.reason);

  const { turn } = ws.lastTurn();
  assert.equal(turn.stallEvidence, undefined);
  assert.equal(ws.readLog("driver:stall").length, 0);
  assert.equal(turn.emptyAnswers.length, 3);
  assert.deepEqual(turn.emptyAnswers.map((e) => [e.n, e.action, e.result]), [
    [1, "ask", "empty"],
    [2, "new-chat", "empty"],
    [3, "fail", null],
  ]);
  const evPaths = turn.emptyAnswers.map((e) => e.evidence);
  assert.equal(new Set(evPaths).size, 3, "three distinct evidence filenames");
  assert.match(evPaths[0], /a1-s1-empty-1\.json$/);
  assert.match(evPaths[1], /a1-s1-empty-2\.json$/);
  assert.match(evPaths[2], /a1-s1-empty-3\.json$/);

  const emptyEvs = ws.readLog("aistudio:empty-answer");
  const recovEvs = ws.readLog("aistudio:empty-recovery");
  assert.equal(emptyEvs.length, 3);
  assert.equal(recovEvs.length, 2, "no recovery event for action=fail");
});

// ---------------------------------------------------------------------------
// 39(e): two newChat=too-large cases (exceeds MAX_INLINE_CHARS; below it but
// exceeds 2*maxTotalBytes) + corrupt package -> newChat=no, all without new tab
// ---------------------------------------------------------------------------
test("39(e): newChat=too-large for both limits and newChat=no for corrupt package, without opening a new tab", async (t) => {
  // Case 1: delivery exceeds WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS (220_000) while <= 2*maxTotalBytes (240_000)
  {
    const ws = makeWorkspace(t);
    const p = launchStudio(ws, {
      env: { WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS: "220000" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        const fs = (await import("node:fs"));
        const path = (await import("node:path"));
        options.onSubmitted?.();
        if (count === 1) return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-1" };
        // Add an accumulated exchange of 222_000 ASCII chars (> 220_000 inline limit, <= 240_000 2*maxTotalBytes)
        fs.appendFileSync(
          path.join(options.screenshotDir, "exchanges.jsonl"),
          JSON.stringify({ at: Date.now(), kind: "tool-result", name: "read_file", ok: true, text: "A".repeat(222_000) }) + "\\n"
        );
        const ev1 = writeEmptyEvidence(1);
        options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 1000, evidence: ev1 });
        const ev2 = writeEmptyEvidence(2);
        options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 2000 });
        throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 2000, stallEvidence: ev2 });
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
    assert.match(res.error.data.reason, /^empty answer: asked=yes newChat=too-large last=empty generation=0m2s rounds=1 evidence=turn-0001\/evidence\/a1-s2-empty-2\.json$/);
    assert.equal(p.requests().length, 2, "no new tab opened");
    assert.equal(ws.lastTurn().turn.budgets.emptyRestarts, 0);
  }

  // Case 2: delivery below MAX_INLINE_CHARS (1_200_000) but exceeds 2 * maxTotalBytes (2 * 6000 = 12_000)
  {
    const ws = makeWorkspace(t, {
      settings: { context: { maxTotalBytes: 6_000 } },
      sampleBody: "Б".repeat(3_500) + "\n", // ~7KB UTF-8, fits 2*6000 in 1 round, 2 rounds -> >12KB UTF-8 while <<1.2M UTF-16
    });
    const p = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-1" };
        if (count === 2) {
          // Append a large exchange to exceed 2*maxTotalBytes while staying <1.2M chars
          const ev1 = writeEmptyEvidence(1);
          options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 1000, evidence: ev1 });
          const ev2 = writeEmptyEvidence(2);
          options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 2000 });
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 2000, stallEvidence: ev2 });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-2" };
      }`,
    });
    // Ensure round 1 result + package > 12_000 UTF-8 bytes
    const res = await p.prompt(await p.newSession());
    //Wait: if round 1 was ~7KB + package ~3KB = 10KB <= 12KB, let's check; if it passed, make sampleBody bigger!
    // Actually package is ~3.5KB, plus reply + 7KB tool result + instruction ~ 12KB+ — let's assert!
    if (!res.error) {
      assert.fail("expected too-large error when exceeding 2*maxTotalBytes");
    }
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
    assert.match(res.error.data.reason, /^empty answer: asked=yes newChat=too-large last=empty/);
    assert.equal(p.requests().length, 2, "no new tab opened");
  }

  // Case 3: corrupt package -> newChat=no, without new tab
  {
    const ws = makeWorkspace(t);
    const p = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        const fs = (await import("node:fs"));
        const path = (await import("node:path"));
        options.onSubmitted?.();
        // Corrupt package.md before failing with empty answer
        fs.writeFileSync(path.join(options.screenshotDir, "package.md"), "CORRUPTED");
        const ev = writeEmptyEvidence(1);
        throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 3000, stallEvidence: ev });
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
    assert.match(res.error.data.reason, /^empty answer: asked=no newChat=no last=empty generation=0m3s rounds=0 evidence=turn-0001\/evidence\/a1-s1-empty-1\.json$/);
    assert.equal(p.requests().length, 1, "no new tab opened");
  }
});

// ---------------------------------------------------------------------------
// 39(f): WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS expires during generation ->
// Stop clicked (verified on real mock page too!), last=timeout, evidence= last empty
// ---------------------------------------------------------------------------
test("39(f): empty recovery timeout fails with last=timeout and last empty evidence without creating a new evidence file", async (t) => {
  const ws = makeWorkspace(t);
  const p = launchStudio(ws, {
    env: { WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS: "5000" },
    modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
      options.onSubmitted?.();
      if (count === 1) {
        const ev1 = writeEmptyEvidence(1);
        options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 2_000, evidence: ev1 });
        const ev2 = writeEmptyEvidence(2);
        options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 3_000 });
        throw new AiStudioError("empty", "empty 2", {
          emptyAnswerConvId: "tab-1",
          generationMs: 3_000,
          stallEvidence: ev2,
        });
      }
      // Step 2 times out under WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS (no new evidence file!)
      throw new AiStudioError("empty", "empty answer recovery timed out", {
        emptyRecoveryTimeout: true,
        generationMs: 5_000,
      });
    }`,
  });
  const res = await p.prompt(await p.newSession());
  assert.ok(res.error);
  assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
  assert.equal(
    res.error.data.reason,
    "empty answer: asked=yes newChat=yes last=timeout generation=0m5s rounds=0 evidence=turn-0001/evidence/a1-s1-empty-2.json"
  );
  const { turn } = ws.lastTurn();
  assert.equal(turn.emptyAnswers.length, 2, "timeout does not create a third emptyAnswers item");
  assert.equal(turn.emptyAnswers[1].result, "timeout");
  const recovEvs = ws.readLog("aistudio:empty-recovery");
  assert.equal(recovEvs.at(-1).data.action, "new-chat");
  assert.equal(recovEvs.at(-1).data.result, "timeout");
  assert.equal(recovEvs.at(-1).data.generationMs, 5_000);
});

// ---------------------------------------------------------------------------
// 39(g): page error after tool round -> site error without ask/new-chat;
// site-unavailable or stalled in new chat -> own line, no second account
// ---------------------------------------------------------------------------
test("39(g): page error skips empty recovery; site-unavailable or stalled in new chat uses own line with no account rotation", async (t) => {
  // 1. PAGE_ERROR after tool round -> site error, no ask/new-chat
  {
    const ws = makeWorkspace(t, { accounts: ["a", "b"] });
    const p = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError }) => {
        options.onSubmitted?.();
        if (count === 1) return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-1" };
        throw new AiStudioError("failed", "AI Studio page error: something broke");
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_PAGE_ERROR");
    assert.equal(res.error.data.reason, "site error: evidence=none");
    assert.equal(p.requests().length, 2);
    assert.equal(ws.readLog("aistudio:empty-answer").length, 0);
  }

  // 2. site-unavailable in Step 2 (new chat) -> site unavailable line, NO rotation to account "b"
  {
    const ws = makeWorkspace(t, { accounts: ["a", "b"] });
    const p = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) {
          const ev = writeEmptyEvidence(1);
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 1_000, stallEvidence: ev });
        }
        throw new AiStudioError("unavailable", "overloaded", { kind: "capacity", generationMs: 2_000 });
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_UNAVAILABLE");
    assert.match(res.error.data.reason, /^site unavailable \(capacity\): accounts=1/);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["a", "a"], "must not rotate to second account");
    const recov = ws.readLog("aistudio:empty-recovery");
    assert.equal(recov.length, 1);
    assert.equal(recov[0].data.result, "error");
    assert.equal(recov[0].data.generationMs, 2_000);
  }

  // 3. WEB_GEMINI_STALLED in Step 2 (new chat) -> stalled line, NO rotation to account "b"
  {
    const ws = makeWorkspace(t, { accounts: ["a", "b"] });
    const p = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) {
          const ev = writeEmptyEvidence(1);
          throw new AiStudioError("empty", "empty", { emptyAnswerConvId: "tab-1", generationMs: 1_000, stallEvidence: ev });
        }
        throw new AiStudioError("stalled", "generation stalled", { generationMs: 0 });
      }`,
    });
    const res = await p.prompt(await p.newSession());
    assert.ok(res.error);
    assert.equal(res.error.data.driverCode, "WEB_GEMINI_STALLED");
    assert.match(res.error.data.reason, /^stalled \(stalled\):/);
    assert.deepEqual(p.requests().map((r) => r.accountId), ["a", "a"], "must not rotate to second account");
  }
});

// ---------------------------------------------------------------------------
// 39(h): ordinary chat -> one ask, then fail with WEB_GEMINI_AISTUDIO_EMPTY_ANSWER,
// no new chat
// ---------------------------------------------------------------------------
test("39(h): ordinary chat asks once and fails with WEB_GEMINI_AISTUDIO_EMPTY_ANSWER without new chat", async (t) => {
  const ws = makeWorkspace(t);
  const p = launchStudio(ws, {
    task: false,
    modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
      options.onSubmitted?.();
      if (options.askForText !== true) throw new Error("expected askForText=true in chat");
      const ev1 = writeEmptyEvidence(1);
      options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 1_500, evidence: ev1 });
      const ev2 = writeEmptyEvidence(2);
      options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 2_500 });
      throw new AiStudioError("empty", "model turn finished with an empty answer", {
        emptyAnswerConvId: "tab-chat",
        generationMs: 2_500,
        stallEvidence: ev2,
        emptyAnswer: { asked: true, newChat: "no", last: "empty", generationMs: 2_500, rounds: 0 },
      });
    }`,
  });
  const res = await p.prompt(await p.newSession(), "hello ordinary chat");
  assert.ok(res.error);
  assert.equal(res.error.data.driverCode, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
  assert.match(res.error.data.reason, /^empty answer: asked=yes newChat=no last=empty generation=0m2s rounds=0 evidence=/);
  assert.equal(p.requests().length, 1, "ordinary chat never opens a new chat for empty answer");
});

// ---------------------------------------------------------------------------
// 39(i): resume («продолжай») preserves emptyAsks and emptyRestarts;
// after ask saved earlier, later empty goes straight to new chat with fresh
// recovery deadline; legacy record without emptyAsks/emptyRestarts reads as 0
// ---------------------------------------------------------------------------
test("39(i): resume preserves emptyAsks/emptyRestarts, later empty goes straight to new chat with fresh budget, legacy record reads missing counters as 0", async (t) => {
  // Part 1: ask saves round 1, then process crashes/fails on round 2 -> resume («продолжай») ->
  // empty answer arrives -> askForText is false, goes straight to new-chat with fresh deadline!
  {
    const ws = makeWorkspace(t);
    const p1 = launchStudio(ws, {
      env: { WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS: "45000" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) {
          const ev1 = writeEmptyEvidence(1);
          options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 3_000, evidence: ev1 });
          options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "answered", generationMs: 4_000 });
          return { text: '<tool name="read_file" path="sample.txt"/>', convId: "tab-r1", generationMs: 4_000 };
        }
        throw new AiStudioError("layout", "simulated interruption after tool round");
      }`,
    });
    const sid = await p1.newSession();
    const r1 = await p1.prompt(sid);
    assert.ok(r1.error);
    assert.equal(ws.lastTurn().turn.budgets.emptyAsks, 1);
    assert.equal(ws.lastTurn().turn.budgets.emptyRestarts, 0);

    // Resume in a new server process with «продолжай»
    const p2 = launchStudio(ws, {
      env: { WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS: "45000" },
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence, now }) => {
        options.onSubmitted?.();
        if (count === 1) {
          if (options.askForText !== false) throw new Error("askForText must stay false after resume");
          const ev2 = writeEmptyEvidence((options.emptyIndexBase ?? 0) + 1);
          throw new AiStudioError("empty", "empty after resume", {
            emptyAnswerConvId: "tab-r1",
            generationMs: 2_000,
            emptyRecoveryDeadline: now() + (options.emptyRecoveryMs ?? 45_000),
            stallEvidence: ev2,
          });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-r2", generationMs: 2_500 };
      }`,
    });
    const load = await p2.loadSession(sid);
    assert.ok(load.result, JSON.stringify(load));
    const beforeResume = Date.now();
    const r2 = await p2.prompt(sid, "продолжай");
    assert.equal(r2.result?.stopReason, "end_turn", JSON.stringify(r2));
    const reqs2 = p2.requests();
    assert.equal(reqs2.length, 2);
    assert.equal(reqs2[0].askForText, false, "ask skipped because emptyAsks=1 survived resume");
    assert.equal(reqs2[1].isNewChat, true, "went straight to new chat");
    assert.ok(
      reqs2[1].emptyRecoveryDeadline >= beforeResume + 40_000,
      "recovery deadline counted freshly from the new empty answer"
    );
    const { turn } = ws.lastTurn();
    assert.equal(turn.budgets.emptyAsks, 1);
    assert.equal(turn.budgets.emptyRestarts, 1);
    assert.deepEqual(turn.emptyAnswers.map((e) => [e.n, e.action, e.result]), [
      [1, "ask", "answered"],
      [2, "new-chat", "answered"],
    ]);
  }

  // Part 2: legacy record without emptyAsks/emptyRestarts in budgets reads both as 0
  {
    const ws = makeWorkspace(t);
    const p1 = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError }) => {
        options.onSubmitted?.();
        throw new AiStudioError("layout", "interrupt turn 1");
      }`,
    });
    const sid = await p1.newSession();
    const r1 = await p1.prompt(sid);
    assert.ok(r1.error);

    // Strip emptyAsks and emptyRestarts from record.json to simulate a pre-PLUG-598 record
    const { dir, turn } = ws.lastTurn();
    delete turn.budgets.emptyAsks;
    delete turn.budgets.emptyRestarts;
    writeFileSync(join(dir, "record.json"), JSON.stringify(turn, null, 2) + "\n");

    const p2 = launchStudio(ws, {
      modelFn: `async (options, count, { AiStudioError, writeEmptyEvidence }) => {
        options.onSubmitted?.();
        if (count === 1) {
          if (options.askForText !== true) throw new Error("legacy record without emptyAsks must allow askForText=true");
          const ev1 = writeEmptyEvidence(1);
          options.onEmptyAnswer?.({ phase: "detected", n: 1, action: "ask", generationMs: 1_000, evidence: ev1 });
          const ev2 = writeEmptyEvidence(2);
          options.onEmptyAnswer?.({ phase: "resolved", n: 1, action: "ask", result: "empty", generationMs: 1_200 });
          throw new AiStudioError("empty", "empty 2", { emptyAnswerConvId: "tab-leg", generationMs: 1_200, stallEvidence: ev2 });
        }
        return { text: ${JSON.stringify(OK_ANSWER)}, convId: "tab-leg2" };
      }`,
    });
    await p2.loadSession(sid);
    const r2 = await p2.prompt(sid, "продолжай");
    assert.equal(r2.result?.stopReason, "end_turn", JSON.stringify(r2));
    assert.equal(ws.lastTurn().turn.budgets.emptyAsks, 1);
    assert.equal(ws.lastTurn().turn.budgets.emptyRestarts, 1);
  }
});

// ---------------------------------------------------------------------------
// 39(k) + real browser checks for 39(f) Stop click and 39(b) old tab close
// ---------------------------------------------------------------------------
test("39(k) & real driver: empty-answer evidence fields, unrecognized text, real snapshot error, recovery timeout Stop click, and old tab closing", { timeout: 240_000 }, async (t) => {
  const ctx = await makeStudioPage();
  t.after(() => ctx.close());
  const stateDir = mkdtempSync(join(tmpdir(), "plug598-driver-ev-"));
  const turnDir = join(stateDir, "inner-agent", "turns", "sess1", "turn-0001");
  mkdirSync(turnDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  // 1. Unrecognized text in model turn: visibleTextTail from model turn (not settings sidebar),
  //    turnChars has total > answer + thought, targetOutline & copyChars filled, NOT treated as answer!
  const caught = await ctx.runWithCookie("unrecognized", {
    prompt: "unrecognized probe",
    emptyAnswerMs: 250,
    askForText: false,
    stateDir,
    screenshotDir: turnDir,
    attempt: 1,
    sendNo: 3,
    emptyIndexBase: 0,
    accountId: "a",
    maskText: (s) => String(s),
  }).then(() => null, (e) => e);
  assert.ok(caught, "unrecognized text must NOT become the answer");
  assert.equal(caught.code, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
  assert.ok(caught.stallEvidence, "must collect empty-answer evidence");
  assert.match(caught.stallEvidence.path, /turn-0001\/evidence\/a1-s3-empty-1\.json$/);
  const rec = caught.stallEvidence.record;
  assert.equal(rec.branch, "empty-answer");
  assert.ok(rec.page.visibleTextTail.includes("UNRECOGNIZED_MODEL_PAYLOAD_TEXT"), "visibleTextTail comes from model turn");
  assert.ok(!rec.page.visibleTextTail.includes("SETTINGS_SIDEBAR_SHOULD_NOT_BE_IN_EMPTY_TAIL"), "visibleTextTail excludes page sidebar");
  assert.ok(rec.page.turnChars.total > rec.page.turnChars.answer + rec.page.turnChars.thought, `total > answer + thought: ${JSON.stringify(rec.page.turnChars)}`);
  assert.equal(rec.page.turnChars.answer, 0);
  assert.equal(rec.page.turnChars.thought, 0);
  assert.match(rec.page.targetOutline, /0:ms-chat-turn/);
  assert.match(rec.page.targetOutline, /unrecognized-body/);
  assert.ok(!rec.page.targetOutline.includes("UNRECOGNIZED_MODEL_PAYLOAD_TEXT"), "outline has no text");
  assert.equal(rec.page.copyChars, "COPIED_MARKDOWN_FROM_EMPTY_TURN_42".length);
  assert.ok(rec.snapshot && rec.snapshot.endsWith("a1-s3-empty-1.png"));

  // 2. Real snapshot error message recorded in errors (masked, <=120 chars), NOT generic "snapshot unavailable"
  const origConnect = ctx.driver.getPlaywright().chromium.connectOverCDP;
  const chromium = ctx.driver.getPlaywright().chromium;
  const orig = chromium.connectOverCDP;
  chromium.connectOverCDP = async (...args) => {
    const browser = await orig.apply(chromium, args);
    const ctx0 = browser.contexts()[0];
    const origNewPage = ctx0.newPage.bind(ctx0);
    ctx0.newPage = async (...pArgs) => {
      const page = await origNewPage(...pArgs);
      page.screenshot = async () => { throw new Error("CDP Page.captureScreenshot failed: Protocol error 999"); };
      return page;
    };
    return browser;
  };
  try {
    const snapErr = await ctx.runWithCookie("unrecognized", {
      prompt: "snapshot error check",
      emptyAnswerMs: 250,
      askForText: false,
      stateDir,
      screenshotDir: turnDir,
      attempt: 1,
      sendNo: 4,
      emptyIndexBase: 1,
      accountId: "a",
      maskText: (s) => String(s).replace("999", "[MASKED]"),
    }).then(() => null, (e) => e);
    assert.ok(snapErr?.stallEvidence?.record);
    const errors = snapErr.stallEvidence.record.errors;
    assert.ok(errors.length >= 1, JSON.stringify(errors));
    assert.ok(!errors.includes("snapshot unavailable"), `must record real error, not generic: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].includes("CDP Page.captureScreenshot failed"), errors[0]);
    assert.ok(errors[0].includes("[MASKED]"), "snapshot error must be masked");
    assert.ok(errors[0].length <= 120);
  } finally {
    chromium.connectOverCDP = origConnect;
  }

  // 3. Real recovery timeout during ask clicks Stop on page and creates NO second evidence file
  const studioTabConvIds = async (browser) => {
    const ids = [];
    for (const page of browser.contexts()[0].pages()) {
      const name = await page.evaluate(() => window.name).catch(() => "");
      if (name.startsWith("bb-aistudio:")) ids.push(name.slice("bb-aistudio:".length));
    }
    return ids;
  };
  const b = await ctx.connect();
  try {
    const seed = await ctx.run({ prompt: "follow up seed" });
    const seedTab = await findStudioTab(b, seed.convId);
    await seedTab.evaluate(() => localStorage.removeItem("emptied_once"));
    const turnDir2 = join(stateDir, "inner-agent", "turns", "sess2", "turn-0001");
    mkdirSync(turnDir2, { recursive: true, mode: 0o700 });
    const beforeConvIds = new Set(await studioTabConvIds(b));
    const events = [];
    const timeoutErr = await ctx.runWithCookie("thinkthenhang", {
      prompt: "trigger ask then hang",
      emptyAnswerMs: 250,
      emptyRecoveryMs: 30000,
      stateDir,
      screenshotDir: turnDir2,
      attempt: 1,
      sendNo: 1,
      accountId: "a",
      maskText: (s) => String(s),
      onEmptyAnswer: (ev) => events.push(ev),
    }).then(() => null, (e) => e);
    assert.ok(timeoutErr, "must reject on emptyRecoveryMs timeout");
    assert.equal(timeoutErr.code, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
    assert.equal(timeoutErr.emptyRecoveryTimeout, true);
    assert.equal(timeoutErr.emptyAnswer.last, "timeout");
    assert.equal(timeoutErr.stallEvidence, undefined, "timeout creates no new evidence file");
    assert.match(timeoutErr.emptyEvidence?.path ?? "", /a1-s1-empty-1\.json$/);
    assert.deepEqual(
      readdirSync(join(turnDir2, "evidence")).filter((f) => f.endsWith(".json")),
      ["a1-s1-empty-1.json"],
      "timeout creates no second evidence file on disk"
    );
    assert.equal(events.find((e) => e.phase === "resolved")?.result, "timeout");
    const afterConvIds = await studioTabConvIds(b);
    const newConvIds = afterConvIds.filter((id) => !beforeConvIds.has(id));
    assert.equal(
      newConvIds.length,
      1,
      `expected exactly one new chat tab for recovery timeout (before=${JSON.stringify([...beforeConvIds])}, after=${JSON.stringify(afterConvIds)})`
    );
    const hungTab = await findStudioTab(b, newConvIds[0]);
    const askState = await hungTab.evaluate(() => ({
      presses: Number(document.body?.dataset?.presses || 0),
      promptValue: document.getElementById("tb")?.value ?? "",
      stopped: document.body?.dataset?.stopped ?? "",
    }));
    assert.equal(
      askState.presses,
      2,
      `follow-up ask was not submitted before recovery timeout (expected 2 Run presses, got ${askState.presses})`
    );
    assert.equal(
      askState.promptValue,
      "",
      `follow-up ask prompt box must be empty after submit, got ${JSON.stringify(askState.promptValue)}`
    );
    assert.equal(askState.stopped, "yes", "Stop button was clicked on recovery timeout");

    // 4. closeOldConvId closes old tab after submitting in new tab
    const oldRes = await ctx.run({ prompt: "follow up old tab" });
    const oldTab = await findStudioTab(b, oldRes.convId);
    assert.equal(oldTab.isClosed(), false);
    const newRes = await ctx.run({ prompt: "follow up new tab", closeOldConvId: oldRes.convId });
    assert.notEqual(newRes.convId, oldRes.convId);
    assert.equal(oldTab.isClosed(), true, "old tab closed after sending to new tab");
  } finally {
    await b.close();
  }
});

test("39(f) real driver: recovery timeout before follow-up ask is sent (1ms window) leaves presses=1, no Stop click, no new evidence", { timeout: 120_000 }, async (t) => {
  const ctx = await makeStudioPage();
  t.after(() => ctx.close());
  const stateDir = mkdtempSync(join(tmpdir(), "plug598-driver-pre-submit-"));
  const turnDir = join(stateDir, "inner-agent", "turns", "sess1", "turn-0001");
  mkdirSync(turnDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const events = [];
  const timeoutErr = await ctx.runWithCookie("thinkthenhang", {
    prompt: "trigger ask timeout before submit",
    emptyAnswerMs: 250,
    emptyRecoveryMs: 1,
    stateDir,
    screenshotDir: turnDir,
    attempt: 1,
    sendNo: 1,
    accountId: "a",
    maskText: (s) => String(s),
    onEmptyAnswer: (ev) => events.push(ev),
  }).then(() => null, (e) => e);

  assert.ok(timeoutErr, "must reject when emptyRecoveryMs expires before ask submit");
  assert.equal(timeoutErr.code, "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER");
  assert.equal(timeoutErr.emptyRecoveryTimeout, true);
  assert.equal(timeoutErr.emptyAnswer.last, "timeout");
  assert.equal(timeoutErr.stallEvidence, undefined, "timeout creates no new evidence file");
  assert.match(timeoutErr.emptyEvidence?.path ?? "", /a1-s1-empty-1\.json$/);
  assert.deepEqual(
    readdirSync(join(turnDir, "evidence")).filter((f) => f.endsWith(".json")),
    ["a1-s1-empty-1.json"],
    "timeout before submit creates no second evidence file on disk"
  );
  assert.equal(events.find((e) => e.phase === "resolved")?.result, "timeout");

  const b = await ctx.connect();
  try {
    const convIds = [];
    for (const page of b.contexts()[0].pages()) {
      const name = await page.evaluate(() => window.name).catch(() => "");
      if (name.startsWith("bb-aistudio:")) convIds.push(name.slice("bb-aistudio:".length));
    }
    assert.equal(
      convIds.length,
      1,
      `expected exactly one chat tab for pre-submit recovery timeout, got ${JSON.stringify(convIds)}`
    );
    const chatTab = await findStudioTab(b, convIds[0]);
    const tabState = await chatTab.evaluate(() => ({
      presses: Number(document.body?.dataset?.presses || 0),
      stopped: document.body?.dataset?.stopped ?? "",
    }));
    assert.equal(tabState.presses, 1, `expected no second Run press before timeout, got ${tabState.presses}`);
    assert.notEqual(tabState.stopped, "yes", "Stop must not be clicked when follow-up ask was not submitted");
  } finally {
    await b.close();
  }
});

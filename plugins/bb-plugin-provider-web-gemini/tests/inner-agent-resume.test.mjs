import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import * as journal from "../src/turn-journal.mjs";
import { STUDIO_TOOLS_LINE } from "../src/web-tools.mjs";

const server = new URL("../acp-server.mjs", import.meta.url).href;
const threadId = "t" + "hr_" + "fixture456";
const projectId = "p" + "roj_" + "fixture456";
const key = "EX" + "AMPLE-" + "77";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const blockText = (text) => ({ type: "text", text });
const FINAL = "Report body\n{\"verdict\":\"OK\",\"blockers\":0}";

function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), "web-gemini-resume-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const write = (file, text) => {
    const dest = join(repo, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.com");
  write("docs/notes.txt", "base value\n");
  git("add", ".");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/base", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/base");

  git("switch", "-c", "review");
  write("docs/notes.txt", "review value\nZX12-marker\n");
  write("docs/review-only.txt", "review value match\n");
  git("add", ".");
  git("commit", "-m", "Review");
  const sha = git("rev-parse", "HEAD");

  git("switch", "main");
  write("docs/notes.txt", "different HEAD\n");
  git("add", ".");
  git("commit", "-m", "Independent HEAD");
  const head = git("rev-parse", "HEAD");
  return { tmp, repo, git, write, sha, base, head };
}

function task(text, { ref } = {}) {
  const review = ref ? "## Additional instructions\n\nResult under review: commit " + ref : "";
  return ["# " + key + " · Resume fixture", "## Description", text, "## Attachments", "None.", review].filter(Boolean).join("\n\n");
}

async function waitFor(predicate, seconds = 25) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  throw new Error("fixture timed out");
}

function rpcProcess(t, args, env) {
  // detached: фикстура — лидер своей группы процессов. Внуки (вызовы bb CLI
  // из server-fixture) наследуют pgid и stdio-пайпы: SIGKILL одного ребёнка
  // их не трогал, а унаследованный пайп держал event loop тестового процесса
  // после последнего сабтеста. Гасим всю группу и явно рвём пайпы.
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stderr = "";
  const messages = [];
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  t.after(async () => {
    // Фикстура обязана умереть: живой child держит stdio-пайпы и вешает
    // весь node --test процесс навсегда. Сначала graceful, потом SIGKILL.
    try { child.stdin.end(); } catch {}
    for (const sig of ["SIGTERM", "SIGKILL"]) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      try { process.kill(-child.pid, sig); }
      catch { try { child.kill(sig); } catch {} }
      await Promise.race([once(child, "exit"), delay(1000, null, { ref: false })]);
    }
    // Пайп мог унаследовать внук, переживший ребёнка, — рвём явно.
    try { child.stdout.destroy(); } catch {}
    try { child.stderr.destroy(); } catch {}
    try { child.stdin.destroy(); } catch {}
  });
  let id = 0;
  function notify(method, params, id) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, ...(id ? { id } : {}) }) + "\n");
  }
  function send(method, params) {
    const current = ++id;
    notify(method, params, current);
    return waitFor(() => {
      if (child.exitCode !== null) throw new Error("fixture exited: " + stderr);
      return messages.find((message) => message.id === current);
    });
  }
  return { child, messages, send, notify };
}

// Фикстура сервера: фальшивый bb CLI + фальшивый драйвер, записывающий запросы.
// options.stateDir — общий журнальный каталог для «рестарта» процесса.
function fixture(t, repo, model, options = {}) {
  const dir = mkdtempSync(join(repo.tmp, "instance-"));
  const cli = join(dir, "bb-fixture.mjs");
  const state = options.stateDir ?? join(dir, "state");
  const requests = join(dir, "requests.jsonl");
  const pool = join(dir, "pool.json");
  mkdirSync(state, { recursive: true });
  const defaultBackend = { id: "web-fixture", cdp: 19223, profileDir: dir, tier: "pro" };
  writeFileSync(pool, JSON.stringify({ accounts: options.backends ?? [defaultBackend] }));
  if (options.settings) writeFileSync(join(state, "inner-agent.json"), JSON.stringify(options.settings));
  const quoted = JSON.stringify;
  writeFileSync(cli, "#!/usr/bin/env node\n" + String.raw`
const threadId = ${quoted(threadId)};
const projectId = ${quoted(projectId)};
const [area, action, arg, ...extra] = process.argv.slice(2);
if (area === "thread" && action === "show" && arg === threadId && extra[0] === "--json") {
  console.log(JSON.stringify({
    thread: { id: threadId, projectId, originPluginId: "fixture-orchestrator" },
    environment: { path: ${quoted(options.mismatchedCwd ?? repo.repo)}, mergeBaseBranch: "base", baseBranch: "wrong" },
  }));
} else process.exitCode = 2;
`);
  chmodSync(cli, 0o700);
  const entry = join(dir, "server-fixture.mjs");
  const driverFixture = (site) => `
const { appendFileSync, readFileSync } = require("node:fs");
let count = 0;
module.exports = { async sendPrompt(options) {
  const files = (options.files ?? []).map((path) => ({ path, text: readFileSync(path, "utf8"), data: readFileSync(path).toString("base64") }));
  const request = { prompt: options.prompt, files, convId: options.convId, isNewChat: options.isNewChat, strict: options.requireFullDelivery, verify: options.verifyConversation,
    model: options.model, thinking: options.thinking, account: options.accountId, count: ++count };
  if (${quoted(site)}) {
    const ledger = JSON.parse(readFileSync(${quoted(join(state, "accounts-state.json"))}, "utf8"));
    Object.assign(request, { site: ${quoted(site)}, headless: options.headless, fileMode: options.fileMode, temporary: options.temporary,
      stopOnAccountGate: options.stopOnAccountGate, lease: ledger.leases[options.accountId]?.acquiredMs });
  }
  appendFileSync(${quoted(requests)}, JSON.stringify(request) + "\\n");
  options.onSubmitted?.();
  const response = await (${model})(request, options, ${quoted({ cwd: repo.repo, head: repo.head })});
  return { convId: options.convId || "fixture-conversation-" + count, ...response };
} };
`;
  const driverEnv = {};
  if (options.splitDrivers) {
    for (const [site, envKey] of [["aistudio", "WEB_GEMINI_AISTUDIO_DRIVER_MODULE"], ["gemini", "WEB_GEMINI_GEMINI_DRIVER_MODULE"]]) {
      const file = join(dir, site + ".cjs");
      writeFileSync(file, driverFixture(site));
      driverEnv[envKey] = file;
    }
  } else {
    writeFileSync(join(dir, "driver.cjs"), driverFixture(null));
    driverEnv.WEB_GEMINI_DRIVER_MODULE = join(dir, "driver.cjs");
  }
  writeFileSync(entry, `import { startServer } from ${quoted(server)}; startServer();\n`);
  const args = [entry, "--session-access=read-only"];
  if (options.owner !== false) args.push("--bb-thread-id=" + (options.owner ?? threadId));
  const env = {
    BB_CLI: cli, WEB_GEMINI_FAKE: "0", ARGON_FAKE: "0",
    WEB_GEMINI_STATE_DIR: state, WEB_GEMINI_POOL_FILE: pool, WEB_GEMINI_BACKENDS: "[]",
    WEB_GEMINI_SESSION_CAP_MS: "120000",
    ...driverEnv, ...options.env,
  };
  const launch = { displayName: "Fixture", command: process.execPath, args, env };
  const bridgeOptions = {
    permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null,
    providerOptions: { acpDialect: "generic", acpLaunchSpec: launch },
  };
  let rpc;
  if (options.bridge) {
    const sdk = dirname(fileURLToPath(import.meta.resolve("@get-bb/plugin-sdk/provider-bridge/acp")));
    const worker = join(sdk, "provider-bridge-worker-entry.mjs");
    const host = fileURLToPath(new URL("../host.mjs", import.meta.url));
    rpc = rpcProcess(t, [worker, host, "provider-fixture", dir], process.env);
  } else {
    const { BB_THREAD_ID: _inheritedThread, ...inheritedEnv } = process.env;
    rpc = rpcProcess(t, args, { ...inheritedEnv, ...env });
  }
  const { child, messages, send, notify } = rpc;
  return {
    child, messages, send, notify, state, bridgeOptions,
    kill: () => child.kill("SIGKILL"),
    requests: () => {
      if (!existsSync(requests)) return [];
      // Хвостовая строка может быть прочитана в середине append — под
      // нагрузкой полного прогона это давало 'Unexpected end of JSON input'.
      const lines = readFileSync(requests, "utf8").split("\n").filter((l) => l.trim());
      return lines
        .map((l, i) => {
          try { return JSON.parse(l); }
          catch (e) { if (i === lines.length - 1) return null; throw e; }
        })
        .filter(Boolean);
    },
    newSession: async (cwd = repo.repo) => {
      const response = await send("session/new", { cwd });
      return response.result.sessionId;
    },
    loadSession: (sessionId, cwd = repo.repo) => send("session/load", { sessionId, cwd }),
    prompt: (sessionId, text, extra = []) => send("session/prompt", { sessionId, prompt: [...extra, blockText(text)] }),
    // Запрос с id, но без ожидания ответа — для хода, который оборвём SIGKILL.
    notifyPrompt: (sessionId, text, extra = []) => notify("session/prompt", { sessionId, prompt: [...extra, blockText(text)] }, 999),
  };
}

const records = (state) => journal.listSessionRecords(state);
const turns = (state, key) => journal.listTurns(state, key);
const journalTurnsDir = (state, key, turnNo) => journal.turnDir(state, key, turnNo);

const SUMMARY = "## Проверено\nПакет ревью\n## Находки\nНет\n## Прочитанные файлы\ndocs/notes.txt:1\n" +
  "## Открытые вопросы\nПоследняя строка\n## План\nДочитать файл";
const OUTLINE = '<tool name="outline" path="docs/ledger.py"/>';
const READ = '<tool name="read_file" path="docs/notes.txt" from="2" to="2"/>';
const firstReview = task("Review the change", { ref: "review" });

test("review compacts after a tool round, keeps the tool budget and logs a new conversation", async (t) => {
  const repo = setup(t);
  repo.git("switch", "review");
  repo.write("docs/ledger.py", "\ndef pinned_total():\n    return 1\n");
  repo.git("add", "docs/ledger.py");
  repo.git("commit", "-m", "Pinned Python declaration");
  repo.git("switch", "main");
  repo.write("docs/ledger.py", "def worktree_total():\n    return 2\n");
  const app = fixture(t, repo, `({ count }) => ({ text: [${JSON.stringify(OUTLINE)}, ${JSON.stringify(SUMMARY)},
    ${JSON.stringify(READ)}, ${JSON.stringify(FINAL)}][count - 1] })`, {
    settings: { context: { compactAfterRounds: 1, maxChatTransitions: 1 } },
  });
  const sessionId = await app.newSession();
  const reply = await app.prompt(sessionId, firstReview);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [first, summarize, next, followUp] = app.requests();
  assert.match(first.prompt, /Git review diff -U3/);
  assert.match(summarize.prompt, /Сожми состояние ревью/);
  assert.match(summarize.prompt, /=== tool: outline/);
  assert.match(summarize.prompt, /^2: pinned_total$/m);
  assert.doesNotMatch(summarize.prompt, /worktree_total/);
  assert.equal(summarize.convId, "fixture-conversation-1");
  assert.equal(next.convId, null);
  assert.equal(next.isNewChat, true);
  assert.match(next.prompt, /Review the change/);
  assert.match(next.prompt, /Договор вердикта/);
  assert.match(next.prompt, /## Находки\nНет/);
  assert.equal(followUp.convId, "fixture-conversation-3");
  assert.match(followUp.prompt, /=== tool: read_file/);
  assert.equal(app.requests().length, 4);
  const [turn] = turns(app.state, records(app.state)[0].key);
  assert.equal(turn.record.budgets.toolRounds, 2);
  assert.equal(turn.record.compaction.number, 1);
  assert.equal(turn.record.compaction.summary, SUMMARY);
  assert.deepEqual(turn.record.metrics, {
    requests: 4, sentChars: app.requests().reduce((sum, { prompt }) => sum + prompt.length, 0),
    receivedChars: OUTLINE.length + SUMMARY.length + READ.length + FINAL.length, firstMessageChars: first.prompt.length,
  });
});

test("lost review conversation moves to another account using a bounded journal excerpt", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ count }) => {
    if (count === 2) throw Object.assign(new Error("lost"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
    return { text: count === 1 ? ${JSON.stringify(READ)} : ${JSON.stringify(FINAL)} };
  }`, { backends: [
    { id: "fixture-first", cdp: 19223, profileDir: repo.tmp, tier: "pro" },
    { id: "fixture-second", cdp: 19224, profileDir: repo.tmp, tier: "pro" },
  ] });
  const sessionId = await app.newSession();
  const reply = await app.prompt(sessionId, firstReview);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [first, failed, next] = app.requests();
  assert.equal(failed.account, first.account);
  assert.notEqual(next.account, failed.account);
  assert.equal(next.isNewChat, true);
  assert.match(next.prompt, /Сводка прерванного ревью/);
  assert.match(next.prompt, /ZX12-marker/);
  const [turn] = turns(app.state, records(app.state)[0].key);
  assert.equal(turn.record.compaction.fromModel, false);
});

test("auto routes a lost AI Studio conversation to a temporary Gemini Web chat with the review summary", async (t) => {
  // With a single account the accounts-first order reaches Gemini Web after AI Studio; the old
  // site order keeps the lease of the same account for the other site.
  for (const order of ["accounts", "site"]) await t.test(order, async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ site, count }) => {
    if (site === "gemini") return { text: ${JSON.stringify(FINAL)}, convId: "web-temp-replacement" };
    if (count === 2) throw Object.assign(new Error("lost"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
    return { text: ${JSON.stringify(READ)}, convId: "studio-original" };
  }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto", WEB_GEMINI_AISTUDIO_TEMPORARY: "1",
    WEB_GEMINI_FALLBACK_ORDER: order } });
  const reply = await app.prompt(await app.newSession(), firstReview);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [first, failed, next] = app.requests();
  assert.equal(first.site, "aistudio");
  assert.equal(failed.convId, "studio-original");
  assert.equal(next.site, "gemini");
  assert.equal(next.temporary, true);
  assert.equal(next.stopOnAccountGate, true);
  assert.equal(next.headless, "xvfb");
  assert.equal(next.account, first.account);
  if (order === "site") assert.equal(next.lease, failed.lease);
  assert.equal(next.convId, null);
  assert.equal(next.isNewChat, true);
  assert.match(next.prompt, /Сводка прерванного ревью/);
  assert.match(next.prompt, /ZX12-marker/);
  const [turn] = turns(app.state, records(app.state)[0].key);
  assert.equal(turn.record.site, "gemini");
  assert.equal(turn.record.convId, "web-temp-replacement");
  assert.deepEqual(turn.record.deliveryPolicy, { temporary: true, stopOnAccountGate: true });
  assert.equal(turn.record.compaction.number, 1);
  assert.equal(turn.record.metrics.requests, 3);
  assert.ok(turn.record.budgets.contextBytes > Buffer.byteLength(next.prompt));
  });
});

test("a pending replacement with a model summary preserves guarded delivery after account loss", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, `({ count }) => {
    if (count === 3) return new Promise(() => {});
    return { text: count === 1 ? ${JSON.stringify(READ)} : ${JSON.stringify(SUMMARY)}, convId: "studio-original" };
  }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
    settings: { context: { compactAfterRounds: 1, maxChatTransitions: 1 } } });
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, firstReview);
  await waitFor(() => first.requests().length === 3);
  first.kill();
  await once(first.child, "exit");
  const next = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)}, convId: "web-temp-resumed" })`, {
    stateDir: first.state, splitDrivers: true,
    backends: [{ id: "replacement-account", cdp: 19224, profileDir: repo.tmp, tier: "pro" }],
    env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: "gemini", WEB_GEMINI_AISTUDIO_TEMPORARY: "0" },
  });
  assert.ok((await next.loadSession(sessionId)).result);
  assert.ok((await next.send("session/set_config_option", { sessionId, configId: "site", value: "gemini" })).result);
  const reply = await next.prompt(sessionId, "продолжай");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [request] = next.requests();
  assert.equal(request.site, "gemini");
  assert.equal(request.account, "replacement-account");
  assert.equal(request.temporary, true);
  assert.equal(request.stopOnAccountGate, true);
  assert.equal(request.isNewChat, true);
  assert.match(request.prompt, /Review the change/);
  assert.ok(request.prompt.includes(SUMMARY));
  const [turn] = turns(next.state, records(next.state)[0].key);
  assert.equal(turn.record.compaction.number, 1);
});

test("Neon retries a replacement chat with its summary only when the byte budget permits", async (t) => {
  for (const maxTotalBytes of [50_000, 32_000]) {
    await t.test("byte budget " + maxTotalBytes, async (t) => {
      const repo = setup(t);
      const app = fixture(t, repo, `({ site, count }) => {
        if (site === "aistudio") {
          if (count === 3) throw Object.assign(new Error("rate limit"), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
          return { text: count === 1 ? ${JSON.stringify(READ)} : ${JSON.stringify(SUMMARY)} };
        }
        return { convId: "web-temp-review", text: count === 1 ? "Моя программа не рассчитана на такие задачи." : ${JSON.stringify(FINAL)} };
      }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
        settings: { context: { compactAfterRounds: 1, maxChatTransitions: 1, maxTotalBytes } } });
      const sessionId = await app.newSession();
      assert.ok((await app.send("session/set_model", { sessionId, modelId: "neon" })).result);
      const reply = await app.prompt(sessionId, task("Review the change.\n" + "Additional review detail.\n".repeat(210), { ref: "review" }));
      const requests = app.requests();
      const web = requests.filter(({ site }) => site === "gemini");
      assert.ok(web.every(({ model, isNewChat, temporary, stopOnAccountGate }) =>
        model === "neon" && isNewChat && temporary && stopOnAccountGate));
      assert.ok(web[0]?.prompt.includes(SUMMARY));
      const [{ key }] = records(app.state);
      const [turn] = turns(app.state, key);
      assert.equal(turn.record.compaction.number, 1);
      assert.equal(turn.record.sendCount, requests.length);
      assert.equal(turn.record.metrics.requests, requests.length);
      const sentBytes = requests.reduce((sum, { prompt, files }) => sum + Buffer.byteLength(prompt) +
        files.reduce((fileSum, { text }) => fileSum + Buffer.byteLength(text), 0), 0);
      assert.equal(turn.record.budgets.contextBytes, sentBytes);
      const dir = journalTurnsDir(app.state, key, turn.record.turnNo);
      assert.doesNotMatch(readFileSync(join(dir, "exchanges.jsonl"), "utf8"), /Моя программа/);
      if (maxTotalBytes === 50_000) {
        assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
        assert.equal(web.length, 2);
        assert.equal(web[0].prompt, web[1].prompt);
        assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), FINAL);
      } else {
        assert.match(reply.error?.message, /outgoing task context exceeds byte budget/);
        assert.equal(web.length, 1);
        assert.ok(sentBytes + Buffer.byteLength(web[0].prompt) > maxTotalBytes);
        assert.ok(!existsSync(join(dir, "answer.txt")));
      }
    });
  }
});

test("a Studio review whose stuck tab was closed continues in a new chat with the exchange digest", async (t) => {
  // The AI Studio driver closes a tab it cannot stop; the follow-up then
  // fails as stalled or reports a lost conversation.
  for (const code of ["WEB_GEMINI_STALLED", "WEB_GEMINI_CONVERSATION_LOST"]) await t.test(code, async (t) => {
    const repo = setup(t);
    const app = fixture(t, repo, `({ count, convId }) => {
      if (count === 1) return { text: ${JSON.stringify(READ)} };
      if (count === 2) throw Object.assign(new Error("tab closed"), { code: ${JSON.stringify(code)}, conversationClosed: true, convId });
      return { text: ${JSON.stringify(FINAL)} };
    }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" } });
    const reply = await app.prompt(await app.newSession(), firstReview);
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
    const requests = app.requests();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map(({ site, isNewChat }) => [site, Boolean(isNewChat)]),
      [["aistudio", true], ["aistudio", false], ["aistudio", true]]);
    assert.equal(requests[2].convId, null);
    assert.ok(requests[2].temporary);
    assert.match(requests[2].prompt, /Review the change/);
    assert.match(requests[2].prompt, /docs\/notes\.txt/);
    const [{ key }] = records(app.state);
    const [turn] = turns(app.state, key);
    assert.equal(turn.record.compaction.number, 1);
    assert.equal(turn.record.compaction.fromModel, false);
    assert.equal(turn.record.outcome, "passed");
  });
});

test("a Studio tab closed after compaction continues from the saved model summary in the same turn", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ count, convId }) => {
    if (count === 4) {
      throw Object.assign(new Error("Генерацию не удалось остановить, вкладка закрыта"), {
        code: "WEB_GEMINI_CONVERSATION_LOST", conversationClosed: true, convId });
    }
    return { text: [${JSON.stringify(READ)}, ${JSON.stringify(SUMMARY)}, ${JSON.stringify(READ)}, null, ${JSON.stringify(FINAL)}][count - 1] };
  }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
    settings: { context: { compactAfterRounds: 1, maxChatTransitions: 2 } } });
  const reply = await app.prompt(await app.newSession(), firstReview);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const requests = app.requests();
  assert.deepEqual(requests.map(({ isNewChat }) => Boolean(isNewChat)), [true, false, true, false, true]);
  assert.equal(requests[3].convId, "fixture-conversation-3");
  assert.equal(requests[4].convId, null);
  assert.ok(requests.every(({ site, temporary }) => site === "aistudio" && temporary));
  assert.ok(requests[4].prompt.includes(SUMMARY));
  assert.match(requests[4].prompt, /Review the change/);
  const [{ key }] = records(app.state);
  const [turn] = turns(app.state, key);
  assert.equal(turn.record.compaction.number, 2);
  assert.equal(turn.record.compaction.fromModel, true);
  assert.equal(turn.record.compaction.summary, SUMMARY);
  assert.equal(turn.record.sendCount, 5);
  assert.equal(turn.record.outcome, "passed");
  assert.equal(readFileSync(join(journalTurnsDir(app.state, key, turn.record.turnNo), "answer.txt"), "utf8"), FINAL);
});

test("review reuses its last model summary after a failure and stops at the transition limit", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ count }) => {
    if (count === 2) return { text: ${JSON.stringify(SUMMARY)} };
    if (count <= 3) return { text: ${JSON.stringify(READ)} };
    throw Object.assign(new Error("lost"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
  }`, { settings: { context: { compactAfterRounds: 1, maxChatTransitions: 2 } } });
  const reply = await app.prompt(await app.newSession(), firstReview);
  assert.ok(reply.error);
  const [turn] = turns(app.state, records(app.state)[0].key);
  assert.equal(turn.record.compaction.number, 2);
  assert.equal(turn.record.compaction.summary, SUMMARY);
  assert.equal(turn.record.outcome, "failed");
  assert.equal(app.requests().filter(({ isNewChat }) => isNewChat).length, 3);
});

test("a restart before the replacement chat replies restores the saved summary", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, `({ count }) => count === 3 ? new Promise(() => {}) : ({
    text: count === 1 ? ${JSON.stringify(READ)} : ${JSON.stringify(SUMMARY)}
  })`, { settings: { context: { compactAfterChars: 1, compactAfterRounds: 0, maxChatTransitions: 1 } } });
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, firstReview);
  await waitFor(() => first.requests().length === 3);
  first.kill();
  await once(first.child, "exit");
  const next = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, { stateDir: first.state });
  assert.ok((await next.loadSession(sessionId)).result);
  const reply = await next.prompt(sessionId, "продолжай");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [request] = next.requests();
  assert.equal(request.isNewChat, true);
  assert.match(request.prompt, /Дочитать файл/);
  const [turn] = turns(next.state, records(next.state)[0].key);
  assert.equal(turn.record.compaction.number, 1);
  assert.equal(turn.record.budgets.toolRounds, 1);
});

test("restarting with a confirmed but unavailable chat consumes another transition", async (t) => {
  for (const limit of [0, 1, 2]) {
    await t.test("transition limit " + limit, async (t) => {
      const repo = setup(t);
      const answers = limit ? [READ, SUMMARY, READ] : [READ];
      const first = fixture(t, repo, `({ count }) => count > ${answers.length}
        ? new Promise(() => {}) : { text: ${JSON.stringify(answers)}[count - 1] }`, {
        settings: { context: { compactAfterChars: 0, compactAfterRounds: 1, maxChatTransitions: limit } },
      });
      const sessionId = await first.newSession();
      first.notifyPrompt(sessionId, firstReview);
      await waitFor(() => first.requests().length > answers.length);
      first.kill();
      await once(first.child, "exit");
      const [{ key }] = records(first.state);
      const saved = turns(first.state, key)[0].record;
      assert.equal(saved.convId, "fixture-conversation-" + answers.length);
      assert.equal(saved.compaction?.number ?? 0, limit ? 1 : 0);
      const next = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, {
        stateDir: first.state,
        backends: [{ id: "replacement-account", cdp: 19224, profileDir: repo.tmp, tier: "pro" }],
      });
      assert.ok((await next.loadSession(sessionId)).result);
      const reply = await next.prompt(sessionId, "продолжай");
      if (limit === 2) {
        assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
        assert.equal(next.requests()[0].isNewChat, true);
        assert.match(next.requests()[0].prompt, /Дочитать файл/);
        assert.equal(turns(next.state, key)[0].record.compaction.number, 2);
      } else {
        assert.equal(reply.error?.data?.outcome, "failed");
        assert.match(reply.error.message, /transition or context budget/);
        assert.deepEqual(next.requests(), []);
      }
    });
  }
});

test("fresh task turn writes session record, package, exchanges and outcome into the provider journal", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `(request) => ({ text: ${JSON.stringify(FINAL)} })`);
  const sessionId = await app.newSession();
  const response = await app.prompt(sessionId, task("Review the change", { ref: "review" }));
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));

  const recs = records(app.state);
  assert.equal(recs.length, 1);
  const rec = recs[0].record;
  assert.equal(rec.threadId, threadId);
  assert.equal(rec.projectId, projectId);
  assert.equal(rec.accessCeiling, "read-only");
  assert.ok(rec.convId, "session record keeps the conversation id");
  assert.ok(rec.backendId, "session record keeps the backend id");
  assert.equal(rec.fingerprint.cwd, repo.repo);
  assert.ok(rec.fingerprint.gitDir);

  const [turn] = turns(app.state, recs[0].key);
  assert.equal(turn.record.turnNo, 1);
  assert.equal(turn.record.outcome, "passed");
  assert.equal(turn.record.delivered, true);
  assert.ok(turn.record.packageSha256);
  assert.ok(turn.record.convId);
  assert.equal(turn.record.pin.sha, repo.sha);
  assert.equal(turn.record.expected, "verdict");
  assert.deepEqual(turn.record.profile, { model: "neon", thinking: "medium", account: "auto" });
  assert.ok(turn.record.deadlineAt > turn.record.createdAt);
  const dir = journalTurnsDir(app.state, recs[0].key, 1);
  const pkg = readFileSync(join(dir, "package.md"), "utf8");
  assert.match(pkg, /=== Опись \/ Manifest ===/);
  assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), FINAL);
  const exchanges = readFileSync(join(dir, "exchanges.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(exchanges.some((entry) => entry.kind === "reply"));
  // Журнал живёт в state-каталоге провайдера, не в рабочей копии.
  assert.ok(!existsSync(join(repo.repo, "inner-agent")));
});

test("session/load restores an unfinished turn and continues it in the same conversation", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, (request) => request.count === 1
    ? { text: '<tool name="read_file" path="docs/notes.txt"/>' }
    : new Promise(() => {}));
  const sessionId = await first.newSession();
  await first.send("session/set_model", { sessionId, modelId: "pro" });
  await first.send("session/set_config_option", { sessionId, configId: "thinking", value: "high" });
  await first.send("session/set_config_option", { sessionId, configId: "account", value: "web-fixture" });
  // Вторая отправка висит навсегда — имитация аварийного завершения mid-turn.
  const text = task("Review the change", { ref: "review" });
  first.notifyPrompt(sessionId, text);
  await waitFor(() => first.requests().length >= 2);
  first.kill();
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null);

  const recs = records(first.state);
  const turn = turns(first.state, recs[0].key)[0].record;
  assert.equal(turn.outcome, null);
  assert.equal(turn.delivered, true);
  assert.equal(turn.convId, "fixture-conversation-1");

  const app = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, { stateDir: first.state });
  const loaded = await app.loadSession(sessionId);
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  assert.equal(loaded.result.sessionId, sessionId);
  await app.send("session/set_model", { sessionId, modelId: "neon" });
  await app.send("session/set_config_option", { sessionId, configId: "thinking", value: "low" });
  await app.send("session/set_config_option", { sessionId, configId: "account", value: "auto" });

  const response = await app.prompt(sessionId, "продолжай");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const [req] = app.requests();
  assert.equal(req.prompt, "продолжай");
  assert.equal(req.convId, "fixture-conversation-1");
  assert.equal(req.verify, true);
  assert.equal(req.model, "pro");
  assert.equal(req.thinking, "high");
  assert.equal(req.account, "web-fixture");

  const done = turns(first.state, recs[0].key)[0].record;
  assert.equal(done.outcome, "passed");
  assert.equal(done.attempts.length, 2);
  assert.equal(done.deadlineAt, turn.deadlineAt);
  assert.equal(done.budgets.contextBytes, turn.budgets.contextBytes + Buffer.byteLength(req.prompt));
  assert.equal(done.budgets.toolRounds, 1);
  assert.equal(done.packageSha256, turn.packageSha256);
  assert.equal(readFileSync(join(journalTurnsDir(first.state, recs[0].key, 1), "answer.txt"), "utf8"), FINAL);
});

test("session/load resolves a legacy argon model in the saved session record to neon", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, `(request) => ({ text: ${JSON.stringify(FINAL)} })`);
  const sessionId = await first.newSession();
  await first.send("session/set_model", { sessionId, modelId: "neon" });
  const response = await first.prompt(sessionId, task("Review the change", { ref: "review" }));
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));

  const [rec] = records(first.state);
  assert.equal(rec.record.model, "neon");
  journal.saveSessionRecord(first.state, rec, { model: "argon" });
  first.kill();
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null);

  const app = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, { stateDir: first.state });
  const loaded = await app.loadSession(sessionId);
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  assert.equal(loaded.result.models.currentModelId, "neon", "legacy saved model must resolve to neon");
  assert.equal(
    loaded.result.configOptions.find((option) => option.id === "model")?.currentValue,
    "neon"
  );
});

test("resuming an unfinished turn with turn.profile.model:'argon' routes by neon and honors lockedModels:['neon']", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, `(request) => request.count === 1
    ? { text: '<tool name="read_file" path="docs/notes.txt"/>' }
    : new Promise(() => {})`);
  const sessionId = await first.newSession();
  const text = task("Review the change", { ref: "review" });
  first.notifyPrompt(sessionId, text);
  await waitFor(() => first.requests().length >= 2);
  first.kill();
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null);

  const recs = records(first.state);
  const turnEntry = turns(first.state, recs[0].key)[0];
  assert.equal(turnEntry.record.outcome, null);

  // Set turn.profile.model to "argon" in the saved turn record
  turnEntry.record.profile = { ...(turnEntry.record.profile || {}), model: "argon", thinking: "high", account: "auto" };
  writeFileSync(
    join(journalTurnsDir(first.state, recs[0].key, 1), "turn.json"),
    JSON.stringify(turnEntry.record, null, 2)
  );

  // Configure backends: one with neon locked, one free
  const backendLocked = { id: "acc-locked", cdp: 19223, profileDir: repo.tmp, tier: "pro", priority: 10 };
  const backendFree = { id: "acc-free", cdp: 19224, profileDir: repo.tmp, tier: "pro", priority: 10 };
  const stateFile = join(first.state, "accounts-state.json");
  writeFileSync(
    stateFile,
    JSON.stringify({
      accounts: {
        "acc-locked": { lockedModels: ["neon"] },
        "acc-free": { lockedModels: [] },
      },
      leases: {},
    })
  );

  const app = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, {
    stateDir: first.state,
    backends: [backendLocked, backendFree],
  });
  const loaded = await app.loadSession(sessionId);
  assert.ok(loaded.result);

  const response = await app.prompt(sessionId, "продолжай");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));

  const [req] = app.requests();
  assert.equal(req.account, "acc-free", "must skip acc-locked because neon is locked and route to acc-free");
  assert.equal(req.model, "neon", "must route by canonical model 'neon'");

  const done = turns(first.state, recs[0].key)[0].record;
  assert.equal(done.outcome, "passed");
});

test("session/load resumes by redelivering the saved package when the conversation is gone", async (t) => {
  const repo = setup(t);
  repo.write("appendix.txt", "saved attachment bytes\n");
  const link = { type: "resource_link", uri: pathToFileURL(join(repo.repo, "appendix.txt")).href, name: "appendix" };
  const first = fixture(t, repo, (request) => request.count === 1
    ? { text: '<tool name="read_file" path="docs/notes.txt"/>' }
    : new Promise(() => {}));
  const sessionId = await first.newSession();
  const text = task("Read the change and the supplied appendix");
  first.notifyPrompt(sessionId, text, [link]);
  await waitFor(() => first.requests().length >= 2);
  const packageSha = turns(first.state, records(first.state)[0].key)[0].record.packageSha256;
  first.kill();
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null);

  // Сохранённый разговор утерян: драйвер отвечает CONVERSATION_LOST на
  // проверку и принимает повторную доставку в новый чат.
  const app = fixture(t, repo, `(request, options) => {
    if (options.convId && options.verifyConversation) {
      const lost = new Error("gone");
      lost.code = "WEB_GEMINI_CONVERSATION_LOST";
      throw lost;
    }
    return { text: ${JSON.stringify(FINAL)} };
  }`, { stateDir: first.state });
  const loaded = await app.loadSession(sessionId);
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  const response = await app.prompt(sessionId, "продолжай");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));

  const recs = records(first.state);
  const turn = turns(first.state, recs[0].key)[0].record;
  assert.equal(turn.outcome, "passed");
  assert.equal(turn.packageSha256, packageSha);
  // Повторная доставка идёт новым чатом с полным сохранённым пакетом.
  const [verify, redelivery] = app.requests();
  assert.equal(verify.convId, "fixture-conversation-1");
  assert.equal(verify.verify, true);
  assert.ok(redelivery, "expected a fresh-chat redelivery request");
  assert.equal(redelivery.convId, null);
  assert.match(redelivery.prompt, /=== Опись \/ Manifest ===/);
  assert.match(redelivery.prompt, /=== tool: read_file/);
  assert.match(redelivery.prompt, /saved attachment bytes/);
  assert.match(redelivery.prompt, /продолжай/);
});

test("a backend change redelivers the original pinned review and attachments", async (t) => {
  const repo = setup(t);
  const resource = { type: "resource_link", uri: pathToFileURL(join(repo.repo, "docs/notes.txt")).href, name: "notes" };
  const first = fixture(t, repo, (request) => request.count === 1
    ? { text: '<tool name="read_file" path="docs/notes.txt"/>' }
    : new Promise(() => {}));
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, task("Review the change", { ref: "review" }), [resource]);
  await waitFor(() => first.requests().length === 2);
  first.kill();
  await once(first.child, "exit");
  repo.git("branch", "-f", "review", "HEAD");

  const app = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, {
    stateDir: first.state,
    backends: [{ id: "alternate-fixture", cdp: 19224, profileDir: repo.tmp, tier: "pro" }],
  });
  assert.ok((await app.loadSession(sessionId)).result);
  const reply = await app.prompt(sessionId, "[orchestrator] turn interrupted (provider restarted), continue the task");
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const [request] = app.requests();
  assert.equal(request.convId, null);
  assert.equal(request.account, "alternate-fixture");
  assert.ok(request.prompt.includes(repo.sha));
  assert.match(request.prompt, /=== tool: read_file/);
  assert.match(request.prompt, /review value\nZX12-marker/);
});

test("Studio delivery policy survives account loss before and after the first response", async (t) => {
  for (const interruptedSend of [1, 2]) {
    const repo = setup(t);
    const resource = { type: "resource_link", uri: pathToFileURL(join(repo.repo, "docs/notes.txt")).href, name: "notes" };
    const studio = fixture(t, repo, `({ count }) => count < ${interruptedSend}
      ? { text: '<tool name="read_file" path="docs/notes.txt"/>' }
      : new Promise(() => {})`, {
      splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
      settings: { context: { leanReview: false } },
    });
    const sessionId = await studio.newSession();
    studio.notifyPrompt(sessionId, task("Review the original change and notes", { ref: "review" }), [resource]);
    await waitFor(() => studio.requests().length === interruptedSend);
    const [{ key: recordKey }] = records(studio.state);
    const prior = turns(studio.state, recordKey)[0].record;
    const requiredPolicy = { temporary: true, stopOnAccountGate: true };
    assert.deepEqual(prior.deliveryPolicy, requiredPolicy);
    assert.equal(Boolean(prior.convId), interruptedSend === 2);
    studio.kill();
    await once(studio.child, "exit");

    const web = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, {
      stateDir: studio.state, splitDrivers: true,
      backends: [{ id: "replacement", cdp: 19224, profileDir: repo.tmp, tier: "pro" }],
      env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_AISTUDIO_TEMPORARY: "0" },
    });
    assert.ok((await web.loadSession(sessionId)).result);
    assert.ok((await web.send("session/set_config_option", { sessionId, configId: "site", value: "gemini" })).result);
    const response = await web.prompt(sessionId, "продолжай");
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    const [request] = web.requests();
    assert.equal(request.site, "gemini");
    assert.equal(request.account, "replacement");
    assert.equal(request.convId, null);
    assert.equal(request.temporary, true);
    assert.equal(request.stopOnAccountGate, true);
    assert.match(request.prompt, /Review the original change and notes/);
    assert.match(request.prompt, /ZX12-marker/);
    if (interruptedSend === 2) assert.match(request.prompt, /=== tool: read_file/);
    const completed = turns(studio.state, recordKey)[0].record;
    assert.equal(completed.packageSha256, prior.packageSha256);
    assert.deepEqual(completed.deliveryPolicy, requiredPolicy);
    assert.equal(completed.compaction, undefined);
  }
});

test("the BB ACP bridge restores the original session and review after the provider restarts", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, () => new Promise(() => {}));
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, task("Review the original commit", { ref: "review" }));
  await waitFor(() => first.requests().length === 1);
  first.kill();
  await once(first.child, "exit");
  repo.git("branch", "-f", "review", "HEAD");

  const app = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, { stateDir: first.state, bridge: true });
  const restored = await app.send("thread/resume", {
    threadId, providerThreadId: sessionId, cwd: repo.repo, instructionMode: "replace", options: app.bridgeOptions,
  });
  assert.equal(restored.result?.providerThreadId, sessionId, JSON.stringify(restored.error));
  assert.equal(restored.result.sessionRestorable, true);
  const started = await app.send("turn/start", {
    threadId, providerThreadId: sessionId, clientRequestId: "creq_23456789ab",
    input: [blockText("[orchestrator] turn interrupted (provider restarted), continue the task")],
    options: app.bridgeOptions,
  });
  assert.ok(started.result, JSON.stringify(started.error));
  await waitFor(() => app.messages.flatMap((message) => message.params?.deltas ?? []).find((item) => item.kind === "item.textDelta"));
  const [request] = app.requests();
  assert.equal(request.convId, null);
  assert.match(request.prompt, /Review the original commit/);
  assert.ok(request.prompt.includes(repo.sha));
  assert.equal(turns(first.state, records(first.state)[0].key)[0].record.outcome, "passed");
});

test("session/load rejects foreign, mismatched, expired, unsupported and corrupt records", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, () => ({ text: "unreachable" }));
  const state = app.state;
  const fp = await journal.worktreeFingerprint(repo.repo);
  const other = join(repo.tmp, "other-dir");
  mkdirSync(other, { recursive: true });
  const otherFp = await journal.worktreeFingerprint(other);

  const foreign = journal.createSessionRecord(state, { sessionId: "web-gemini-foreign", threadId: "t" + "hr_other", fingerprint: fp });
  const wrongDir = journal.createSessionRecord(state, { sessionId: "web-gemini-wrongdir", threadId, fingerprint: otherFp });
  const ceiling = journal.createSessionRecord(state, { sessionId: "web-gemini-ceiling", threadId, fingerprint: fp, accessCeiling: "accept-edits" });
  const expired = journal.createSessionRecord(state, { sessionId: "web-gemini-expired", threadId, fingerprint: fp });
  const staleFile = join(state, "inner-agent", "sessions", expired.key + ".json");
  const stale = JSON.parse(readFileSync(staleFile, "utf8"));
  stale.updatedAt = Date.now() - 25 * 3600 * 1000;
  writeFileSync(staleFile, JSON.stringify(stale));
  const corrupt = join(state, "inner-agent", "sessions", "corruptkey.json");
  writeFileSync(corrupt, "not json at all");

  for (const [id, pattern] of [
    ["web-gemini-foreign", /different owner thread/],
    ["web-gemini-wrongdir", /different working directory/],
    ["web-gemini-ceiling", /read-only ceiling/],
    ["web-gemini-expired", /expired/],
    ["corruptkey", /unknown saved session/],
    ["web-gemini-absent", /unknown saved session/],
  ]) {
    const response = await app.loadSession(id);
    assert.equal(response.error?.data?.outcome, "not_started", id);
    assert.match(response.error.message, pattern, id);
  }
  assert.equal(app.requests().length, 0, "rejected loads never reach the driver");
  const unbound = fixture(t, repo, () => ({ text: "unreachable" }), { stateDir: state, owner: false });
  const denied = await unbound.loadSession(wrongDir.record.sessionId, other);
  assert.equal(denied.error?.data?.outcome, "not_started");
  assert.match(denied.error.message, /owner thread could not be verified/);
  assert.equal(unbound.requests().length, 0);
  void foreign; void wrongDir; void ceiling;
});

test("an exact retry requires the same ACP blocks and the same validated attachment bytes", async (t) => {
  for (const kind of ["same", "embedded changed", "file contents changed", "file link changed"]) {
    await t.test(kind, async (t) => {
      const repo = setup(t);
      repo.write("appendix.txt", "original appendix\n");
      repo.write("alternative.txt", "alternative appendix\n");
      const resource = { uri: "memory:appendix", mimeType: "text/plain", text: "original embedded material" };
      const link = (name) => ({ type: "resource_link", uri: pathToFileURL(join(repo.repo, name)).href, name });
      const original = [{ type: "resource", resource }, link("appendix.txt")];
      const text = "Review the supplied sources and continue the migration";
      const first = fixture(t, repo, () => new Promise(() => {}));
      const sessionId = await first.newSession();
      first.notifyPrompt(sessionId, text, original);
      await waitFor(() => first.requests().length === 1);
      first.kill();
      await once(first.child, "exit");

      const app = fixture(t, repo, () => ({ text: "Complete result" }), { stateDir: first.state });
      assert.ok((await app.loadSession(sessionId)).result);
      if (kind === "file contents changed") repo.write("appendix.txt", "replacement appendix\n");
      const next = [
        { resource: { text: kind === "embedded changed" ? "modified embedded material" : resource.text, mimeType: resource.mimeType, uri: resource.uri }, type: "resource" },
        link(kind === "file link changed" ? "alternative.txt" : "appendix.txt"),
      ];
      const reply = await app.prompt(sessionId, text, next);
      assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
      const saved = turns(app.state, records(app.state)[0].key);
      const [request] = app.requests();
      if (kind === "same") {
        assert.equal(saved.length, 1);
        assert.equal(saved[0].record.attempts.length, 2);
        assert.equal(request.prompt, first.requests()[0].prompt);
      } else {
        assert.equal(saved.length, 2);
        assert.equal(saved[0].record.reason, "superseded by a new task input");
        assert.notEqual(saved[0].record.taskSha256, saved[1].record.taskSha256);
        assert.match(request.prompt, kind === "embedded changed" ? /modified embedded material/ : /original embedded material/);
        assert.match(request.prompt, kind === "file contents changed" ? /replacement appendix/
          : kind === "file link changed" ? /alternative appendix/ : /original appendix/);
      }
    });
  }
});

test("restart carries forward the absolute deadline and outgoing context budget", async (t) => {
  for (const limit of ["deadline", "context bytes"]) {
    await t.test(limit, async (t) => {
      const repo = setup(t);
      const first = fixture(t, repo, () => new Promise(() => {}), { settings: { context: { maxTotalBytes: 14_000 } } });
      const sessionId = await first.newSession();
      first.notifyPrompt(sessionId, "Read the supplied material.\n" + "x".repeat(8500));
      await waitFor(() => first.requests().length === 1);
      first.kill();
      await once(first.child, "exit");

      const sessKey = records(first.state)[0].key;
      const stored = turns(first.state, sessKey)[0].record;
      const used = Buffer.byteLength(first.requests()[0].prompt);
      assert.equal(stored.budgets.contextBytes, used);
      assert.ok(used > 14_000 / 2);
      if (limit === "deadline") {
        stored.activeDeadlineAt = Date.now() - 1;
        journal.saveTurn(first.state, sessKey, stored);
      }
      const app = fixture(t, repo, () => ({ text: "unreachable" }), {
        stateDir: first.state,
        settings: { context: { maxTotalBytes: 100_000 } },
        env: { WEB_GEMINI_SEND_DEADLINE_MS: "3000000" },
      });
      assert.ok((await app.loadSession(sessionId)).result);
      const reply = await app.prompt(sessionId, "Continue");
      assert.equal(reply.error?.data?.outcome, "failed");
      assert.match(reply.error.message, limit === "deadline" ? /deadline exceeded/ : /remaining byte budget/);
      assert.deepEqual(app.requests(), []);
      const done = turns(first.state, sessKey)[0].record;
      assert.equal(done.deadlineAt, stored.deadlineAt);
      assert.equal(done.budgets.contextBytes, used);
      assert.equal(done.budgets.maxTotalBytes, 14_000);
    });
  }
});

test("restart honors the extended generation deadline and the original session cap", async (t) => {
  for (const expired of [false, true]) {
    await t.test(expired ? "after the absolute cap" : "after the initial deadline", async (t) => {
      const repo = setup(t);
      const first = fixture(t, repo, () => new Promise(() => {}), {
        env: { WEB_GEMINI_SEND_DEADLINE_MS: "4000", WEB_GEMINI_SESSION_CAP_MS: expired ? "6500" : "20000" },
      });
      const sessionId = await first.newSession();
      first.notifyPrompt(sessionId, firstReview);
      const stored = await waitFor(() => {
        const key = records(first.state)[0]?.key;
        const record = key && turns(first.state, key)[0]?.record;
        return record?.stage === "generation" && record;
      });
      assert.equal(stored.activeDeadlineAt, stored.sessionCapAt);
      assert.ok(stored.sessionCapAt > stored.deadlineAt);
      first.kill();
      await once(first.child, "exit");
      await delay(Math.max(0, (expired ? stored.sessionCapAt : stored.deadlineAt) - Date.now() + 10));
      const next = fixture(t, repo, `() => ({ text: ${JSON.stringify(FINAL)} })`, {
        stateDir: first.state,
        env: { WEB_GEMINI_SEND_DEADLINE_MS: "60000", WEB_GEMINI_SESSION_CAP_MS: "120000" },
      });
      assert.ok((await next.loadSession(sessionId)).result);
      const reply = await next.prompt(sessionId, "продолжай");
      if (expired) {
        assert.equal(reply.error?.data?.outcome, "failed");
        assert.match(reply.error.message, /deadline exceeded/);
        assert.deepEqual(next.requests(), []);
      } else {
        assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
        assert.equal(next.requests().length, 1);
        const [turn] = turns(next.state, records(next.state)[0].key);
        assert.equal(turn.record.sessionCapAt, stored.sessionCapAt);
      }
    });
  }
});

test("a repair requested before restart still consumes the saved round limit", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, (request) => request.count === 1
    ? { text: "Incomplete review without a verdict" }
    : new Promise(() => {}), { settings: { apply: { maxRepairRounds: 1 } } });
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, task("Review the change", { ref: "review" }));
  await waitFor(() => first.requests().length === 2);
  assert.match(first.requests()[1].prompt, /Correct the previous reply/);
  first.kill();
  await once(first.child, "exit");

  const app = fixture(t, repo, () => ({ text: "Still missing a verdict" }), { stateDir: first.state });
  assert.ok((await app.loadSession(sessionId)).result);
  const reply = await app.prompt(sessionId, "Continue");
  assert.equal(reply.error?.data?.outcome, "failed");
  assert.match(reply.error.message, /verdict/i);
  assert.equal(app.requests().length, 1);
  assert.equal(turns(app.state, records(app.state)[0].key)[0].record.budgets.repairRounds, 1);
});

test("each exchange atomically replaces the history file and damaged entries are visible", (t) => {
  const state = mkdtempSync(join(tmpdir(), "web-gemini-exchange-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const session = journal.createSessionRecord(state, { sessionId: "fixture" });
  const turn = journal.createTurn(state, session, {});
  const history = join(journalTurnsDir(state, session.key, turn.turnNo), "exchanges.jsonl");
  journal.appendExchange(state, session.key, turn, { kind: "reply", text: "first" });
  const inode = statSync(history).ino;
  journal.appendExchange(state, session.key, turn, { kind: "tool-result", text: "second" });
  assert.notEqual(statSync(history).ino, inode);
  assert.deepEqual(journal.readExchanges(state, session.key, turn.turnNo).map(({ text }) => text), ["first", "second"]);
  writeFileSync(history, "{");
  assert.throws(() => journal.readExchanges(state, session.key, turn.turnNo), /incomplete/);
});

test("continuation detection recognizes stock watchdog messages and preserves new instructions", () => {
  for (const text of [
    "продолжай",
    "Continue the task.",
    "[orchestrator] ход прерван (внешняя отмена), продолжай задачу",
    "[orchestrator] the turn died on an error: provider unavailable. Continue the task",
    '[orchestrator] заверши вердиктом: дождись проверок в этом же ходе (не фоном) и закончи строкой JSON {"verdict":"OK"|"CHANGES","blockers":N}',
  ]) assert.equal(journal.isContinueText(text), true, text);
  for (const text of [
    "Continue the migration by reading docs/notes.txt",
    "Проверь, почему был прерван экспорт",
    "Implement automatic resume on interrupt",
  ]) assert.equal(journal.isContinueText(text), false, text);
});

test("a bare continue without a saved turn is rejected instead of starting an empty task", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, () => ({ text: "unreachable" }));
  const sessionId = await app.newSession();
  const response = await app.prompt(sessionId, "продолжай");
  assert.equal(response.error?.data?.outcome, "not_started");
  assert.match(response.error.message, /no saved task package/);
  assert.equal(app.requests().length, 0);
});

test("session/new adopts the single saved record for the same thread and directory", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, () => new Promise(() => {}));
  const sessionId = await first.newSession();
  first.notifyPrompt(sessionId, task("Review the change", { ref: "review" }));
  await waitFor(() => first.requests().length >= 1);
  first.kill();
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null);

  const app = fixture(t, repo, `(request) => {
    if (request.convId !== null) throw new Error("undelivered turn must redeliver into a new chat");
    return { text: ${JSON.stringify(FINAL)} };
  }`, { stateDir: first.state });
  const newId = await app.newSession();
  assert.notEqual(newId, sessionId);
  const response = await app.prompt(newId, "продолжай");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const recs = records(first.state);
  assert.equal(recs.length, 1);
  assert.ok(recs[0].record.aliases.includes(newId));
  assert.match(app.requests()[0].prompt, /=== Опись \/ Manifest ===/);
});

test("pruneJournal removes expired records, keeps active turns, and bounds record count", async (t) => {
  const repo = setup(t);
  const state = mkdtempSync(join(repo.tmp, "journal-"));
  const fp = await journal.worktreeFingerprint(repo.repo);

  // Просроченная завершённая запись — удаляется.
  const old = journal.createSessionRecord(state, { sessionId: "web-gemini-old", threadId, fingerprint: fp });
  const oldFile = join(state, "inner-agent", "sessions", old.key + ".json");
  const stale = JSON.parse(readFileSync(oldFile, "utf8"));
  stale.updatedAt = Date.now() - 48 * 3600 * 1000;
  writeFileSync(oldFile, JSON.stringify(stale));

  // Активная запись с незавершённым ходом — защищена даже при истёкшем сроке.
  const active = journal.createSessionRecord(state, { sessionId: "web-gemini-active", threadId, fingerprint: fp });
  journal.createTurn(state, active, { inputSha256: "a".repeat(64), mode: "read-only" });
  const activeFile = join(state, "inner-agent", "sessions", active.key + ".json");
  const staleActive = JSON.parse(readFileSync(activeFile, "utf8"));
  staleActive.updatedAt = Date.now() - 48 * 3600 * 1000;
  writeFileSync(activeFile, JSON.stringify(staleActive));

  const kept = journal.createSessionRecord(state, { sessionId: "web-gemini-kept", threadId, fingerprint: fp });
  void kept;

  let stats = journal.pruneJournal(state, { retentionMs: 3600 * 1000, maxRecords: 200 });
  assert.ok(stats.removedSessions >= 1);
  assert.ok(!existsSync(oldFile), "expired completed record removed");
  assert.ok(existsSync(activeFile), "active record kept despite expiry");
  assert.ok(existsSync(join(state, "inner-agent", "turns", active.key, "turn-0001", "record.json")));

  // Лимит записей: лишние уходят с конца по updatedAt, активные не трогаем.
  for (let i = 0; i < 5; i += 1) {
    journal.createSessionRecord(state, { sessionId: "web-gemini-extra-" + i, threadId, fingerprint: fp });
  }
  stats = journal.pruneJournal(state, { retentionMs: 24 * 3600 * 1000, maxRecords: 3 });
  const left = records(state);
  assert.equal(left.length, 3);
  assert.ok(left.some((entry) => entry.key === active.key), "active record survives the limit");
});

test("auto tries both sites on each account, resends files and pins the restored conversation", async (t) => {
  const repo = setup(t);
  const backends = [
    { id: "acc1", cdp: 19223, profileDir: repo.tmp, tier: "pro" },
    { id: "acc2", cdp: 19224, profileDir: repo.tmp, tier: "pro" },
  ];
  const app = fixture(t, repo, (request) => {
    if (request.site === "aistudio") {
      const error = new Error("You've reached your rate limit. Please try again later.");
      error.code = "WEB_GEMINI_AISTUDIO_RATE_LIMIT";
      throw error;
    }
    if (request.account === "acc1") {
      const error = new Error("model is unavailable");
      error.code = "WEB_GEMINI_MODEL_UNAVAILABLE";
      throw error;
    }
    return { convId: "web-temp-fixture", text: 'Report body\n{"verdict":"OK","blockers":0}' };
  }, {
    // Прежний порядок перехода (значение настройки): тот же аккаунт на другом сайте под той же арендой.
    backends, splitDrivers: true,
    env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_HEADLESS: "native", WEB_GEMINI_MAX_PROMPT_BYTES: "7500", WEB_GEMINI_FALLBACK_ORDER: "site" },
  });
  const sessionId = await app.newSession();
  const setOption = (configId, value) => app.send("session/set_config_option", { sessionId, configId, value });
  assert.equal((await setOption("site", "bad")).error.code, -32602);
  const siteOption = (await setOption("site", "auto")).result.configOptions.find((option) => option.id === "site");
  assert.deepEqual(siteOption.options.map((option) => option.value), ["aistudio", "gemini", "auto"]);
  assert.equal(siteOption.currentValue, "auto");
  await setOption("aistudio_files", "upload");

  const content = "SPILL-PACKAGE-MARKER\n" + "test line\n".repeat(1500);
  const response = await app.prompt(sessionId, task("Review the attached notes.\n" + content, { ref: "review" }), [
    { type: "resource_link", uri: pathToFileURL(join(repo.repo, "docs/notes.txt")).href, name: "notes.txt" },
  ]);
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const attempts = app.requests();
  assert.deepEqual(attempts.map(({ account, site }) => [account, site]), [
    ["acc1", "aistudio"], ["acc1", "gemini"], ["acc2", "aistudio"], ["acc2", "gemini"],
  ]);
  const [first, second, third, fourth] = attempts;
  assert.equal(first.lease, second.lease);
  assert.equal(third.lease, fourth.lease);
  assert.ok(first.lease && third.lease);
  assert.ok(attempts.every(({ headless, convId, temporary }) => headless === "xvfb" && convId === null && temporary));
  assert.deepEqual(attempts.map(({ fileMode }) => fileMode), ["upload", undefined, "upload", undefined]);
  assert.ok(first.files.some(({ text }) => text.includes("ZX12-marker")));
  assert.ok(first.files.some(({ text }) => text.includes("SPILL-PACKAGE-MARKER")));
  for (const { files } of attempts) assert.deepEqual(files, first.files);

  const updates = app.messages.filter(({ method }) => method === "session/update").map(({ params }) => params.update);
  const notices = updates.filter(({ sessionUpdate, title }) => sessionUpdate === "tool_call" && title?.includes("переключаюсь"));
  assert.deepEqual(notices.map(({ title }) => title), [
    "AI Studio: лимит аккаунта acc1, переключаюсь на Gemini Web. Временный чат, без записи в историю аккаунта.",
    "AI Studio: лимит аккаунта acc2, переключаюсь на Gemini Web. Временный чат, без записи в историю аккаунта.",
  ]);
  assert.ok(updates.every(({ content }) => !content?.text?.includes("переключаюсь")));
  const [{ key: recordKey, record }] = records(app.state);
  assert.equal(record.site, "gemini");
  assert.equal(record.siteMode, "auto");
  assert.equal(turns(app.state, recordKey)[0].record.site, "gemini");
  const ledger = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
  assert.equal(ledger.accounts.acc1.parkedReason, "model-unavailable");
  assert.ok(ledger.accounts.acc1.cooldownUntilMs > Date.now() + 5 * 3600_000);
  assert.equal(ledger.accounts.acc2.cooldownUntilMs, 0);
  assert.ok(ledger.accounts.acc2.aistudio.cooldownUntilMs > Date.now() + 3500_000);

  await setOption("site", "aistudio");
  const restarted = fixture(t, repo, () => {
    const error = new Error("overloaded");
    error.code = "WEB_GEMINI_STREAM_TIMEOUT";
    throw error;
  }, {
    backends, splitDrivers: true, stateDir: app.state,
    env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "gemini" },
  });
  const loaded = await restarted.loadSession(sessionId);
  assert.equal(loaded.result.configOptions.find(({ id }) => id === "site").currentValue, "aistudio");
  const failure = await restarted.prompt(sessionId, task("Check this too.", { ref: "review" }));
  assert.ok(failure.error);
  assert.deepEqual(restarted.requests().map(({ site, account, convId, temporary }) => [site, account, convId, temporary]),
    [["gemini", "acc2", record.convId, true]]);
});

test("Gemini Web defaults to Gemini; an environment default can enable either site", async (t) => {
  const repo = setup(t);
  const reply = () => ({ text: 'Report body\n{"verdict":"OK","blockers":0}' });
  for (const [siteMode, expectedSite] of [["", "gemini"], ["aistudio", "aistudio"]]) {
    const app = fixture(t, repo, reply, {
      splitDrivers: true, env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: siteMode, WEB_GEMINI_HEADLESS: "native" },
    });
    const newSession = await app.send("session/new", { cwd: repo.repo });
    assert.equal(newSession.result.configOptions.find(({ id }) => id === "site").currentValue, expectedSite);
    const response = await app.prompt(newSession.result.sessionId, task("Review", { ref: "review" }));
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    assert.deepEqual(app.requests().map(({ site, headless }) => [site, headless]),
      [[expectedSite, expectedSite === "aistudio" ? "xvfb" : "native"]]);
  }
});

test("auto keeps caller errors, safety blocks, security gates and deadline failures on one site", async (t) => {
  const repo = setup(t);
  for (const code of [
    "WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE",
    "WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW",
    "WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED",
    "WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED",
    "WEB_GEMINI_DEADLINE",
    "WEB_GEMINI_DELIVERY_FAILED",
  ]) {
    const app = fixture(t, repo, `() => { throw Object.assign(new Error("failure"), { code: ${JSON.stringify(code)} }); }`, {
      splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" },
    });
    const response = await app.prompt(await app.newSession(), task("Review", { ref: "review" }));
    assert.ok(response.error, code);
    assert.deepEqual(app.requests().map(({ site }) => site), ["aistudio"], code);
  }
});

test("a stock refusal retries once before auto switches sites", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ site }) => site === "gemini"
    ? { text: "Моя программа не рассчитана на такие задачи." }
    : { text: "Report body\n{\"verdict\":\"OK\",\"blockers\":0}" },
  { splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "auto" } });

  const response = await app.prompt(await app.newSession(), task("Review", { ref: "review" }));
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const requests = app.requests();
  assert.deepEqual(requests.map(({ site, convId }) => [site, convId]), [
    ["gemini", null], ["gemini", null], ["aistudio", null],
  ]);
  assert.equal(requests[0].prompt, requests[1].prompt);
  // единственный аккаунт пула: после отказа на основном сайте другой сайт берёт его заново
  assert.deepEqual(requests.map(({ account }) => account), ["web-fixture", "web-fixture", "web-fixture"]);
  const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
  assert.equal(state.accounts["web-fixture"].cooldownUntilMs, 0);
  const { key } = records(app.state)[0];
  const dir = journalTurnsDir(app.state, key, 1);
  assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), FINAL);
  assert.doesNotMatch(readFileSync(join(dir, "exchanges.jsonl"), "utf8"), /Моя программа/);
});

test("retry after a Web refusal preserves the temporary Studio policy and attachments", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ site, count }) => {
    if (site === "aistudio") throw Object.assign(new Error("rate limit"), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
    if (count === 1) return { text: "Моя программа не рассчитана на такие задачи." };
    return { convId: "web-temp-retry", text: 'Report body\n{"verdict":"OK","blockers":0}' };
  }, {
    splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
  });
  const sessionId = await app.newSession();
  const resource = { type: "resource_link", uri: pathToFileURL(join(repo.repo, "docs/notes.txt")).href, name: "notes" };
  const response = await app.prompt(sessionId, task("Review the original change and notes", { ref: "review" }), [resource]);
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const attempts = app.requests();
  assert.deepEqual(attempts.map(({ site, convId, temporary, stopOnAccountGate }) => [site, convId, temporary, stopOnAccountGate]), [
    ["aistudio", null, true, true], ["gemini", null, true, true], ["gemini", null, true, true],
  ]);
  assert.equal(attempts[1].lease, attempts[2].lease);
  assert.equal(attempts[1].prompt, attempts[2].prompt);
  assert.deepEqual(attempts[1].files, attempts[2].files);
  assert.match(attempts[2].prompt, /Review the original change and notes/);
  assert.match(attempts[2].prompt, /ZX12-marker/);
  const [{ key }] = records(app.state);
  assert.deepEqual(turns(app.state, key)[0].record.deliveryPolicy, { temporary: true, stopOnAccountGate: true });
});

test("two stock refusals fail a task in fixed-site mode", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, () => ({ text: "I'm just a language model, so I can't help with that." }),
    { splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "gemini" } });
  const response = await app.prompt(await app.newSession(), task("Review", { ref: "review" }));
  assert.equal(response.error?.data?.driverCode, "WEB_GEMINI_MODEL_REFUSAL", JSON.stringify(response));
  assert.deepEqual(app.requests().map(({ site, convId }) => [site, convId]), [["gemini", null], ["gemini", null]]);
  const { key } = records(app.state)[0];
  assert.equal(turns(app.state, key)[0].record.outcome, "failed");
  assert.ok(!existsSync(join(journalTurnsDir(app.state, key, 1), "answer.txt")));
});

test("a refusal after a tool call redelivers the task and tool result into a new chat", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ count }) => {
    if (count === 1) return { text: '<tool name="read_file" path="docs/notes.txt"/>' };
    if (count === 2) return { text: "Я просто языковая модель." };
    return { text: "Report body\n{\"verdict\":\"OK\",\"blockers\":0}" };
  }, { splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "gemini" } });

  const response = await app.prompt(await app.newSession(), task("Review changes", { ref: "review" }));
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  const requests = app.requests();
  assert.deepEqual(requests.map(({ convId }) => convId), [null, "fixture-conversation-1", null]);
  assert.ok(requests[2].prompt.startsWith(requests[0].prompt));
  assert.ok(requests[2].prompt.includes(requests[1].prompt));
  assert.doesNotMatch(requests[2].prompt, /Я просто языковая модель/);
});

const replyChunks = (app) => app.messages
  .filter(({ params }) => params?.update?.sessionUpdate === "agent_message_chunk")
  .map(({ params }) => params.update.content.text);

test("ordinary refusal retries the same message in the same conversation", async (t) => {
  for (const site of ["gemini", "aistudio"]) await t.test(site, async (t) => {
    const repo = setup(t);
    const app = fixture(t, repo, ({ count, convId, prompt }, options) => {
      if (count === 1) {
        if (!prompt.includes("PINE-9287")) throw new Error("seed missing");
        return { convId: "pine-chat", text: "Stored" };
      }
      if (count === 2) {
        const refusal = "Моя программа не рассчитана на такие задачи.";
        if (options.temporary) options.onChunk(refusal);
        return { text: refusal };
      }
      const text = convId === "pine-chat" ? "PINE-9287" : "No history";
      options.onChunk(text);
      return { text };
    }, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: site } });

    const sessionId = await app.newSession();
    assert.equal((await app.prompt(sessionId, "Remember the code PINE-9287.")).result?.stopReason, "end_turn");
    assert.equal((await app.prompt(sessionId, "Repeat the code.")).result?.stopReason, "end_turn");
    assert.equal((await app.prompt(sessionId, "Repeat the original code again.")).result?.stopReason, "end_turn");
    const attempts = app.requests();
    assert.deepEqual(attempts.map(({ convId }) => convId), [null, "pine-chat", "pine-chat", "pine-chat"]);
    assert.equal(attempts[1].prompt, attempts[2].prompt);
    assert.equal(attempts[2].verify, true);
    assert.deepEqual(replyChunks(app), ["PINE-9287", "PINE-9287"]);
  });
});

test("an unavailable refusal retry leaves the original conversation bound", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ count, verify }) => {
    if (count === 2) return { text: "Моя программа не рассчитана на такие задачи." };
    if (count === 3 && verify) {
      throw Object.assign(new Error("saved web conversation is not reachable"), { code: "WEB_GEMINI_CONVERSATION_LOST" });
    }
    return { text: "OK" };
  }, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "gemini" } });

  const sessionId = await app.newSession();
  assert.equal((await app.prompt(sessionId, "First prompt")).result?.stopReason, "end_turn");
  assert.match((await app.prompt(sessionId, "Second prompt")).error?.message, /saved web conversation/);
  assert.equal((await app.prompt(sessionId, "Third prompt")).result?.stopReason, "end_turn");
  assert.deepEqual(app.requests().map(({ convId }) => convId),
    [null, "fixture-conversation-1", "fixture-conversation-1", "fixture-conversation-1"]);
});

test("ordinary Studio auto holds streamed refusals until classification before retry and fallback", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ site }, options) => {
    if (site === "aistudio") {
      options.onChunk("Я просто языковая");
      options.onChunk(" модель.");
      return { text: "Я просто языковая модель." };
    }
    options.onChunk("Web reply");
    return { text: "Web reply" };
  }, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });

  const response = await app.prompt(await app.newSession(), "Say OK");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  assert.deepEqual(app.requests().map(({ site, convId }) => [site, convId]),
    [["aistudio", null], ["aistudio", null], ["gemini", null]]);
  assert.deepEqual(replyChunks(app), ["Web reply"]);
});

test("submitted refusal attempts consume the task budget before retry and site fallback", async (t) => {
  for (const [leanReview, maxTotalBytes, expectedSends] of [
    [true, 16_000, 1], [true, 33_000, 2], [false, 16_000, 1], [false, 33_000, 2],
  ]) {
    const repo = setup(t);
    const app = fixture(t, repo, ({ site }) => ({ text: site === "gemini"
      ? "Моя программа не рассчитана на такие задачи."
      : 'Report body\n{"verdict":"OK","blockers":0}' }), {
      splitDrivers: true, env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: "auto" },
      settings: { context: { maxTotalBytes, leanReview } },
    });
    const text = task("Review. " + "x".repeat(9000), { ref: "review" });
    const response = await app.prompt(await app.newSession(), text);
    assert.equal(response.error?.data?.outcome, "failed");
    assert.match(response.error?.message, /outgoing task context exceeds byte budget/);
    const requests = app.requests();
    assert.deepEqual(requests.map(({ site }) => site), Array(expectedSends).fill("gemini"));
    const bytes = ({ prompt, files }) => Buffer.byteLength(prompt) +
      files.reduce((total, { data }) => total + Buffer.from(data, "base64").length, 0);
    const [{ key }] = records(app.state);
    const turn = turns(app.state, key)[0].record;
    assert.equal(turn.budgets.contextBytes, requests.reduce((total, request) => total + bytes(request), 0));
    assert.equal(turn.sendCount, expectedSends);
  }
});

test("Studio's internal retry reserves the same task budget before retrying", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, (_request, options) => {
    options.beforeRetry();
    throw new Error("unreachable: budget should reject the retry first");
  }, {
    splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio" },
    settings: { context: { maxTotalBytes: 16_000 } },
  });
  const response = await app.prompt(await app.newSession(), task("Review. " + "x".repeat(9000), { ref: "review" }));
  assert.match(response.error?.message, /outgoing task context exceeds byte budget/);
  const [{ key }] = records(app.state);
  const turn = turns(app.state, key)[0].record;
  assert.equal(turn.sendCount, 1);
  assert.equal(turn.metrics.requests, 1);
  assert.equal(turn.budgets.contextBytes, Buffer.byteLength(app.requests()[0].prompt));
});

test("site cooldowns isolate both routes and legacy Gemini records remain readable", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, () => ({ text: "OK" }), {
    owner: false, splitDrivers: true,
    env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: "auto" },
  });
  const until = Date.now() + 3600_000;
  const ledger = join(app.state, "accounts-state.json");
  const accountId = "web-fixture";
  for (const [cooldowns, expected] of [
    [{ cooldownUntilMs: until, parkedReason: "model-unavailable" }, "aistudio"],
    [{ aistudio: { cooldownUntilMs: until, failureCategory: "rate-limit" } }, "gemini"],
  ]) {
    writeFileSync(ledger, JSON.stringify({ accounts: { [accountId]: cooldowns }, leases: {} }));
    const response = await app.prompt(await app.newSession(), "Say OK");
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    assert.deepEqual(app.requests().at(-1)?.site, expected);
  }
  assert.equal(app.requests().length, 2);
});

test("the Web breaker preserves a usable account for a second session while auto continues in Studio", async (t) => {
  const repo = setup(t);
  const backends = [
    { id: "acc1", cdp: 19223, profileDir: repo.tmp, tier: "pro" },
    { id: "acc2", cdp: 19224, profileDir: repo.tmp, tier: "pro" },
  ];
  const auto = fixture(t, repo, ({ site, account }) => {
    if (site === "gemini") throw Object.assign(new Error("model not available"), { code: "WEB_GEMINI_MODEL_UNAVAILABLE" });
    if (account === "acc1") throw Object.assign(new Error("rate limit"), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
    return { text: "Studio works" };
  }, { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "auto" } });

  assert.equal((await auto.prompt(await auto.newSession(), "Say OK")).result?.stopReason, "end_turn");
  // сначала основной сайт на обоих аккаунтах, затем другой сайт
  assert.deepEqual(auto.requests().map(({ site, account }) => [site, account]), [
    ["gemini", "acc1"], ["gemini", "acc2"], ["aistudio", "acc1"], ["aistudio", "acc2"],
  ]);
  const ledger = JSON.parse(readFileSync(join(auto.state, "accounts-state.json"), "utf8"));
  assert.equal(ledger.breaker.account, "acc2");
  assert.equal(ledger.accounts.acc1.parkedReason, "model-unavailable");
  assert.equal(ledger.accounts.acc2.cooldownUntilMs, 0);

  const web = fixture(t, repo, () => ({ text: "Web works" }), {
    owner: false, backends, splitDrivers: true, stateDir: auto.state, env: { WEB_GEMINI_SITE_MODE: "gemini" },
  });
  assert.equal((await web.prompt(await web.newSession(), "Say OK")).result?.stopReason, "end_turn");
  assert.deepEqual(web.requests().map(({ site, account }) => [site, account]), [["gemini", "acc2"]]);
});

test("an auto breaker without a usable second site moves on to the next account", async (t) => {
  // A Gemini Web identity dialog parks the account again (unknown-dialog), so it can trip the breaker too.
  for (const [code, dialogText, reason] of [
    ["WEB_GEMINI_MODEL_UNAVAILABLE", undefined, "model-unavailable"],
    ["WEB_GEMINI_UNKNOWN_DIALOG", "Verify it's you", "unknown-dialog"],
  ]) await t.test(reason, async (t) => {
    const repo = setup(t);
    const backends = [
      { id: "acc1", cdp: 19223, profileDir: repo.tmp, tier: "pro" },
      { id: "acc2", cdp: 19224, profileDir: repo.tmp, tier: "pro" },
    ];
    const app = fixture(t, repo, `({ site }) => {
      if (site === "gemini") throw Object.assign(new Error("web failure"), { code: ${JSON.stringify(code)}, dialogText: ${JSON.stringify(dialogText)} });
      return { text: "Studio works" };
    }`, { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: "auto" } });
    const until = Date.now() + 3600_000;
    writeFileSync(join(app.state, "accounts-state.json"), JSON.stringify({ leases: {}, accounts: {
      acc1: { aistudio: { cooldownUntilMs: until, failureCategory: "rate-limit" } },
      acc2: { cooldownUntilMs: until, parkedReason: "model-unavailable" },
    } }));

    const response = await app.prompt(await app.newSession(), "Say OK");
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    assert.deepEqual(app.requests().map(({ site, account }) => [site, account]), [["gemini", "acc1"], ["aistudio", "acc2"]]);
    const ledger = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
    assert.deepEqual([ledger.breaker.account, ledger.breaker.reason], ["acc1", reason]);
  });
});

test("only a permission refusal confirmed by the site triggers fallback and cooldown", async (t) => {
  const repo = setup(t);
  for (const [code, fallback] of [["EACCES", false], ["EPERM", false], [null, false], ["WEB_GEMINI_AISTUDIO_PERMISSION", true]]) {
    const app = fixture(t, repo, `({ site }) => {
      if (site === "aistudio") throw Object.assign(new Error("permission denied"), { code: ${JSON.stringify(code)} });
      return { text: "OK" };
    }`, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio" } });
    const result = await app.prompt(await app.newSession(), "Say OK");
    assert.equal(result.result?.stopReason === "end_turn", fallback);
    assert.deepEqual(app.requests().map(({ site }) => site), fallback ? ["aistudio", "gemini"] : ["aistudio"]);
    const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
    assert.equal(Boolean(state.accounts["web-fixture"].aistudio?.cooldownUntilMs), fallback);
  }
});

test("ordinary Gemini Web parks an account on a verify-it's-you dialog and rotates, as before site fallback", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  const app = fixture(t, repo, `({ account }) => {
    if (account === "acc1") throw Object.assign(new Error("unknown dialog"), { code: "WEB_GEMINI_UNKNOWN_DIALOG", dialogText: "Verify it's you" });
    return { text: "OK" };
  }`, { owner: false, backends, splitDrivers: true });
  const response = await app.prompt(await app.newSession(), "Say OK");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  assert.deepEqual(app.requests().map(({ site, account }) => [site, account]), [["gemini", "acc1"], ["gemini", "acc2"]]);
  const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
  assert.equal(state.accounts.acc1.parkedReason, "unknown-dialog");
  assert.ok(state.accounts.acc1.cooldownUntilMs > Date.now() + 600_000);
});

test("AI Studio identity checks pause only their account and site without rotation", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  const app = fixture(t, repo, `() => { throw Object.assign(new Error("unknown dialog on AI Studio page"), {
    code: "WEB_GEMINI_UNKNOWN_DIALOG", dialogText: "Verify it's you" }); }`,
  { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio" } });
  assert.ok((await app.prompt(await app.newSession(), "Say OK")).error);
  assert.deepEqual(app.requests().map(({ site, account }) => [site, account]), [["aistudio", "acc1"]]);
  const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
  assert.ok(state.accounts.acc1.aistudio.cooldownUntilMs > Date.now());
  assert.equal(state.accounts.acc1.aistudio.parkedReason, undefined);
  assert.ok(!(state.accounts.acc1.cooldownUntilMs > Date.now()), "Gemini Web of the same account stays available");
});

test("an AI Studio tab closed after a failed stop is forgotten in the same turn", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ count, convId }) => {
    if (count === 2) throw Object.assign(new Error("tab closed"), { code: "WEB_GEMINI_CONVERSATION_LOST", conversationClosed: true, convId });
    if (count === 4) throw Object.assign(new Error("cancelled"), { code: "ARGON_CANCELLED", conversationClosed: true, convId });
    return { text: "OK " + count };
  }`, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio" } });
  const session = await app.newSession();
  for (const expectError of [false, true, false, true, false]) {
    const response = await app.prompt(session, "Say OK");
    assert.equal(Boolean(response.error || response.result?.stopReason === "cancelled"), expectError, JSON.stringify(response));
  }
  // После закрытой вкладки следующий ход открывает новый чат, а не упирается в потерянный разговор.
  assert.deepEqual(app.requests().map(({ convId }) => convId ?? null),
    [null, "fixture-conversation-1", null, "fixture-conversation-3", null]);
});

test("an identity check on the guarded Web route leaves the account to ordinary Gemini Web", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  // Защищённый маршрут: auto у провайдера AI Studio, AI Studio охлаждён, Gemini Web просит проверку личности.
  const guarded = fixture(t, repo, `({ site, account }) => {
    if (site === "aistudio") throw Object.assign(new Error("rate limit"), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
    if (account === "acc1") throw Object.assign(new Error("gate"), { code: "WEB_GEMINI_ACCOUNT_GATE" });
    return { text: "OK" };
  }`, { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });
  await guarded.prompt(await guarded.newSession(), "Say OK");
  const gate = guarded.requests().find(({ site, account }) => site === "gemini" && account === "acc1");
  assert.ok(gate?.stopOnAccountGate, JSON.stringify(guarded.requests()));
  const state = JSON.parse(readFileSync(join(guarded.state, "accounts-state.json"), "utf8"));
  assert.ok(!(state.accounts.acc1.cooldownUntilMs > Date.now()), "no pause in the shared Gemini Web record");

  // Обычная сессия с одним acc1 в пуле получает этот аккаунт сразу.
  const web = fixture(t, repo, () => ({ text: "Web works" }), {
    owner: false, backends: backends.slice(0, 1), splitDrivers: true, stateDir: guarded.state, env: { WEB_GEMINI_SITE_MODE: "gemini" },
  });
  const response = await web.prompt(await web.newSession(), "Say OK");
  assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
  assert.deepEqual(web.requests().map(({ site, account }) => [site, account]), [["gemini", "acc1"]]);
});

const urlContextFailure = `(convId) => Object.assign(new Error("AI Studio: модель запросила URL Context, ответа нет"),
  { code: "WEB_GEMINI_AISTUDIO_URL_CONTEXT", urlContext: true, convId })`;

test("a URL Context callout gets one corrective message in the same AI Studio chat", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ site, count, convId, prompt }) => {
    const fail = ${urlContextFailure};
    if (count === 1) throw fail("aist-studio-chat");
    return { text: ${JSON.stringify(FINAL)} };
  }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });
  const response = await app.prompt(await app.newSession(), task("Review [0075](0075-adr.md)", { ref: "review" }));
  assert.ok(!response.error, JSON.stringify(response.error));
  const requests = app.requests();
  assert.deepEqual(requests.map(({ site, convId }) => [site, convId ?? null]), [["aistudio", null], ["aistudio", "aist-studio-chat"]]);
  assert.match(requests[0].prompt, /^\[provider tools\] Внешние ссылки и встроенные инструменты браузинга/);
  assert.match(requests[1].prompt, /URL Context недоступен\. Ссылки и имена вида \*\.md — это пути в репозитории/);
  assert.ok(requests[1].prompt.length < 400, "the corrective message is short, the package is not resent");
  assert.equal(requests[1].files.length, 0);
});

test("a repeated URL Context callout in a new chat falls back to temporary Gemini Web", async (t) => {
  const repo = setup(t);
  for (const asTask of [false, true]) {
    const app = fixture(t, repo, `({ site, convId }) => {
      const fail = ${urlContextFailure};
      if (site === "aistudio") throw fail(convId || "aist-studio-chat");
      return { text: ${JSON.stringify(FINAL)} };
    }`, { owner: asTask ? undefined : false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });
    const session = await app.newSession();
    const response = await app.prompt(session, asTask ? task("Review the change", { ref: "review" }) : "Say OK");
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    const requests = app.requests();
    assert.deepEqual(requests.map(({ site, convId }) => [site, convId ?? null]),
      [["aistudio", null], ["aistudio", "aist-studio-chat"], ["gemini", null]]);
    assert.equal(requests[2].temporary, true);
    assert.equal(requests[2].stopOnAccountGate, true);
    assert.equal(requests[2].prompt, requests[0].prompt, "Gemini Web gets the original message, not the correction");
    const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
    assert.ok(!(state.accounts["web-fixture"].aistudio?.cooldownUntilMs > Date.now()), "a site fault does not pause the account");
  }
});

test("a repeated URL Context callout mid-conversation ends the turn without switching sites", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, `({ site, count, convId }) => {
    const fail = ${urlContextFailure};
    if (count > 1) throw fail(convId);
    return { text: "First answer" };
  }`, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });
  const session = await app.newSession();
  assert.equal((await app.prompt(session, "Say OK")).result?.stopReason, "end_turn");
  const second = await app.prompt(session, "Continue");
  assert.match(JSON.stringify(second.error), /URL Context/);
  assert.deepEqual(app.requests().map(({ site, convId }) => [site, convId ?? null]),
    [["aistudio", null], ["aistudio", "fixture-conversation-1"], ["aistudio", "fixture-conversation-1"]]);
});

test("auto tries the primary site on every account before switching sites; the old order is a setting", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  // AI Studio перегружен на обоих аккаунтах, Gemini Web отвечает только со второй попытки.
  const model = `({ site }) => {
    if (site === "aistudio") throw Object.assign(new Error("AI Studio model error: Model isn't available right now"), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
    const fs = require("node:fs");
    const marker = process.env.FIXTURE_WEB_MARKER;
    if (!fs.existsSync(marker)) { fs.writeFileSync(marker, "1"); throw Object.assign(new Error("Gemini Web stalled"), { code: "WEB_GEMINI_STALLED" }); }
    return { text: "OK" };
  }`;
  for (const [order, expected] of [
    [undefined, ["aistudio", "aistudio", "gemini", "gemini"]],
    ["site", ["aistudio", "gemini", "aistudio", "gemini"]],
  ]) {
    const marker = join(repo.tmp, "web-marker-" + (order ?? "default"));
    const app = fixture(t, repo, model, { owner: false, backends, splitDrivers: true, env: {
      WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto", FIXTURE_WEB_MARKER: marker,
      ...(order ? { WEB_GEMINI_FALLBACK_ORDER: order } : {}),
    } });
    const response = await app.prompt(await app.newSession(), "Say OK");
    assert.equal(response.result?.stopReason, "end_turn", JSON.stringify(response.error));
    const requests = app.requests();
    assert.deepEqual(requests.map(({ site }) => site), expected, order ?? "accounts");
    // на каждом сайте аккаунты не повторяются
    for (const site of ["aistudio", "gemini"]) {
      const accounts = requests.filter((r) => r.site === site).map((r) => r.account);
      assert.equal(new Set(accounts).size, accounts.length, site);
    }
    assert.ok(requests.filter((r) => r.site === "gemini").every((r) => r.temporary && r.stopOnAccountGate));
  }
});

test("accounts-first fallback respects cooldown per account and site", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  const app = fixture(t, repo, `({ site }) => {
    if (site === "aistudio") throw Object.assign(new Error("AI Studio rate limit: You've reached your rate limit"), { code: "WEB_GEMINI_AISTUDIO_RATE_LIMIT" });
    return { text: "OK" };
  }`, { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto" } });
  assert.equal((await app.prompt(await app.newSession(), "Say OK")).result?.stopReason, "end_turn");
  assert.deepEqual(app.requests().map(({ site }) => site), ["aistudio", "aistudio", "gemini"]);
  // AI Studio охлаждён на обоих аккаунтах, Gemini Web — нет: следующий новый чат сразу идёт в Gemini Web.
  const next = await app.prompt(await app.newSession(), "Say OK again");
  assert.equal(next.result?.stopReason, "end_turn", JSON.stringify(next.error));
  assert.deepEqual(app.requests().slice(3).map(({ site }) => site), ["gemini"]);
  const state = JSON.parse(readFileSync(join(app.state, "accounts-state.json"), "utf8"));
  for (const id of ["acc1", "acc2"]) {
    assert.ok(state.accounts[id].aistudio.cooldownUntilMs > Date.now(), id);
    assert.ok(!(state.accounts[id].cooldownUntilMs > Date.now()), id + ": Gemini Web stays open");
  }
});

test("a lean Studio review gets the Studio tool line and recovers a repeated URL Context callout in a new chat", async (t) => {
  for (const mode of ["auto", "aistudio"]) await t.test(mode, async (t) => {
    const repo = setup(t);
    const app = fixture(t, repo, `({ site, count, convId }) => {
      const fail = ${urlContextFailure};
      // Each site driver counts its own requests.
      if (site === "gemini") return { convId: "web-temp-review", text: ${JSON.stringify(FINAL)} };
      if (count === 1) return { text: ${JSON.stringify(READ)} };
      if (count === 2 || count === 3) throw fail(convId);
      return { text: ${JSON.stringify(FINAL)} };
    }`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: mode, WEB_GEMINI_AISTUDIO_TEMPORARY: "1" } });
    const reply = await app.prompt(await app.newSession(), firstReview);
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
    const requests = app.requests();
    assert.ok(requests[0].prompt.includes(STUDIO_TOOLS_LINE));
    assert.doesNotMatch(requests[0].prompt, /Для веб-поиска используй/);
    assert.match(requests[0].prompt, /Git review diff -U3/);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests.slice(0, 3).map(({ site, convId }) => [site, convId ?? null]),
      [["aistudio", null], ["aistudio", "fixture-conversation-1"], ["aistudio", "fixture-conversation-1"]]);
    assert.match(requests[2].prompt, /URL Context недоступен/);
    const last = requests[3];
    assert.equal(last.site, mode === "auto" ? "gemini" : "aistudio");
    assert.equal(last.isNewChat, true);
    assert.ok(last.temporary);
    assert.match(last.prompt, /Сводка прерванного ревью/);
    assert.ok(last.prompt.includes(STUDIO_TOOLS_LINE));
    const [{ key }] = records(app.state);
    const [turn] = turns(app.state, key);
    assert.deepEqual([turn.record.compaction.number, turn.record.compaction.reason], [1, "url-context"]);
    assert.equal(turn.record.outcome, "passed");
  });
});

const requestRows = (state) => readFileSync(join(state, "metrics", "requests.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("the request log has one row per send of a compacted review, including a refusal and its retry", async (t) => {
  const repo = setup(t);
  const refusal = "Моя программа не рассчитана на такие задачи.";
  const app = fixture(t, repo, `({ count }) => ({
    text: [${JSON.stringify(READ)}, ${JSON.stringify(SUMMARY)}, ${JSON.stringify(refusal)}, ${JSON.stringify(FINAL)}][count - 1],
    meta: { tokens: { before: 1000 * count, after: 1000 * count + 500, saturated: false }, generationSeconds: count },
  })`, { splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio", WEB_GEMINI_AISTUDIO_TEMPORARY: "1" },
    settings: { context: { compactAfterRounds: 1, maxChatTransitions: 1 } } });
  const sessionId = await app.newSession();
  assert.ok((await app.send("session/set_model", { sessionId, modelId: "hydrogen" })).result);
  const reply = await app.prompt(sessionId, firstReview);
  assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
  const requests = app.requests();
  const rows = requestRows(app.state);
  assert.equal(rows.length, requests.length);
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.sessionId, sessionId);
    assert.deepEqual([row.kind, row.task, row.site, row.model], ["review", true, "aistudio", "hydrogen"]);
    assert.ok(Number.isFinite(Date.parse(row.ts)) && row.durationMs >= 0);
  }
  assert.deepEqual(rows.map((row) => [row.convRequest, row.transition, row.outcome, row.summaryRequest, row.afterTransition, row.retry]), [
    [1, 0, "ok", false, false, false],
    [2, 0, "ok", true, false, false],
    [1, 1, "WEB_GEMINI_MODEL_REFUSAL", false, true, false],
    [1, 1, "ok", false, true, true],
  ]);
  assert.equal(rows[2].category, "model-refusal");
  assert.deepEqual(rows.map(({ chars }) => chars), requests.map(({ prompt }) => prompt.length));
  assert.deepEqual([rows[0].convSentChars, rows[0].convReceivedChars], [0, 0]);
  assert.equal(rows[1].convSentChars, rows[0].chars + rows[0].attachedChars);
  assert.equal(rows[1].convReceivedChars, READ.length);
  assert.deepEqual([rows[0].tokensBefore, rows[0].tokensAfter, rows[0].tokensSaturated, rows[0].generationSeconds], [1000, 1500, false, 1]);
  assert.equal(rows[3].receivedChars, FINAL.length);
  const raw = readFileSync(join(app.state, "metrics", "requests.jsonl"), "utf8");
  for (const text of ["Review the change", "docs/notes.txt", "Моя программа", "Report body", "Пакет ревью", repo.repo]) {
    assert.ok(!raw.includes(text), "no request or answer text: " + text);
  }
});

test("the request log marks a Studio driver retry, keeps the saturated counter and sums a chat across turns", async (t) => {
  const repo = setup(t);
  const app = fixture(t, repo, ({ count }, options) => {
    if (count === 2) {
      options.beforeRetry(Object.assign(new Error("Model isn't available"), {
        code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE", aistudioMeta: { tokens: { before: 150000, after: 150000, saturated: true } },
      }));
    }
    return { convId: "studio-chat", text: count === 1 ? "First answer" : "Second answer" };
  }, { owner: false, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "aistudio" } });
  const sessionId = await app.newSession();
  assert.equal((await app.prompt(sessionId, "Say OK")).result?.stopReason, "end_turn");
  assert.equal((await app.prompt(sessionId, "Say OK again")).result?.stopReason, "end_turn");
  const rows = requestRows(app.state);
  assert.deepEqual(rows.map((row) => [row.kind, row.task, row.convRequest, row.outcome, row.retry, row.driverRetryFollows]), [
    ["chat", false, 1, "ok", false, false],
    ["chat", false, 2, "WEB_GEMINI_AISTUDIO_UNAVAILABLE", false, true],
    ["chat", false, 2, "ok", true, false],
  ]);
  assert.deepEqual([rows[1].tokensBefore, rows[1].tokensSaturated], [150000, true]);
  assert.equal(rows[1].category, "transient");
  assert.equal(rows[2].convSentChars, rows[0].chars);
  assert.equal(rows[2].convReceivedChars, "First answer".length);
});

test("review compaction by size defaults to 160 000 characters of the current chat", async (t) => {
  const { loadSettings } = await import("../src/inner-context.mjs");
  assert.equal(loadSettings(mkdtempSync(join(tmpdir(), "compact-default-")), "fixture").compactAfterChars, 160_000);
  for (const [padding, compacted] of [[150_000, false], [165_000, true]]) await t.test(String(padding), async (t) => {
    const repo = setup(t);
    const app = fixture(t, repo, `({ count }) => ({ text: count === 1
      ? ${JSON.stringify(READ)} + "\\n" + "x".repeat(${padding})
      : count === 2 && ${compacted} ? ${JSON.stringify(SUMMARY)} : ${JSON.stringify(FINAL)} })`,
    { settings: { context: { compactAfterRounds: 0 } } });
    const reply = await app.prompt(await app.newSession(), firstReview);
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
    const [{ key }] = records(app.state);
    const [turn] = turns(app.state, key);
    assert.equal(turn.record.compaction?.reason, compacted ? "threshold" : undefined);
    assert.equal(app.requests().length, compacted ? 3 : 2);
  });
});

test("server start drops request log rows older than the metrics retention", async (t) => {
  const repo = setup(t);
  const first = fixture(t, repo, () => ({ text: "OK" }), { owner: false });
  assert.equal((await first.prompt(await first.newSession(), "Say OK")).result?.stopReason, "end_turn");
  first.kill();
  await once(first.child, "exit");
  const file = join(first.state, "metrics", "requests.jsonl");
  const old = { ts: new Date(Date.now() - 15 * 86_400_000).toISOString(), sessionId: "old", outcome: "ok" };
  writeFileSync(file, JSON.stringify(old) + "\n" + readFileSync(file, "utf8"));
  const next = fixture(t, repo, () => ({ text: "OK" }), { owner: false, stateDir: first.state });
  assert.equal((await next.prompt(await next.newSession(), "Say OK")).result?.stopReason, "end_turn");
  const rows = requestRows(first.state);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(({ sessionId }) => sessionId !== "old"));
});

test("a review failing mid-conversation on AI Studio continues with its summary on AI Studio of the next account", async (t) => {
  // Раздача 30: AI Studio одного аккаунта посреди разговора отвечает «Model isn't available».
  for (const withSummary of [false, true]) await t.test(withSummary ? "model summary" : "exchange digest", async (t) => {
    const repo = setup(t);
    const backends = ["acc1", "acc2"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
    const app = fixture(t, repo, `({ site, account, convId }) => {
      if (site === "gemini") return { convId: "web-temp-review", text: ${JSON.stringify(FINAL)} };
      globalThis.first ??= account;
      globalThis.calls = (globalThis.calls ?? 0) + 1;
      if (account !== globalThis.first) return { text: ${JSON.stringify(FINAL)} };
      const script = ${withSummary}
        ? [${JSON.stringify(READ)}, ${JSON.stringify(SUMMARY)}, ${JSON.stringify(READ)}]
        : [${JSON.stringify(READ)}];
      if (globalThis.calls <= script.length) return { text: script[globalThis.calls - 1] };
      throw Object.assign(new Error("AI Studio model error: Model isn't available right now"), { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" });
    }`, { backends, splitDrivers: true, env: { WEB_GEMINI_SITE: "aistudio", WEB_GEMINI_SITE_MODE: "auto",
      WEB_GEMINI_AISTUDIO_TEMPORARY: "1", WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES: "0" },
    settings: { context: withSummary ? { compactAfterRounds: 1, maxChatTransitions: 2 } : {} } });
    const reply = await app.prompt(await app.newSession(), firstReview);
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
    const requests = app.requests();
    assert.ok(requests.every(({ site }) => site === "aistudio"), "Gemini Web is not used while AI Studio has another account");
    const last = requests.at(-1);
    assert.notEqual(last.account, requests[0].account);
    assert.equal(last.isNewChat, true);
    assert.ok(last.temporary);
    assert.match(last.prompt, /Сводка прерванного ревью/);
    if (withSummary) assert.ok(last.prompt.includes(SUMMARY));
    const [{ key }] = records(app.state);
    const [turn] = turns(app.state, key);
    assert.equal(turn.record.compaction.number, withSummary ? 2 : 1);
    assert.equal(turn.record.compaction.fromModel, withSummary);
    assert.equal(turn.record.outcome, "passed");
  });
});

test("a stock error reply to a summary request or a verdict repair is a refusal, not an answer", async (t) => {
  // Раздача 31: Gemini Web отвечает «I encountered an error doing what you asked…» вместо содержания.
  const stock = "I encountered an error doing what you asked. Could you try again?";
  for (const step of ["summary", "repair"]) await t.test(step, async (t) => {
    const repo = setup(t);
    const script = step === "summary"
      ? [READ, stock, FINAL]
      : ["Report body without the verdict line", stock, FINAL];
    const app = fixture(t, repo, `({ count }) => ({ convId: "web-temp-" + (count === 3 ? "b" : "a"),
      text: ${JSON.stringify(script)}[count - 1] })`, { splitDrivers: true,
      env: { WEB_GEMINI_SITE: "gemini", WEB_GEMINI_SITE_MODE: "gemini" },
      settings: { context: step === "summary" ? { compactAfterRounds: 1 } : {} } });
    const reply = await app.prompt(await app.newSession(), firstReview);
    assert.equal(reply.result?.stopReason, "end_turn", JSON.stringify(reply.error));
    const requests = app.requests();
    assert.equal(requests.length, 3);
    if (step === "summary") assert.match(requests[1].prompt, /Сожми состояние ревью/);
    else assert.match(requests[1].prompt, /Correct the previous reply/);
    assert.equal(requests[2].isNewChat, true);
    const [{ key }] = records(app.state);
    const [turn] = turns(app.state, key);
    assert.equal(turn.record.outcome, "passed");
    assert.equal(turn.record.compaction.fromModel, false);
    const dir = journalTurnsDir(app.state, key, turn.record.turnNo);
    assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), FINAL);
    assert.ok(!readFileSync(join(dir, "exchanges.jsonl"), "utf8").includes("I encountered an error"));
  });
});

test("dialog wave and the common log contain site, hash and masked excerpt", async (t) => {
  const repo = setup(t);
  const backends = ["acc1", "acc2", "acc3"].map((id, i) => ({ id, cdp: 19223 + i, profileDir: repo.tmp, tier: "pro" }));
  const syntheticSecret = ["sk", "fixtureToken123456789"].join("-");
  const syntheticEmail = ["operator", "work.example"].join("@");
  const shown = `Unknown beta dialog for ${syntheticEmail} with ${syntheticSecret}`;
  const app = fixture(t, repo, `() => { throw Object.assign(new Error("unknown dialog"), {
    code: "WEB_GEMINI_UNKNOWN_DIALOG", dialogText: ${JSON.stringify(shown)}
  }); }`, { owner: false, backends, splitDrivers: true, env: { WEB_GEMINI_SITE_MODE: "gemini" } });
  assert.ok((await app.prompt(await app.newSession(), "Say OK")).error);
  assert.equal(app.requests().length, 3);

  const wave = readFileSync(join(app.state, "dialog-wave.json"), "utf8");
  const common = readFileSync(join(app.state, "acp-server.log"), "utf8");
  for (const log of [wave, common]) {
    assert.match(log, /Unknown beta dialog for \[скрыто: email\]/);
    assert.ok(log.includes(digest(shown)));
    assert.doesNotMatch(log, /text120/);
    assert.ok(!log.includes(syntheticEmail));
    assert.ok(!log.includes(syntheticSecret));
  }
  assert.ok(JSON.parse(wave).entries.every(({ site }) => site === "gemini"));
  assert.match(common, /driver:dialog-wave.*"site":"gemini"/);
});

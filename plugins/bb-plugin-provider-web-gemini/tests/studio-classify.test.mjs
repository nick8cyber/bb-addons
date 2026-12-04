import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { server } from "./fixtures/isolated-server.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";
import { WATCHDOG_PATTERNS } from "../src/aistudio-errors.mjs";

const studio = "WEB_GEMINI_AISTUDIO_";
const minute = 60_000;
const day = 24 * 60 * minute;
const rows = [
  [studio + "UNAVAILABLE", "site-unavailable", 0, true, null, "site unavailable (capacity):", "capacity"],
  [studio + "UNAVAILABLE", "site-unavailable", 0, true, null, "site unavailable (throttled):", "throttled"],
  [studio + "UNAVAILABLE", "site-unavailable", 0, true, null, "site unavailable (internal):", "internal"],
  [studio + "SITE_LIMIT", "site-limit", minute, true, "site-limit", "site limit reached:"],
  [studio + "MODEL_MISSING", "model-locked", 0, true, null, "model not offered:"],
  [studio + "LEVEL_MISSING", "request-unsupported", 0, false, null, "thinking level not offered:"],
  [studio + "MODEL_UNKNOWN", "request-unsupported", 0, false, null, "model has no site id:"],
  [studio + "AUTH", "auth-dead", 7 * day, true, "auth-dead", "sign-in required:"],
  ["WEB_GEMINI_UNKNOWN_DIALOG", "unknown-dialog", 15 * minute, true, "unknown-dialog", "unknown dialog:"],
  [studio + "ACCOUNT_BLOCKED", "human-action", 7 * day, false, "human-action", "account blocked by site:"],
  [studio + "PERMISSION", "human-action", 60 * minute, true, "human-action", "permission denied by site:"],
  [studio + "SAFETY_BLOCKED", "safety-blocked", 0, false, null, "answer blocked by site safety:"],
  [studio + "UPLOAD_CONSENT", "upload-consent", 0, false, null, "upload consent required:"],
  [studio + "INLINE_TOO_LARGE", "request-size", 0, false, null, "request too large:"],
  [studio + "CONTEXT_OVERFLOW", "request-size", 0, false, null, "request too large:"],
  ["WEB_GEMINI_CONVERSATION_LOST", "conversation-lost", 0, false, null, "conversation lost:"],
  [studio + "CAPTURE_FAILED", "capture-failed", 0, false, null, "capture failed:"],
  [studio + "LAYOUT", "layout", 0, false, null, "page layout changed:"],
  [studio + "PAGE_ERROR", "site-error", 0, false, null, "site error:"],
  ["WEB_GEMINI_STALLED", "transient", 0, true, null, "stalled (stalled):"],
  ["WEB_GEMINI_STREAM_TIMEOUT", "transient", 0, true, null, "stream timeout:"],
];

test("every studio error code maps to its table row", async (t) => {
  const mock = await studioServer(t, {
    task: true,
    accounts: ["a", "b"],
    model: `({ count }) => {
      const [code, , , , , , kind] = ${JSON.stringify(rows)}[count - 1];
      throw new AiStudioError("failed", "Rate limit exceeded, quota exceeded", { code, kind, chars: 1429000, limit: 900000 });
    }`,
  });
  const sessionId = await mock.newSession();
  for (const [i, [code, category, cooldownMs, rotatable, parkedReason, prefix, kind]] of rows.entries()) {
    // Leave a second account eligible for request refusals to detect rotation.
    const accounts = category === "request-unsupported" ? {} : { b: { priority: 0 } };
    writeFileSync(mock.state + "/accounts-state.json", JSON.stringify({ accounts, leases: {} }));
    const cls = server.classifyFailure({ name: "AiStudioError", code, kind, message: "sign in required quota exceeded" });
    assert.deepEqual({ ...cls, untilMs: 0 }, { category, cooldownMs, rotatable, parkedReason, untilMs: 0 }, code);
    const previousCalls = mock.requests().length;
    const result = await mock.prompt(sessionId, "verify code " + i);
    assert.ok(result.error?.message.startsWith("[web-gemini:failed] " + prefix), JSON.stringify(result));
    assert.deepEqual(Object.keys(result.error.data).sort(), ["driverCode", "outcome", "reason", "stage"]);
    assert.equal(result.error.data.driverCode, code);
    assert.match(result.error.data.reason, / evidence=none$/);
    assert.doesNotMatch(result.error.data.reason, /\b(?:status|dialog)=/);
    if (category === "request-unsupported") {
      const account = mock.ledger().accounts.a;
      assert.deepEqual(account.sites.aistudio, { cooldownUntilMs: 0, parkedReason: null, lockedModels: [], lastError: null });
      assert.deepEqual(mock.requests().slice(previousCalls).map(({ accountId }) => accountId), ["a"], code);
    }
    if (["site-unavailable", "layout", "site-error"].includes(category)) {
      const { accounts, leases } = mock.ledger();
      assert.deepEqual(accounts.a.sites.aistudio, {
        cooldownUntilMs: 0, parkedReason: null, lockedModels: [], lastError: "Rate limit exceeded, quota exceeded",
      }, code);
      assert.equal(accounts.a.lastError, undefined);
      assert.deepEqual(leases, {});
    }
  }
  for (const error of [{}, { code: "unknown" }]) {
    assert.equal(server.classifyFailure({ ...error, name: "AiStudioError", message: "sign in required quota exceeded" }).category, "site-error");
  }
  assert.equal(server.classifyFailure({ code: studio + "SITE_LIMIT", message: "plain error" }).category, "transient");
});

test("server turn deadline reports a stream timeout", async (t) => {
  const mock = await studioServer(t, {
    task: true,
    accounts: ["a", "b"],
    env: { WEB_GEMINI_SESSION_CAP_MS: "4000" },
    model: `async (_, { signal }) => { await delay(60_000, null, { signal }); }`,
  });
  const { error } = await mock.prompt(await mock.newSession(), "hit the session cap");
  assert.equal(error.message, "[web-gemini:failed] stream timeout: evidence=none");
  assert.deepEqual(error.data, {
    outcome: "failed", reason: "stream timeout: evidence=none", stage: "generation", driverCode: "WEB_GEMINI_STREAM_TIMEOUT",
  });
  assert.deepEqual(mock.requests().map(({ accountId }) => accountId), ["a"]);
  const { accounts, leases } = mock.ledger();
  assert.match(accounts.a.sites.aistudio.lastError, /^turn exceeded .* session cap$/);
  assert.equal(accounts.a.sites.aistudio.parkedReason, null);
  assert.equal(accounts.a.sites.aistudio.cooldownUntilMs, 0);
  assert.deepEqual(leases, {});
});

function patternsIn(file, constant) {
  const source = readFileSync(new URL("../../bb-plugin-orchestrator/src/" + file, import.meta.url), "utf8");
  const block = source.split("export const " + constant + " = [")[1].split("] as const")[0];
  return [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

test("full error text never trips the watchdog patterns", async (t) => {
  const patterns = [
    ...patternsIn("watchdog.ts", "BUILTIN_QUOTA_PATTERNS"),
    ...patternsIn("policy.ts", "BUILTIN_UNAVAILABLE_PATTERNS"),
  ];
  assert.deepEqual([...WATCHDOG_PATTERNS].sort(), patterns.sort());
  const check = ({ error }) => {
    assert.ok(error);
    const full = `Provider error: ${error.message}: ${JSON.stringify(error.data)}`.toLowerCase();
    for (const pattern of patterns) assert.ok(!full.includes(pattern), full);
    assert.equal(error.data?.category, undefined);
  };
  const chat = await studioServer(t, {
    model: `({ count }) => {
      const code = ${JSON.stringify(rows.map(([code]) => code))}[count - 1];
      const error = new AiStudioError("failed", "Rate limit exceeded and QUOTA exceeded", { code, chars: 1429000, limit: 900000 });
      error.stallEvidence = { path: "inner-agent/turns/id/turn-0429/evidence/a1-stalled.json", record: { branch: "stalled", attempt: 1 } };
      throw error;
    }`,
  });
  const session = await chat.newSession();
  for (const [i, [code]] of rows.entries()) {
    writeFileSync(chat.state + "/accounts-state.json", JSON.stringify({ accounts: {}, leases: {} }));
    const response = await chat.prompt(session, "case " + i);
    check(response);
    assert.equal(response.error.data.driverCode, code);
    assert.match(response.error.data.reason, /turn-0-/);
    if (code === studio + "INLINE_TOO_LARGE") assert.match(response.error.data.reason, /chars=1-000/);
  }
  const task = await studioServer(t, { task: true });
  const response = await task.prompt(await task.newSession(),
    "# TEST-42 · verify the input\n\n## Attachments\n- quota-notes.md · 01H00000000000000000000001\n\n## Recent comments\n\n## Additional instructions\nReview quota-notes.md in full.");
  check(response);
  assert.match(response.error.data.reason, /-\-notes\.md/);
  assert.deepEqual(task.requests(), []);
});

test("site-unavailable rotation and retry budget are capped", async (t) => {
  const rotation = await studioServer(t, {
    accounts: ["a", "b", "c"],
    env: { WEB_GEMINI_AISTUDIO_UNAVAILABLE_BUDGET_MS: "360000" },
    model: `({ count }, options) => {
      if (count === 1) {
        options.onRetry(180000);
        throw new AiStudioError("unavailable", "Rate limit exceeded", { kind: "throttled" });
      }
      throw new AiStudioError("login", "sign in");
    }`,
  });
  const failure = await rotation.prompt(await rotation.newSession(), "rotate once");
  assert.match(failure.error.message, /^sign-in required:/);
  assert.deepEqual(rotation.requests().map((call) => call.accountId), ["a", "b"]);
  assert.deepEqual(rotation.requests().map((call) => call.unavailableBudgetMs), [360000, 180000]);
  assert.equal(rotation.requests()[1].unavailableRetries, 0);

  const tool = await studioServer(t, {
    accounts: ["a", "b", "c"],
    model: `({ count }, options) => {
      if (count === 1) {
        options.onRetry(180000);
        return { text: '<tool name="list_dir" path="."/>' };
      }
      throw new AiStudioError("unavailable", "Rate limit exceeded", { kind: "throttled" });
    }`,
  });
  const response = await tool.prompt(await tool.newSession(), "observe the tool round");
  assert.match(response.error.data.reason, /^site unavailable \(throttled\): accounts=1 retries=1 waited=3m0s/);
  assert.deepEqual(tool.requests().map((call) => call.accountId), ["a", "a"]);
  assert.equal(tool.requests()[1].convId, "studio-tab");
  assert.equal(tool.requests()[1].unavailableBudgetMs, 180000);
  assert.equal(tool.requests()[1].unavailableRetries, undefined);
});

test("human-action codes park the site state", async (t) => {
  for (const [code, wait, accounts] of [["ACCOUNT_BLOCKED", 7 * day, ["a"]], ["PERMISSION", 60 * minute, ["a", "b"]]]) {
    const mock = await studioServer(t, {
      accounts: ["a", "b", "c"],
      model: `({ count }) => {
        if (count === 1) throw new AiStudioError("blocked", "site said no", { code: ${JSON.stringify(studio + code)} });
        return { text: "ok" };
      }`,
    });
    const before = Date.now();
    await mock.prompt(await mock.newSession(), "attempt");
    assert.deepEqual(mock.requests().map((call) => call.accountId), accounts);
    const account = mock.ledger().accounts.a;
    assert.equal(account.sites.aistudio.parkedReason, "human-action");
    assert.ok(account.sites.aistudio.cooldownUntilMs >= before + wait);
    assert.ok(account.sites.aistudio.cooldownUntilMs <= Date.now() + wait);
    assert.equal(account.cooldownUntilMs, undefined);
  }
});

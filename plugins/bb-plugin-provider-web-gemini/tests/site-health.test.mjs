import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { server } from "./fixtures/isolated-server.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";
import * as legacy from "./fixtures/legacy-state-io.mjs";

const { classifyFailure, loadState, modelSupportedOnAccount, pickBackendFromState, settleBackend, withStateLock } = server;
const entry = fileURLToPath(new URL("../acp-server.mjs", import.meta.url));

function ledger(t, initial) {
  const dir = mkdtempSync(join(tmpdir(), "studio-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "accounts-state.json");
  const lock = join(dir, "accounts-state.json.lock");
  writeFileSync(file, JSON.stringify(initial));
  return { dir, file, lock, read: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("account health is tracked per site", async (t) => {
  const web = { tier: "ultra", cooldownUntilMs: 42, parkedReason: "auth-dead", lockedModels: ["neon"], lastError: "web" };
  const state = ledger(t, { accounts: { a: web }, leases: {} });
  // r38: a missing model is model-missing (model cooldown); lockedModels stays per site.
  const denied = classifyFailure({ name: "AiStudioError", code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING" });
  assert.equal(denied.category, "model-missing");
  await settleBackend("a", "s", denied.untilMs, "not offered", denied.parkedReason, "carbon", state.file, state.lock, "aistudio");
  const locked = state.read().accounts.a;
  assert.deepEqual(locked.sites.aistudio, { cooldownUntilMs: 0, parkedReason: null, lockedModels: ["carbon"], lastError: "not offered" });
  const next = Date.now() + 60_000;
  await settleBackend("a", "s", next, "studio", "site-limit", null, state.file, state.lock, "aistudio");
  const { sites, ...webAfter } = state.read().accounts.a;
  assert.deepEqual(webAfter, web);
  assert.deepEqual(sites.aistudio, { cooldownUntilMs: next, parkedReason: "site-limit", lockedModels: ["carbon"], lastError: "studio" });
  await settleBackend("a", "s", next, "web new", "unknown-dialog", "carbon", state.file, state.lock, "gemini");
  assert.deepEqual(state.read().accounts.a.sites, sites);
  assert.equal(state.read().accounts.a.tier, "pro");
});

test("pool picks by site health, lease stays shared", (t) => {
  const { dir } = ledger(t, {});
  const now = Date.now();
  const backends = [{ id: "a", cdp: 19201 }, { id: "b", cdp: 19202 }];
  const state = {
    accounts: {
      a: { cooldownUntilMs: now + 60_000 },
      b: { sites: { aistudio: { cooldownUntilMs: now + 60_000 } } },
    },
    leases: {},
  };
  const pick = (site) => pickBackendFromState(state, null, "other-owner", now, "neon", backends, dir, site);
  assert.equal(pick("aistudio").backend.id, "a");
  assert.equal(pick("gemini").backend.id, "b");
  state.accounts.a.inUseUntilMs = now + 10_000;
  state.accounts.a.owner = "gemini-owner";
  assert.equal(pick("aistudio").busyUntil, now + 10_000);
  state.accounts.b.inUseUntilMs = now + 20_000;
  state.accounts.b.owner = "studio-owner";
  assert.equal(pick("gemini").busyUntil, now + 20_000);
});

test("studio breaker leaves the last account available", async (t) => {
  for (const [code, reason] of [["AUTH", "auth-dead"], ["PERMISSION", "human-action"]]) {
    const driverCode = "WEB_GEMINI_AISTUDIO_" + code;
    const mock = await studioServer(t, {
      accounts: ["a", "b"],
      model: `() => { throw new AiStudioError("failed", "site refused", { code: ${JSON.stringify(driverCode)} }); }`,
    });
    const before = Date.now();
    const parked = { cooldownUntilMs: before + 60_000, parkedReason: "auth-dead", lockedModels: [], lastError: "first refusal" };
    const webBreaker = { at: before, reason: "auth-dead", account: "a" };
    writeFileSync(join(mock.state, "accounts-state.json"), JSON.stringify({
      accounts: { a: { sites: { aistudio: parked } } }, breaker: webBreaker, leases: {},
    }));
    const { error } = await mock.prompt(await mock.newSession(), "use the last available account");
    assert.equal(error.data.driverCode, driverCode);
    assert.deepEqual(mock.requests().map(({ accountId }) => accountId), ["b"]);
    const state = mock.ledger();
    assert.deepEqual(state.accounts.a.sites.aistudio, parked);
    assert.deepEqual(state.accounts.b.sites.aistudio, {
      cooldownUntilMs: 0, parkedReason: null, lockedModels: [], lastError: "site refused",
    });
    const { at, ...breaker } = state.breakers.aistudio;
    assert.ok(at >= before && at <= Date.now());
    assert.deepEqual(breaker, { reason, account: "b" });
    assert.deepEqual(state.breaker, webBreaker);
    assert.deepEqual(state.leases, {});
  }
});

test("state schema is backward compatible", (t) => {
  const initial = { accounts: { a: { lockedModels: ["argon", "neon"] } }, leases: {} };
  const state = ledger(t, initial);
  assert.deepEqual(loadState(state.file), legacy.loadState(state.file));
  withStateLock((current) => {
    current.accounts.a.sites = { aistudio: { lockedModels: ["argon", "neon", "Carbon"] } };
    current.breakers = { aistudio: { at: 1, reason: "site-limit", account: "a" } };
  }, state.file, state.lock);
  withStateLock(() => {}, state.file, state.lock);
  assert.deepEqual(state.read().accounts.a.sites.aistudio.lockedModels, ["neon", "carbon"]);
  assert.deepEqual(state.read().breakers.aistudio, { at: 1, reason: "site-limit", account: "a" });
  const sites = state.read().accounts.a.sites;
  const legacyState = legacy.loadState(state.file);
  legacy.saveState(legacyState, state.file);
  assert.deepEqual(loadState(state.file).accounts.a.sites, sites);
  assert.equal(loadState(state.file).breakers, undefined);
});

test("studio model gating ignores web tiers", (t) => {
  const state = ledger(t, { accounts: { a: { tier: "pro", lockedModels: ["carbon"] } }, leases: {} });
  const backend = { id: "a", tier: "pro" };
  assert.equal(modelSupportedOnAccount("carbon", backend, state.read(), "gemini"), false);
  assert.equal(modelSupportedOnAccount("carbon", backend, state.read(), "aistudio"), true);
  const refusal = classifyFailure({ name: "AiStudioError", code: "WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN", message: "quota" });
  assert.equal(refusal.category, "request-unsupported");
  assert.equal(refusal.parkedReason, null);
  assert.equal(refusal.rotatable, false);
});

test("ops commands are site scoped", (t) => {
  const web = { tier: "pro", lockedModels: ["carbon", "neon"], parkedReason: "auth-dead", cooldownUntilMs: 1 };
  const state = ledger(t, {
    accounts: { a: { ...web, sites: { aistudio: { lockedModels: ["carbon", "neon"], parkedReason: "site-limit", cooldownUntilMs: 2 } } } },
    breaker: { reason: "auth-dead" }, breakers: { aistudio: { reason: "site-limit" } }, leases: {},
  });
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { env: { ...process.env, WEB_GEMINI_STATE_DIR: state.dir } });
  assert.equal(run("unpark", "a", "--site", "aistudio").status, 0);
  assert.deepEqual(state.read().accounts.a.sites.aistudio, { lockedModels: ["carbon", "neon"], parkedReason: null, cooldownUntilMs: 0 });
  assert.equal(run("unlock", "--site", "aistudio", "a", "carbon").status, 0);
  const { sites, ...webAfter } = state.read().accounts.a;
  assert.deepEqual(sites.aistudio.lockedModels, ["neon"]);
  assert.deepEqual(webAfter, web);
  assert.deepEqual(state.read().breaker, { reason: "auth-dead" });
  assert.deepEqual(state.read().breakers, {});
  assert.equal(run("unlock", "all", "--site", "other").status, 2);
});

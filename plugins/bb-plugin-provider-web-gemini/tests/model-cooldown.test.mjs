// PLUG-470 D14–D15: provider-argon §3.4 r38 «Модели нет в выборе» — the
// missing model is cooled on the account (modelCooldowns), the account is not
// parked; AI Studio refusals before the driver are not site errors.
import "./fixtures/test-watchdog.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { server } from "./fixtures/isolated-server.mjs";
import { studioServer } from "./fixtures/studio-server.mjs";

const require = createRequire(import.meta.url);
const { ModelUnavailable } = require("../src/gemini-driver.js");
const { classifyFailure, loadState, modelSupportedOnAccount, pickBackendFromState, settleBackend, MODEL_COOLDOWN_MS } = server;
const entry = fileURLToPath(new URL("../acp-server.mjs", import.meta.url));
const HOUR = 3_600_000;

function ledger(t, initial) {
  const dir = mkdtempSync(join(tmpdir(), "model-cooldown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "accounts-state.json");
  const lock = join(dir, "accounts-state.json.lock");
  writeFileSync(file, JSON.stringify(initial));
  return { dir, file, lock, read: () => JSON.parse(readFileSync(file, "utf8")), write: (value) => writeFileSync(file, JSON.stringify(value)) };
}

const missingError = () => {
  const err = new ModelUnavailable("model", "neon not in picker");
  err.modelMissing = true;
  err.missingModel = "neon";
  return err;
};

test("a missing model cools the model, not the account", async (t) => {
  // Classification on both sites; lock and limit keep their categories.
  const web = classifyFailure(missingError());
  assert.deepEqual({ category: web.category, parkedReason: web.parkedReason, untilMs: web.untilMs, cooledModel: web.cooledModel, rotatable: web.rotatable },
    { category: "model-missing", parkedReason: null, untilMs: 0, cooledModel: "neon", rotatable: true });
  assert.equal(MODEL_COOLDOWN_MS, 6 * HOUR);
  const studio = classifyFailure({ name: "AiStudioError", code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING", message: "x not in AI Studio model list" });
  assert.deepEqual({ ...studio }, { category: "model-missing", cooldownMs: 0, untilMs: 0, rotatable: true, parkedReason: null });
  const locked = new ModelUnavailable("model", "neon locked: paid upgrade required");
  locked.isLocked = true;
  locked.lockedModel = "neon";
  assert.equal(classifyFailure(locked).category, "model-locked");
  assert.equal(classifyFailure(new ModelUnavailable("model", "neon rate-limited (limit reached)")).category, "rate-limit");
  assert.equal(classifyFailure(new ModelUnavailable("thinking", "High not found")).category, "model-unavailable");

  // settleBackend writes modelCooldowns into the site's own health.
  const state = ledger(t, { accounts: { a: { cooldownUntilMs: 0, parkedReason: null, lastError: null } }, leases: {} });
  const until = Date.now() + MODEL_COOLDOWN_MS;
  await settleBackend("a", "s", web.untilMs, "missing", web.parkedReason, null, state.file, state.lock, "gemini", { model: "argon", untilMs: until });
  await settleBackend("a", "s", studio.untilMs, "missing", studio.parkedReason, null, state.file, state.lock, "aistudio", { model: "pro", untilMs: until });
  const account = state.read().accounts.a;
  assert.deepEqual(account.modelCooldowns, { neon: until }, "argon is normalised to neon");
  assert.equal(account.parkedReason, null);
  assert.equal(account.cooldownUntilMs, 0);
  assert.deepEqual(account.sites.aistudio.modelCooldowns, { pro: until });
  assert.equal(account.sites.aistudio.parkedReason, null);
  assert.equal(account.sites.aistudio.cooldownUntilMs, 0);

  // The account is picked for another model and not for the cooled one.
  const backends = [{ id: "a", cdp: 19501 }];
  const loaded = loadState(state.file);
  const now = Date.now();
  assert.equal(pickBackendFromState(loaded, null, "owner", now, "neon", backends, state.dir, "gemini").none, true);
  assert.equal(pickBackendFromState(loaded, null, "owner", now, "pro", backends, state.dir, "gemini").backend.id, "a");
  assert.equal(pickBackendFromState(loaded, null, "owner", now, "pro", backends, state.dir, "aistudio").none, true);
  assert.equal(pickBackendFromState(loaded, null, "owner", now, "neon", backends, state.dir, "aistudio").backend.id, "a");
  assert.equal(modelSupportedOnAccount("argon", backends[0], loaded, "gemini"), false);
  assert.equal(modelSupportedOnAccount("pro", backends[0], loaded, "gemini"), true);

  // Expired entries are dropped on load; keys are normalised.
  state.write({ accounts: { a: { modelCooldowns: { neon: Date.now() - 1, argon: until, pro: "soon" },
    sites: { aistudio: { modelCooldowns: { pro: Date.now() - 5 } } } } }, leases: {} });
  const pruned = loadState(state.file).accounts.a;
  assert.deepEqual({ ...pruned.modelCooldowns }, { neon: until });
  assert.deepEqual({ ...pruned.sites.aistudio.modelCooldowns }, {});

  // A state file without the field reads as before.
  state.write({ accounts: { a: { cooldownUntilMs: 0, lockedModels: [] } }, leases: {} });
  const legacy = loadState(state.file).accounts.a;
  assert.equal(Object.hasOwn(legacy, "modelCooldowns"), false);
  assert.equal(modelSupportedOnAccount("neon", backends[0], loadState(state.file), "gemini"), true);

  // unlock removes model cooldowns (one model or all), per site.
  state.write({ accounts: { a: { modelCooldowns: { neon: until, pro: until }, lockedModels: [],
    sites: { aistudio: { modelCooldowns: { neon: until }, lockedModels: [] } } } }, leases: {} });
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { env: { ...process.env, WEB_GEMINI_STATE_DIR: state.dir } });
  assert.equal(run("unlock", "a", "argon").status, 0);
  assert.deepEqual(state.read().accounts.a.modelCooldowns, { pro: until });
  assert.deepEqual(state.read().accounts.a.sites.aistudio.modelCooldowns, { neon: until });
  assert.equal(run("unlock", "all").status, 0);
  assert.deepEqual(state.read().accounts.a.modelCooldowns, {});
  assert.equal(run("unlock", "a", "--site", "aistudio").status, 0);
  assert.deepEqual(state.read().accounts.a.sites.aistudio.modelCooldowns, {});
});

test("a missing model on a turn rotates without parking the account on both sites", async (t) => {
  for (const site of ["gemini", "aistudio"]) {
    const mock = await studioServer(t, {
      accounts: ["a", "b"],
      env: { WEB_GEMINI_SITE: site },
      model: site === "gemini"
        ? `({ accountId }) => {
            if (accountId === "a") throw Object.assign(new Error("model-unavailable: neon not in picker"),
              { code: "ARGON_MODEL_UNAVAILABLE", kind: "model", modelMissing: true, missingModel: "neon" });
            return { text: "ok from " + accountId };
          }`
        : `({ accountId }) => {
            if (accountId === "a") throw new AiStudioError("model", "x not in AI Studio model list", { code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING" });
            return { text: "ok from " + accountId };
          }`,
    });
    writeFileSync(join(mock.state, "accounts-state.json"), JSON.stringify({ accounts: { b: { lastUsedMs: Date.now() } }, leases: {} }));
    const sessionId = await mock.newSession();
    const response = await mock.prompt(sessionId, "hello");
    assert.ok(response.result, site + ": " + JSON.stringify(response.error));
    assert.deepEqual(mock.requests().map(({ accountId }) => accountId), ["a", "b"], site);
    const a = mock.ledger().accounts.a;
    const health = site === "gemini" ? a : a.sites.aistudio;
    const [model] = Object.keys(health.modelCooldowns);
    assert.ok(model, site + ": the model is cooled");
    assert.ok(health.modelCooldowns[model] > Date.now() + 5 * HOUR, site);
    assert.ok(!health.parkedReason, site + ": the account is not parked");
    assert.ok(!(health.cooldownUntilMs > Date.now()), site + ": the account is not cooled");
  }
});

test("AI Studio passes every account without the model and answers on the one that has it", async (t) => {
  const missing = `({ accountId }) => {
    if (accountId !== "e") throw new AiStudioError("blocked", "Unlock Gemini Neon close", { code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING" });
    return { text: "ok from " + accountId };
  }`;
  const mock = await studioServer(t, { accounts: ["a", "b", "c", "d", "e"], env: { WEB_GEMINI_SITE: "aistudio" }, model: missing });
  writeFileSync(join(mock.state, "accounts-state.json"), JSON.stringify({ accounts: { e: { lastUsedMs: Date.now() } }, leases: {} }));
  const response = await mock.prompt(await mock.newSession(), "hello");
  assert.ok(response.result, JSON.stringify(response.error));
  assert.deepEqual(mock.requests().map(({ accountId }) => accountId), ["a", "b", "c", "d", "e"]);
  for (const id of ["a", "b", "c", "d"]) {
    const health = mock.ledger().accounts[id].sites.aistudio;
    assert.ok(Object.values(health.modelCooldowns)[0] > Date.now() + 5 * HOUR, id + ": the model is cooled");
    assert.ok(!health.parkedReason && !(health.cooldownUntilMs > Date.now()), id + ": the account stays in the pool");
  }
});

test("AI Studio stops with the model error when no account has the model", async (t) => {
  const mock = await studioServer(t, {
    accounts: ["a", "b", "c", "d"], env: { WEB_GEMINI_SITE: "aistudio" },
    model: `() => { throw new AiStudioError("blocked", "Unlock Gemini Neon close", { code: "WEB_GEMINI_AISTUDIO_MODEL_MISSING" }); }`,
  });
  const response = await mock.prompt(await mock.newSession(), "hello");
  assert.match(response.error?.message ?? "", /model not offered/);
  assert.deepEqual(mock.requests().map(({ accountId }) => accountId).sort(), ["a", "b", "c", "d"]);
});

test("a pinned account in cooldown is not a site error", async (t) => {
  const until = Date.now() + HOUR;
  for (const task of [false, true]) {
    const mock = await studioServer(t, { task, accounts: ["a", "b"] });
    const sessionId = await mock.newSession();
    const picked = await mock.send("session/set_config_option", { sessionId, configId: "account", value: "a" });
    assert.ok(picked.result, JSON.stringify(picked));
    for (const [health, reason] of [[{ cooldownUntilMs: until, parkedReason: null }, "cooldown"], [{ cooldownUntilMs: until, parkedReason: "site-limit" }, "parked"]]) {
      writeFileSync(join(mock.state, "accounts-state.json"), JSON.stringify({ accounts: { a: { sites: { aistudio: health } } }, leases: {} }));
      const { error } = await mock.prompt(sessionId, "pinned " + reason);
      assert.ok(error, "task=" + task);
      assert.match(error.data.reason, new RegExp("^account unavailable: reason=" + reason + " until=\\S+ evidence=none$"), JSON.stringify(error));
      assert.equal(error.data.driverCode, undefined);
      assert.doesNotMatch(error.message, /site error/);
      if (task) assert.ok(error.message.startsWith("[web-gemini:failed] account unavailable: reason=" + reason + " until="), error.message);
    }
    assert.deepEqual(mock.requests(), [], "the driver is never called");
  }
});

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  markAccountCooldown, markAccountIneligible, markAccountQuotaCooldown, markAccountUse,
  reconcileAccountQuotaCooldown, rememberConversation, saveLedger, TOS_DISABLED_COOLDOWN_UNTIL_MS,
} from "./src/accounts.ts";
import { withAccountsLock } from "./src/pool-files.ts";
import { toPoolError } from "./src/pool-ops.ts";
import { loadPoolLedger, mutatePoolState, readPoolState, withAccountSpawnGate } from "./src/pool-state.ts";

const shared = "accounts-state.json";
const overlay = "accounts-overlay.json";
const pins = "conversations-state.json";
const token = ".gemini/antigravity-cli/antigravity-oauth-token";
const node = process.execPath;
const runFile = promisify(execFile);
const cwd = new URL(".", import.meta.url);
const script = (name) => fileURLToPath(new URL(name, cwd));
const json = (dir, filename) => JSON.parse(readFileSync(join(dir, filename), "utf8"));
const read = (dir, label) => readPoolState(dir).accounts.find((account) => account.label === label).entry;
const now = Date.now();
const windowEnd = now + 30_000;

function fixture(t, labels = ["a"]) {
  const temp = mkdtempSync(join(tmpdir(), "agy-v2-lock-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "pool");
  mkdirSync(dir);
  for (const label of labels) addHome(dir, label);
  return dir;
}
function addHome(dir, label) {
  const home = join(dir, "accounts", label);
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, token), "fake");
}
function bootstrap(dir) {
  saveLedger(dir, loadPoolLedger(dir));
}
const workerImports = `
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withAccountsLock } from "./src/pool-files.ts";
import { loadPoolLedger, mutatePoolState, updateAccountInstall, withAccountSpawnGate } from "./src/pool-state.ts";
import { markAccountUse, markAccountQuotaCooldown, rememberConversation, saveLedger } from "./src/accounts.ts";
const [dir, value] = process.argv.slice(1);
`;
function worker(dir, code, value = "") {
  return runFile(node, ["--input-type=module", "-e", workerImports + code, dir, value], { cwd });
}
function background(t, dir, code, value = "") {
  const child = spawn(node, ["--input-type=module", "-e", workerImports + code, dir, value], {
    cwd, stdio: ["ignore", "pipe", "inherit"],
  });
  const result = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return result;
  });
  return { child, result };
}
function ready(child) {
  return once(child.stdout, "data").then(([data]) => assert.match(data.toString(), /ready/));
}

test("concurrent processes commit admin, real import, install, cooldown, use and pins", async (t) => {
  const dir = fixture(t, ["a", "b", "c"]);
  bootstrap(dir);
  const grant = join(dir, "fake-grant.json");
  writeFileSync(grant, '{"refresh_token":"fake-fixture-grant"}');
  const checkpoint = join(dir, "checkpoint");
  const readyMarker = join(dir, "ready");
  const stale = background(t, dir, `
    const ledger = loadPoolLedger(dir);
    markAccountUse(ledger, "a");
    rememberConversation(ledger, "one", "a");
    writeFileSync(join(dir, "ready"), "");
    console.log("ready");
    for (;;) {
      try { readFileSync(join(dir, "checkpoint")); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    saveLedger(dir, ledger);
  `);
  await ready(stale.child);
  assert.equal(readFileSync(readyMarker, "utf8"), "");
  await Promise.all([
    worker(dir, 'mutatePoolState(dir, { kind:"setEnabled", label:"b", enabled:false })'),
    worker(dir, 'mutatePoolState(dir, { kind:"setPoolConfig", key:"accountSelection", value:"spread" })'),
    // Reorder at a known membership boundary, while other non-membership writes contend.
    worker(dir, 'mutatePoolState(dir, { kind:"reorder", labels:["c","b","a"] })'),
    worker(dir, 'updateAccountInstall(dir, "a", "secondary", { requireExisting:true })'),
    worker(dir, `
      const ledger = loadPoolLedger(dir);
      markAccountQuotaCooldown(ledger, "a", Number(value), "quota exhausted", "claude-sonnet");
      rememberConversation(ledger, "two", "b");
      saveLedger(dir, ledger);
    `, String(windowEnd)),
  ]);
  const importer = runFile(node, [script("scripts/import-accounts.mjs"),
    "--data-dir", dir, "--file", grant, "--label", "new"], { cwd, env: { ...process.env, AGY_FAKE_CHECKPOINT_DIR: "" } });
  writeFileSync(checkpoint, "");
  const [{ stdout }, staleExit] = await Promise.all([importer, stale.result]);
  assert.match(stdout, /OK\s+new/);
  assert.deepEqual(staleExit, [0, null]);
  const result = readPoolState(dir);
  assert.deepEqual(result.accounts.map(({ label }) => label), ["c", "b", "a", "new"]);
  assert.equal(result.routingRevision, 4);
  assert.equal(result.pool.accountSelection, "spread");
  assert.equal(read(dir, "b").enabled, false);
  assert.equal(read(dir, "a").install, "secondary");
  assert.equal(read(dir, "a").quotaCooldowns["3p"], windowEnd);
  assert.ok(read(dir, "a").lastUsedMs > 0);
  assert.deepEqual(json(dir, pins).conversations, { two: "b", one: "a" });
  assert.equal(statSync(join(dir, shared)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, pins)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, overlay)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(json(dir, shared)).includes("fake-fixture-grant"), false);

  const racingConfig = `
    try {
      const expected = JSON.parse(value);
      mutatePoolState(dir, { kind:"setPoolConfig", key:"switchThreshold", value:expected.threshold }, expected.revision);
      console.log("committed");
    } catch (error) {
      if (error.code !== "STALE_REVISION") throw error;
      console.log(error.code);
    }
  `;
  const writers = await Promise.all([0.6, 0.7].map((threshold) => worker(dir, racingConfig,
    JSON.stringify({ threshold, revision: result.routingRevision }))));
  assert.deepEqual(writers.map(({ stdout }) => stdout.trim()).sort(), ["STALE_REVISION", "committed"]);
  assert.equal(readPoolState(dir).routingRevision, result.routingRevision + 1);

});

test("add and rebind keep v2 inventory, disabled account state, cooldowns and pins", async (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const fakeBin = join(dir, "fake-install");
  writeFileSync(fakeBin, [
    "#!/bin/sh",
    'mkdir -p "$HOME/.gemini/antigravity-cli"',
    'printf fake > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
    "",
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(dir, "agy-installs.json"), JSON.stringify({
    default: "primary",
    installs: { primary: { bin: fakeBin }, secondary: { bin: fakeBin } },
  }));
  const cli = (filename, args) => runFile(node, [script(filename), "--data-dir", dir, ...args], { cwd });
  const result = await cli("scripts/add-account.mjs", ["--label", "b", "--install", "secondary"]);
  assert.match(result.stdout, /OK\s+b/);
  assert.equal(read(dir, "b").order, 2);
  assert.equal(read(dir, "b").install, "secondary");
  assert.equal(readPoolState(dir).routingRevision, 1);
  mutatePoolState(dir, { kind: "setEnabled", label: "b", enabled: false });
  const ledger = loadPoolLedger(dir);
  markAccountCooldown(ledger, "b", windowEnd, "session start failed");
  rememberConversation(ledger, "preserved", "b");
  saveLedger(dir, ledger);
  await cli("scripts/import-accounts.mjs", ["--rebind", "--label", "b", "--install", "default"]);
  const b = read(dir, "b");
  assert.equal(b.install, undefined);
  assert.equal(b.order, 2);
  assert.equal(b.enabled, false);
  assert.equal(b.enabledEpoch, 1);
  assert.equal(b.wholeAccountCooldownUntilMs, windowEnd);
  assert.equal(readPoolState(dir).routingRevision, 2);
  assert.equal(json(dir, pins).conversations.preserved, "b");
});

test("realpath aliases serialize, BUSY reaches the deadline, and killing the owner releases the lock", async (t) => {
  const dir = fixture(t);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias, "junction");
  const held = background(t, alias, `
    withAccountsLock(dir, () => {
      process.stdout.write("ready\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `);
  await ready(held.child);
  // Timed inside the worker around the call alone: process start and module
  // loading under load must not count towards the deadline.
  const busy = await worker(dir, `
    const start = performance.now();
    try { mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false }); process.exitCode = 1; }
    catch (error) {
      if (error.code !== "BUSY") throw error;
      process.stdout.write(\`busyAfterMs=\${Math.round(performance.now() - start)}\\n\`);
    }
  `);
  const busyMatch = /busyAfterMs=(\d+)/u.exec(busy.stdout);
  assert.ok(busyMatch !== null, `the worker reports BUSY: ${JSON.stringify(busy.stdout)}`);
  const busyAfterMs = Number(busyMatch[1]);
  assert.ok(busyAfterMs >= 1800, `BUSY after ${busyAfterMs} ms, before the 2 s deadline`);
  assert.ok(busyAfterMs < 5000, `BUSY after ${busyAfterMs} ms, far past the 2 s deadline`);
  const waiting = worker(dir, 'mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false })');
  await sleep(100);
  held.child.kill("SIGKILL");
  assert.deepEqual(await held.result, [null, "SIGKILL"]);
  await waiting;
  assert.equal(read(dir, "a").enabled, false);

  const first = join(dir, "first", "bridge-data");
  assert.deepEqual(readPoolState(first).accounts, []);
  assert.equal(statSync(first).mode & 0o777, 0o700);
  assert.throws(() => readFileSync(join(first, shared)), { code: "ENOENT" });
});

function injectRenameFailure(filename, fn) {
  const original = fs.renameSync;
  fs.renameSync = (source, dest) => {
    if (basename(dest) === filename) throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
    return original(source, dest);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(fn, { code: "IO_ERROR" });
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

test("reconciliation commit survives a mirror rename failure and an old patch cannot revive it", (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const mark = (until) => {
    const ledger = loadPoolLedger(dir);
    markAccountQuotaCooldown(ledger, "a", until, "quota exhausted", "gemini-carbon");
    saveLedger(dir, ledger);
  };
  mark(windowEnd);
  const old = loadPoolLedger(dir);
  const reconcile = (until) => {
    const ledger = loadPoolLedger(dir);
    assert.ok(reconcileAccountQuotaCooldown(ledger, "a", { geminiResetAtMs: until, threePartyResetAtMs: 0 }, 0, now));
    saveLedger(dir, ledger);
  };
  injectRenameFailure(shared, () => reconcile(windowEnd - 1_000));
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd);
  injectRenameFailure(overlay, () => reconcile(windowEnd - 1_000));
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd - 1_000);
  assert.equal(json(dir, overlay).accounts.a.cooldownUntilMs, windowEnd);
  injectRenameFailure(overlay, () => reconcile(0));
  assert.equal(read(dir, "a").cooldownUntilMs, 0);
  assert.equal(json(dir, overlay).accounts.a.cooldownUntilMs, windowEnd);
  markAccountQuotaCooldown(old, "a", windowEnd, "quota exhausted", "gemini-carbon");
  rememberConversation(old, "kept", "a");
  saveLedger(dir, old);
  assert.equal(read(dir, "a").cooldownUntilMs, 0);
  assert.equal(json(dir, pins).conversations.kept, "a");
  mark(windowEnd);
  const probe = loadPoolLedger(dir);
  mark(windowEnd + 5_000);
  assert.ok(reconcileAccountQuotaCooldown(probe, "a", { geminiResetAtMs: 0, threePartyResetAtMs: 0 }));
  saveLedger(dir, probe);
  assert.equal(read(dir, "a").cooldownUntilMs, windowEnd + 5_000);
});

test("keeper preserves order and only invalidates the satellite fields the owner changed", (t) => {
  const dir = fixture(t, ["a", "b", "c"]);
  const satellite = fixture(t);
  writeFileSync(join(satellite, "pool-satellite"), "");
  writeFileSync(join(dir, shared), JSON.stringify({ accounts: {
    a: { priority: 10 }, b: { priority: 20 }, c: { priority: 0 },
  }, conversations: { earlier: "a" } }));
  const sync = () => {
    const temp = join(satellite, ".keeper");
    writeFileSync(temp, readFileSync(join(dir, shared)));
    fs.renameSync(temp, join(satellite, shared));
  };
  sync();
  addHome(satellite, "local-only");
  // §3.1 «Локальные аккаунты спутника»: the satellite's own HOME outside the
  // owner's list follows the canonical positions, marked localOnly.
  assert.deepEqual(readPoolState(satellite).accounts.map(({ label, locallyAvailable, localOnly }) =>
    [label, locallyAvailable, localOnly]),
  [["b", false, false], ["a", true, false], ["c", false, false], ["local-only", true, true]]);
  bootstrap(dir);
  sync();
  assert.throws(() => mutatePoolState(satellite, { kind: "unpark", label: "a" }), { code: "READ_ONLY" });
  const original = readFileSync(join(satellite, shared), "utf8");
  const ledger = loadPoolLedger(satellite);
  markAccountCooldown(ledger, "a", windowEnd, "session start failed");
  markAccountQuotaCooldown(ledger, "a", windowEnd + 1000, "quota exhausted", "claude-sonnet");
  markAccountCooldown(ledger, "a", TOS_DISABLED_COOLDOWN_UNTIL_MS, "validation required");
  markAccountIneligible(ledger, "a", { parkedReason: "validation-required" });
  saveLedger(satellite, ledger);
  assert.equal(readFileSync(join(satellite, shared), "utf8"), original);
  assert.equal(read(satellite, "a").parkedUntilMs, TOS_DISABLED_COOLDOWN_UNTIL_MS);
  assert.deepEqual(json(satellite, overlay).accounts.a.fieldVersions.parked, { adminEpoch: 0, fieldRev: 0, localRev: 1 });
  mutatePoolState(dir, { kind: "unpark", label: "a" });
  sync();
  assert.equal(read(satellite, "a").parkedReason, undefined);
  assert.equal(read(satellite, "a").parkedUntilMs, 0);
  assert.equal(read(satellite, "a").wholeAccountCooldownUntilMs, windowEnd);
  assert.equal(read(satellite, "a").quotaCooldowns["3p"], windowEnd + 1000);
  mutatePoolState(dir, { kind: "clearCooldown", label: "a", group: "3p" });
  sync();
  assert.equal(read(satellite, "a").cooldownUntilMs, windowEnd);
  assert.equal(read(satellite, "a").quotaCooldowns?.["3p"] ?? 0, 0);
  assert.equal(json(satellite, pins).conversations.earlier, "a");

  const stale = loadPoolLedger(satellite);
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: true });
  sync();
  markAccountQuotaCooldown(stale, "a", windowEnd + 2_000, "quota exhausted", "claude-sonnet");
  saveLedger(satellite, stale);
  assert.equal(read(satellite, "a").quotaCooldowns?.["3p"] ?? 0, 0);
});

test("spawn is synchronous under the lock and disable invalidates attempts from an older epoch", async (t) => {
  const dir = fixture(t);
  bootstrap(dir);
  const start = background(t, dir, `
    const lease = { label:"a", enabledEpoch:0, attemptId:"attempt" };
    withAccountSpawnGate(dir, lease, (lease, canonicalDir) => {
      spawn(process.execPath, ["-e", ""], { stdio:"ignore" });
      writeFileSync(join(canonicalDir, "spawned"), lease.attemptId);
      process.stdout.write("ready\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    });
  `);
  await ready(start.child);
  const revoke = worker(dir, `
    mutatePoolState(dir, { kind:"setEnabled", label:"a", enabled:false });
    if (readFileSync(join(dir,"spawned"),"utf8") !== "attempt") process.exitCode = 1;
  `);
  await revoke;
  assert.deepEqual(await start.result, [0, null]);
  const attempt = { label: "a", enabledEpoch: 0, attemptId: "stale" };
  const mustNotSpawn = () => assert.fail("spawn called with a revoked attempt");
  assert.throws(() => withAccountSpawnGate(dir, attempt, mustNotSpawn), { code: "AGY_ACCOUNT_DISABLED" });
  mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: true });
  assert.throws(() => withAccountSpawnGate(dir, attempt, mustNotSpawn), { code: "AGY_ACCOUNT_DISABLED" });
  assert.throws(() => withAccountSpawnGate(dir, { ...attempt, enabledEpoch: 2, install: "old" }, mustNotSpawn),
    { code: "AGY_ACCOUNT_DISABLED" });
  const child = withAccountSpawnGate(dir, { ...attempt, enabledEpoch: 2, attemptId: "fresh" },
    () => spawn(node, ["-e", ""], { stdio: "ignore" }));
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("loadLedger waits for the pool lock, so its legacy pin migration cannot overwrite a locked writer's pins", async (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, shared), JSON.stringify({ accounts: { a: {} }, conversations: { "c-legacy": "a" } }));
  const go = join(dir, "go");
  // A writer under the lock reads the local pins, then saves its own pin later.
  const held = background(t, dir, `
    withAccountsLock(dir, (locked) => {
      const path = join(locked, "conversations-state.json");
      let pins = {};
      try { pins = JSON.parse(readFileSync(path, "utf8")).conversations ?? {}; } catch {}
      process.stdout.write("ready\\n");
      const cell = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        try { readFileSync(value); break; } catch {}
        Atomics.wait(cell, 0, 0, 20);
      }
      writeFileSync(path, JSON.stringify({ conversations: { ...pins, "c-holder": "a" } }));
    });
  `, go);
  await ready(held.child);
  const loader = spawn(node, ["--input-type=module", "-e", `
    import { loadLedger } from "./src/accounts.ts";
    const [dir] = process.argv.slice(1);
    process.stdout.write("loading\\n");
    const ledger = loadLedger(dir);
    process.stdout.write(JSON.stringify(ledger.conversations) + "\\n");
  `, dir], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  loader.stdout.on("data", (data) => { out += data; });
  const loaded = once(loader, "exit");
  t.after(() => {
    if (loader.exitCode === null && loader.signalCode === null) loader.kill("SIGKILL");
    return loaded;
  });
  await once(loader.stdout, "data");
  // Without the lock the loader finishes its migration write within this window.
  await Promise.race([loaded, sleep(1000)]);
  writeFileSync(go, "");
  assert.deepEqual(await held.result, [0, null]);
  assert.deepEqual(await loaded, [0, null]);
  const result = JSON.parse(out.split("\n").filter(Boolean).at(-1));
  assert.deepEqual(result, { "c-legacy": "a", "c-holder": "a" }, "loadLedger sees the locked writer's pin");
  assert.deepEqual(json(dir, pins).conversations, { "c-legacy": "a", "c-holder": "a" }, "both pins survive on disk");
});

test("without node:sqlite every pool operation fails with the minimum Node version and writes nothing", async (t) => {
  const runtimes = {
    "the module behind a flag": "process.getBuiltinModule = ((get) => (id) => id === 'node:sqlite' ? undefined : get(id))(process.getBuiltinModule);",
    "an unknown builtin module": "process.getBuiltinModule = ((get) => (id) => { if (id === 'node:sqlite') throw Object.assign(new TypeError('No such built-in module: node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' }); return get(id); })(process.getBuiltinModule);",
    "no process.getBuiltinModule": "delete process.getBuiltinModule;",
  };
  const operations = `
    import { withAccountsLock } from "./src/pool-files.ts";
    import { mutatePoolState, readPoolState } from "./src/pool-state.ts";
    import { loadLedger, saveLedger } from "./src/accounts.ts";
    import { toPoolError } from "./src/pool-ops.ts";
    const [dir] = process.argv.slice(1);
    const results = {};
    for (const [name, run] of Object.entries({
      lock: () => withAccountsLock(dir, () => "ran unlocked"),
      mutate: () => mutatePoolState(dir, { kind: "setEnabled", label: "a", enabled: false }),
      read: () => readPoolState(dir),
      loadLedger: () => loadLedger(dir),
      save: () => saveLedger(dir, {
        accounts: { a: { lastUsedMs: 1 } }, conversations: { c: "a" }, dirtyLabels: new Set(["a"]), dirtyPins: new Set(["c"]),
        overlayStamps: new Map(), dirtyStringStamps: new Map(), dirtyCooldownStamps: new Map(), reconciledCooldownLabels: new Set(),
      }),
    })) {
      try { run(); results[name] = { ok: true }; }
      catch (error) { results[name] = { code: error.code, message: error.message, rpc: toPoolError(error) }; }
    }
    process.stdout.write(JSON.stringify({ version: process.version, results }));
  `;
  for (const [runtime, patch] of Object.entries(runtimes)) {
    const dir = fixture(t);
    const before = JSON.stringify({ accounts: { a: { priority: 10 } } });
    writeFileSync(join(dir, shared), before);
    const { stdout } = await runFile(node, [
      "--import", `data:text/javascript,${encodeURIComponent(patch)}`,
      "--input-type=module", "-e", operations, dir,
    ], { cwd });
    const { version, results } = JSON.parse(stdout);
    assert.deepEqual(Object.keys(results), ["lock", "mutate", "read", "loadLedger", "save"]);
    for (const [name, result] of Object.entries(results)) {
      const where = `${runtime}: ${name}`;
      assert.equal(result.code, "IO_ERROR", where);
      assert.equal(
        result.message,
        `account pool requires Node >= 22.18.0 (22.x) or >= 23.6.0 (node:sqlite and type stripping without a flag); running ${version}`,
        where,
      );
      assert.deepEqual(result.rpc, { code: "IO_ERROR", message: result.message }, `${where}: RPC keeps the version`);
    }
    assert.equal(readFileSync(join(dir, shared), "utf8"), before, `${runtime}: no unlocked write`);
    assert.throws(() => statSync(join(dir, "accounts-state.lock.sqlite")), { code: "ENOENT" }, runtime);
    assert.throws(() => statSync(join(dir, pins)), { code: "ENOENT" }, runtime);
  }

  // An ordinary failure to open the lock file is not reported as a Node version problem.
  const dir = fixture(t);
  mkdirSync(join(dir, "accounts-state.lock.sqlite"));
  let caught;
  try { withAccountsLock(dir, () => "ran unlocked"); } catch (error) { caught = error; }
  assert.equal(caught?.code, "IO_ERROR");
  assert.equal(caught.message, "Could not open the account pool lock");
  assert.deepEqual(toPoolError(caught), { code: "IO_ERROR", message: "Could not open the account pool lock" });
});

test("scripts on a Node below the minimum name it before any .ts import, and every place states the same minimum", async (t) => {
  const minimum = ">= 22.18.0 (22.x) or >= 23.6.0";
  const message = (version) =>
    `account pool requires Node ${minimum} (node:sqlite and type stripping without a flag); running v${version}`;
  const {
    POOL_MIN_NODE: scriptsMinimum,
    poolNodeSupported,
    poolNodeVersionMessage: scriptsMessage,
  } = await import("./scripts/node-version.mjs");
  const { POOL_MIN_NODE: bridgeMinimum, poolNodeVersionMessage: bridgeMessage } = await import("./src/pool-files.ts");
  assert.equal(scriptsMinimum, minimum);
  assert.equal(bridgeMinimum, minimum);
  assert.equal(scriptsMessage("v22.17.0"), message("22.17.0"));
  assert.equal(bridgeMessage("v22.17.0"), message("22.17.0"));
  assert.ok(
    readFileSync(script("src/acp-shim.mjs"), "utf8").includes(`const POOL_MIN_NODE = ${JSON.stringify(minimum)};`),
    "the shim states the same minimum",
  );
  const engines = JSON.parse(readFileSync(script("package.json"), "utf8")).engines.node;
  assert.equal(engines, ">=22.18.0 <23 || >=23.6.0");
  const lock = JSON.parse(readFileSync(script("package-lock.json"), "utf8"));
  assert.equal(lock.packages[""].engines.node, engines);
  for (const [version, ok] of Object.entries({
    "18.19.1": false, "20.19.0": false, "22.13.0": false, "22.17.1": false, "22.18.0": true, "22.20.0": true,
    "23.0.0": false, "23.5.9": false, "23.6.0": true, "23.11.1": true, "24.0.0": true, "25.1.0": true,
  })) {
    assert.equal(poolNodeSupported(version), ok, version);
  }

  // The preload pins the version and makes every .ts load fail the way a Node
  // without type stripping does, so a check placed after the import shows up.
  const preload = (version) => `
    import { registerHooks } from "node:module";
    Object.defineProperty(process, "version", { value: "v${version}" });
    Object.defineProperty(process.versions, "node", { value: "${version}" });
    registerHooks({
      load(url, context, next) {
        if (url.endsWith(".ts")) {
          throw Object.assign(new TypeError(\`Unknown file extension ".ts" for \${url}\`), { code: "ERR_UNKNOWN_FILE_EXTENSION" });
        }
        return next(url, context);
      },
    });
  `;
  const run = (args) =>
    new Promise((resolve) => {
      execFile(node, args, { cwd }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    });
  const parent = mkdtempSync(join(tmpdir(), "agy-node-min-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDir = join(parent, "bridge-data");
  const scripts = {
    "add-account": ["--label", "n1", "--data-dir", dataDir],
    "import-accounts": ["--file", join(parent, "tokens.json"), "--label", "n1", "--data-dir", dataDir],
  };
  for (const [name, args] of Object.entries(scripts)) {
    for (const version of ["22.17.1", "23.5.0", "22.12.0", "20.19.0"]) {
      const where = `${name} on ${version}`;
      const result = await run([
        "--import", `data:text/javascript,${encodeURIComponent(preload(version))}`,
        script(`scripts/${name}.mjs`), ...args,
      ]);
      assert.equal(result.code, 1, where);
      assert.equal(result.stderr, `${name}: ${message(version)}\n`, where);
      assert.equal(result.stdout, "", where);
      assert.throws(() => statSync(dataDir), { code: "ENOENT" }, `${where}: nothing written`);
    }
    // A supported version passes the check and reaches the script's own logic.
    const passed = await run([
      "--import", `data:text/javascript,${encodeURIComponent(preload("22.18.0").replace(/registerHooks\(\{[\s\S]*\}\);/u, ""))}`,
      script(`scripts/${name}.mjs`), "--data-dir", dataDir,
    ]);
    assert.ok(!`${passed.stdout}${passed.stderr}`.includes("requires Node"), `${name} on 22.18.0 passes the check`);
    assert.ok(!passed.stderr.includes("ERR_UNKNOWN_FILE_EXTENSION"), `${name} on 22.18.0 loads the .ts modules`);
    rmSync(dataDir, { recursive: true, force: true });
  }

  // A real old Node on this machine, when there is one, gives the same answer.
  const systemNode = "/usr/bin/node";
  let systemVersion = null;
  try {
    systemVersion = (await runFile(systemNode, ["-p", "process.versions.node"])).stdout.trim();
  } catch {}
  if (systemVersion === null || poolNodeSupported(systemVersion)) {
    t.diagnostic(`no unsupported Node at ${systemNode} (${systemVersion ?? "absent"}): real-runtime check skipped`);
    return;
  }
  for (const [name, args] of Object.entries(scripts)) {
    const result = await new Promise((resolve) => {
      execFile(systemNode, [script(`scripts/${name}.mjs`), ...args], { cwd }, (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, stderr }));
    });
    assert.equal(result.code, 1, `${name} on ${systemNode}`);
    assert.equal(result.stderr, `${name}: ${message(systemVersion)}\n`, `${name} on ${systemNode}`);
    assert.throws(() => statSync(dataDir), { code: "ENOENT" }, `${name} on ${systemNode}: nothing written`);
  }
});

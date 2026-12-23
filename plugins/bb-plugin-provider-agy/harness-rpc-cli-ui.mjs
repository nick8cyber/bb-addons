/**
 * Integration tests for the pool RPC, CLI and settings section (account pool spec §7, §8):
 * - Client bundle / source isolation (no node:*, spawn, fs, sqlite, or credentials)
 * - Host entry (`dist/host.js`) + Server RPC (`dist/server.js`) with 2 fixture roots
 * - Host selection, offline/disconnected, satellite read-only & incomplete inventory
 * - First `status` before `bridge-data` exists, privacy/zero-leak, expectedRevision/STALE_REVISION
 * - Refresh job worker retention lease, dedup/BUSY, survival across worker stop, 15m TTL, crash recovery
 * - CLI `bb provider-agy-pool` exit codes (0/1/2), JSON shapes, `--`, `config [get]`, coexistence
 * - Settings UI (`dist/app.js`) mounting, interactions, STALE_REVISION retry, stale quotas,
 *   client-side timer tick, and live UI -> host -> bridge routing without restart
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { basename } from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, test as nodeTest } from "node:test";
import { pathToFileURL } from "node:url";

// The root hook below exits forcibly (live handles would keep the process up),
// before node:test can set its own failure exit code. Count failures here:
// a failed test or subtest body (afterEach sees `passed === false`) and a
// throwing per-test `t.after` cleanup, which afterEach does not see.
let failedChecks = 0;
afterEach((t) => {
  if (!t.passed) failedChecks++;
});
function test(name, fn) {
  return nodeTest(name, (t) => {
    const register = t.after.bind(t);
    t.after = (hook) => register(async (...args) => {
      try {
        return await hook(...args);
      } catch (error) {
        failedChecks++;
        throw error;
      }
    });
    return fn(t);
  });
}

after(() => {
  process.stdin.pause();
  process.stdin.unref?.();
  process.stdin.destroy();
  setImmediate(() => process.exit(failedChecks > 0 ? 1 : process.exitCode || 0));
});
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { clickElement, createMinimalDom, findAll, findByAriaLabel, setInputValue } from "./harness-fake-dom.mjs";
import { registerPoolCli } from "./src/cli.ts";
import { createPoolDispatcher, registerPoolRpc } from "./src/rpc.ts";
import { markAccountIneligible, markAccountQuotaCooldown, saveLedger } from "./src/accounts.ts";
import { readPoolState, mutatePoolState, loadPoolLedger } from "./src/pool-state.ts";
import { startRefreshJob } from "./src/pool-usage.ts";

const require = createRequire(import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${label}`);
    await sleep(20);
  }
}

/** §8: every call of the settings section except the machine list names its machine. */
function assertCallsNameHost(calls) {
  assert.deepEqual(
    calls.filter((c) => c.method !== "agy-pool.v1.hosts" && !c.input.hostId).map(({ method, input }) => ({ method, input })),
    [],
    "every section call except hosts carries hostId",
  );
}

function usagePayload(geminiRem = 0.8, claudeRem = 0.6) {
  const future5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 5 * 86_400_000).toISOString();
  return {
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: geminiRem,
                reset_time: future5h,
              },
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: geminiRem,
                reset_time: future7d,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: claudeRem,
                reset_time: future5h,
              },
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: claudeRem,
                reset_time: future7d,
              },
            ],
          },
        ],
      },
    },
  };
}

function makeFakeProbeBin(dir) {
  const script = join(dir, "fake-probe.mjs");
  const wrapper = join(dir, "fake-agy-probe");
  const ctlFile = join(dir, "probe-ctl.json");
  const logFile = join(dir, "probe-log.ndjson");
  writeFileSync(ctlFile, JSON.stringify({}));
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
const ctl = (() => { try { return JSON.parse(readFileSync(${JSON.stringify(ctlFile)}, "utf8")); } catch { return {}; } })();
const label = basename(process.env.HOME || "");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ label, argv: process.argv.slice(2) }) + "\\n");
if (ctl.delayMs) await new Promise((r) => setTimeout(r, ctl.delayMs));
if (ctl.failLabels?.includes(label)) { process.stderr.write("probe failed\\n"); process.exit(1); }
const payload = ctl.payloadByLabel?.[label] ?? ctl.defaultPayload;
if (!payload) process.exit(1);
process.stdout.write(JSON.stringify(payload) + "\\n");
`,
  );
  writeFileSync(wrapper, `#!/usr/bin/env bash\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { wrapper, ctlFile, logFile };
}

function createBridgeAccounts(bridgeDataDir, labels) {
  for (const label of labels) {
    const tokenDir = join(bridgeDataDir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, "antigravity-oauth-token"), JSON.stringify({ access_token: `tok-${label}` }));
  }
}

async function importBuiltHostAndServer() {
  const hostMod = await import(pathToFileURL(join(process.cwd(), "dist", "host.js")).href);
  const serverMod = await import(pathToFileURL(join(process.cwd(), "dist", "server.js")).href);
  return {
    hostEntry: hostMod.default,
    providerBridge: hostMod.experimental_providerBridge,
    serverPlugin: serverMod.default,
  };
}

function makeHostResponse(overrides = {}) {
  return {
    id: "host-1",
    name: "Host 1",
    status: "connected",
    type: "persistent",
    maxPermissionMode: "full",
    createdAt: 0,
    updatedAt: 0,
    lastSeenAt: null,
    lastRejectedProtocolVersion: null,
    machineProviderId: null,
    lifecycle: { phase: "active", message: null, pendingLog: "", suspendedAt: null, teardown: null },
    ...overrides,
  };
}

async function validateStandardSchema(schema, value, phase) {
  const res = await schema["~standard"].validate(value);
  if (res.issues !== undefined) {
    throw new experimental_PluginRpcCallError({
      code: phase === "input" ? "invalid_input" : "invalid_output",
      message: `rpc ${phase} validation failed`,
    });
  }
  return res.value;
}

function createServerHarness({ sdk, experimental_callHostRpc }) {
  const rpcMethods = new Map();
  const registrations = {
    settingsDescriptors: null,
    providerRegistrations: [],
    cli: null,
  };
  const bb = {
    pluginId: "provider-agy",
    settings: {
      define: (d) => { registrations.settingsDescriptors = d; },
    },
    providers: {
      register: (p) => { registrations.providerRegistrations.push(p); },
    },
    rpc: {
      register: (contract, handlers) => {
        for (const [name, methodContract] of Object.entries(contract)) {
          rpcMethods.set(name, { contract: methodContract, handler: handlers[name] });
        }
      },
    },
    cli: {
      register: (cli) => { registrations.cli = cli; },
    },
    hosts: {
      experimental_client: ({ contract }) => ({
        call: async (method, input, opts) => {
          const entry = contract[method];
          if (!entry) throw new Error(`Unknown host method: ${method}`);
          const validIn = await validateStandardSchema(entry.input, input, "input");
          const rawOut = await experimental_callHostRpc({ method, input: validIn, hostId: opts.hostId });
          return await validateStandardSchema(entry.output, rawOut, "output");
        },
      }),
    },
    sdk,
  };
  const harness = {
    registrations,
    callRpc: async (method, input) => {
      const reg = rpcMethods.get(method);
      if (!reg) throw new Error(`Unknown RPC method: ${method}`);
      const validIn = await validateStandardSchema(reg.contract.input, input, "input");
      const rawOut = await reg.handler(validIn);
      return await validateStandardSchema(reg.contract.output, rawOut, "output");
    },
    runCli: async (argv, ctx = {}) => {
      if (!registrations.cli) throw new Error("CLI not registered");
      return await registrations.cli.run(argv, ctx);
    },
  };
  return { bb, harness };
}

function wireServerWithHostEntries(options) {
  const hostHarnesses = new Map();
  for (const [hostId, cfg] of Object.entries(options.hosts)) {
    const harness = experimental_createHostEntryHarness(options.hostEntry, {
      experimental_paths: {
        dataDir: cfg.hostDataDir,
        tempDir: cfg.tempDir,
      },
    });
    hostHarnesses.set(hostId, harness);
  }

  const fake = createServerHarness({
    sdk: {
      hosts: {
        list: async () => options.hostList(),
      },
    },
    experimental_callHostRpc: async ({ method, input, hostId }) => {
      const target = hostHarnesses.get(hostId);
      if (!target) throw new Error(`No fake host harness for ${hostId}`);
      return await target.experimental_call(method, input);
    },
  });

  if (options.fastCliPoll) {
    const dispatch = registerPoolRpc(fake.bb);
    registerPoolCli(fake.bb, dispatch, {
      refreshPollIntervalMs: 25,
      refreshPollDeadlineMs: 1_000,
    });
  } else {
    options.serverPlugin(fake.bb);
  }

  return { fake, hostHarnesses };
}

// ---------------------------------------------------------------------------
// 1. Client isolation & bundle check
// ---------------------------------------------------------------------------

test("Client source and dist/app.js bundle have zero server/fs/spawn/credential imports", () => {
  const appMeta = JSON.parse(readFileSync(join(process.cwd(), "dist", "app.meta.json"), "utf8"));
  assert.ok(appMeta.runtimeSlots.includes("react"), "app.meta.json includes react runtime slot");
  assert.ok(appMeta.runtimeSlots.includes("jsxRuntime"));
  assert.ok(appMeta.runtimeSlots.includes("pluginSdkApp"));

  const clientFiles = [
    "app.tsx",
    "src/AgyAccountPoolSection.tsx",
    "src/AgyAccountRow.tsx",
    "src/pool-contracts.ts",
    "dist/app.js",
  ];
  const forbiddenPatterns = [
    /node:fs/u,
    /node:child_process/u,
    /node:sqlite/u,
    /node:path/u,
    /node:os/u,
    /accounts-state\.json/u,
    /accounts-overlay\.json/u,
    /DatabaseSync/u,
    /pool-state/u,
    /pool-usage/u,
    /pool-files/u,
    /acp-wrapper/u,
    /provider-bridge/u,
  ];
  for (const rel of clientFiles) {
    const body = readFileSync(join(process.cwd(), rel), "utf8");
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(body), false, `${rel} must not match ${pat}`);
    }
  }
  for (const rel of ["app.tsx", "src/AgyAccountPoolSection.tsx", "src/AgyAccountRow.tsx", "src/pool-contracts.ts"]) {
    const body = readFileSync(join(process.cwd(), rel), "utf8");
    assert.equal(/antigravity-oauth-token/u.test(body), false, `${rel} must not mention token file`);
  }
});

// ---------------------------------------------------------------------------
// 2. Host entry, RPC routing, two fixture roots, satellite & privacy
// ---------------------------------------------------------------------------

test("Host entry + RPC: first status before bridge-data, host selection, satellite read-only, privacy & STALE_REVISION", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-rpc-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ownerRoot = join(root, "owner");
  const satRoot = join(root, "satellite");
  mkdirSync(join(ownerRoot, "host-data"), { recursive: true });
  mkdirSync(join(satRoot, "host-data"), { recursive: true });

  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();

  let hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Machine", status: "connected" }),
  ];

  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList: () => hosts,
    hosts: {
      "host-owner": {
        hostDataDir: join(ownerRoot, "host-data"),
        tempDir: join(ownerRoot, "tmp"),
      },
      "host-sat": {
        hostDataDir: join(satRoot, "host-data"),
        tempDir: join(satRoot, "tmp"),
      },
    },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  // First status BEFORE bridge-data exists creates sibling bridge-data (0700) and does NOT create accounts-state.json
  const ownerBridgeDir = join(ownerRoot, "bridge-data");
  assert.equal(existsSync(ownerBridgeDir), false);

  const firstStatus = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(firstStatus.ok, true);
  assert.equal(firstStatus.value.hostId, "host-owner");
  assert.equal(firstStatus.value.role, "owner");
  assert.equal(firstStatus.value.routingRevision, 0);
  assert.deepEqual(firstStatus.value.config, { accountSelection: "lru", switchThreshold: 0.98 });
  assert.deepEqual(firstStatus.value.accounts, []);
  assert.equal(existsSync(ownerBridgeDir), true);
  assert.equal(statSync(ownerBridgeDir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(ownerBridgeDir, "accounts-state.json")), false);

  // Host selection rules: 2 connected -> HOST_REQUIRED (without leaking other host ids/names)
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Secret Name", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Sat Secret Name", status: "connected" }),
  ];
  const reqErr = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(reqErr.ok, false);
  assert.equal(reqErr.error.code, "HOST_REQUIRED");
  assert.equal(reqErr.error.message.includes("Owner Secret Name"), false);
  assert.equal(reqErr.error.message.includes("Sat Secret Name"), false);
  assert.equal(reqErr.error.message.includes("host-owner"), false, "HOST_REQUIRED names no host id");
  assert.equal(reqErr.error.message.includes("host-sat"), false, "HOST_REQUIRED names no host id");

  // 1 connected + 1 disconnected -> auto-selects the single connected host
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner Secret Name", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Sat Secret Name", status: "disconnected" }),
  ];
  const autoSingle = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(autoSingle.ok, true);
  assert.equal(autoSingle.value.hostId, "host-owner");

  // Explicit disconnected hostId -> HOST_UNAVAILABLE
  const disconnErr = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-sat" });
  assert.equal(disconnErr.ok, false);
  assert.equal(disconnErr.error.code, "HOST_UNAVAILABLE");

  // 0 connected hosts -> HOST_UNAVAILABLE
  hosts = [makeHostResponse({ id: "host-owner", name: "Owner", status: "disconnected" })];
  const noHostErr = await fake.harness.callRpc("agy-pool.v1.status", {});
  assert.equal(noHostErr.ok, false);
  assert.equal(noHostErr.error.code, "HOST_UNAVAILABLE");

  // Restore both connected for owner + satellite fixture test
  hosts = [
    makeHostResponse({ id: "host-owner", name: "Owner", status: "connected" }),
    makeHostResponse({ id: "host-sat", name: "Satellite", status: "connected" }),
  ];

  // RPC schema errors normalize to INVALID_ARGUMENT (never throw)
  const badKey = await fake.harness.callRpc("agy-pool.v1.config.set", {
    hostId: "host-owner",
    key: "accountSelection",
    value: 0.5,
  });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.error.code, "INVALID_ARGUMENT");

  const extraField = await fake.harness.callRpc("agy-pool.v1.account.move", {
    hostId: "host-owner",
    label: "a1",
    position: 1,
    extraBadKey: true,
  });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error.code, "INVALID_ARGUMENT");
  const extraTierField = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a1",
    tier: 2,
    priority: 2,
  });
  assert.equal(extraTierField.ok, false);
  assert.equal(extraTierField.error.code, "INVALID_ARGUMENT");
  const removedMethod = await fake.harness.callRpc("agy-pool.v1.account.setPriority", {
    hostId: "host-owner",
    label: "a1",
    priority: 1,
  }).catch((error) => ({ thrown: error }));
  assert.notEqual(removedMethod?.ok, true);

  // Seed owner accounts with sensitive lastError, custom parkedReason, and group cooldown
  createBridgeAccounts(ownerBridgeDir, ["a1", "a2", "a3"]);
  mutatePoolState(ownerBridgeDir, { kind: "setPoolConfig", key: "accountSelection", value: "stay" });
  const ledger = loadPoolLedger(ownerBridgeDir);
  const now = Date.now();
  markAccountIneligible(ledger, "a1", {
    lastError: "RAW_SECRET_ERROR /srv/secret/path token=abc123",
    parkedReason: "custom-internal-reason",
  });
  markAccountIneligible(ledger, "a2", {
    parkedReason: "tos-disabled",
    cooldownUntilMs: 9999999999999,
  });
  markAccountQuotaCooldown(ledger, "a3", now + 600_000, "quota reached", "claude-opus-5-5");
  saveLedger(ownerBridgeDir, ledger);

  const ownerStatus = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-owner" });
  assert.equal(ownerStatus.ok, true);
  const jsonStr = JSON.stringify(ownerStatus);
  assert.equal(jsonStr.includes("RAW_SECRET_ERROR"), false);
  assert.equal(jsonStr.includes("custom-internal-reason"), false);
  assert.equal(jsonStr.includes("tok-a1"), false);
  const a1View = ownerStatus.value.accounts.find((a) => a.label === "a1");
  assert.equal(a1View.parkedReason, "other");
  assert.equal(ownerStatus.value.accounts.find((a) => a.label === "a2").parkedReason, "tos-disabled");

  // Unpark & clear-cooldown + expectedRevision / STALE_REVISION
  const unparked = await fake.harness.callRpc("agy-pool.v1.account.unpark", {
    hostId: "host-owner",
    label: "a1",
  });
  assert.equal(unparked.ok, true);
  assert.equal(unparked.value.accounts.find((a) => a.label === "a1").parkedReason, null);

  const cleared = await fake.harness.callRpc("agy-pool.v1.account.clearCooldown", {
    hostId: "host-owner",
    label: "a3",
    group: "3p",
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.value.accounts.find((a) => a.label === "a3").cooldownUntilMs["3p"], 0);

  const rev = cleared.value.routingRevision;
  const reordered = await fake.harness.callRpc("agy-pool.v1.account.reorder", {
    hostId: "host-owner",
    labels: ["a3", "a1", "a2"],
    expectedRevision: rev,
  });
  assert.equal(reordered.ok, true);
  assert.deepEqual(
    reordered.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 10]],
  );
  // AccountView carries position and tier, never the stored `priority` name.
  for (const view of reordered.value.accounts) assert.equal(Object.hasOwn(view, "priority"), false);

  // Stale expectedRevision rejected cleanly
  const staleRes = await fake.harness.callRpc("agy-pool.v1.account.setEnabled", {
    hostId: "host-owner",
    label: "a1",
    enabled: false,
    expectedRevision: rev,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, "STALE_REVISION");

  // Tier and position are separate RPCs: setTier changes only the tier, move only positions.
  const tierRev = reordered.value.routingRevision;
  const tiered = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a2",
    tier: 3,
    expectedRevision: tierRev,
  });
  assert.equal(tiered.ok, true);
  assert.equal(tiered.value.routingRevision, tierRev + 1);
  assert.deepEqual(
    tiered.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 3]],
  );
  const staleTier = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
    hostId: "host-owner",
    label: "a2",
    tier: 4,
    expectedRevision: tierRev,
  });
  assert.equal(staleTier.ok, false);
  assert.equal(staleTier.error.code, "STALE_REVISION");
  for (const tier of [0, -1, 1.5, "2"]) {
    const bad = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
      hostId: "host-owner",
      label: "a2",
      tier,
    });
    assert.equal(bad.ok, false, `tier ${tier}`);
    assert.equal(bad.error.code, "INVALID_ARGUMENT");
    assert.match(bad.error.message, /account disable/u);
  }
  const moved = await fake.harness.callRpc("agy-pool.v1.account.move", {
    hostId: "host-owner",
    label: "a2",
    position: 1,
    expectedRevision: tiered.value.routingRevision,
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(
    moved.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a2", 1, 3], ["a3", 2, 10], ["a1", 3, 10]],
  );
  for (const position of [0, 4, 1.5]) {
    const bad = await fake.harness.callRpc("agy-pool.v1.account.move", {
      hostId: "host-owner",
      label: "a2",
      position,
    });
    assert.equal(bad.ok, false, `position ${position}`);
    assert.equal(bad.error.code, "INVALID_ARGUMENT");
  }
  const restored = await fake.harness.callRpc("agy-pool.v1.account.reorder", {
    hostId: "host-owner",
    labels: ["a3", "a1", "a2"],
  });
  assert.deepEqual(
    restored.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["a3", 1, 10], ["a1", 2, 10], ["a2", 3, 3]],
  );

  // Copy owner accounts-state.json to satellite with incomplete local inventory (only a1 and a3)
  const satBridgeDir = join(satRoot, "bridge-data");
  mkdirSync(satBridgeDir, { recursive: true });
  writeFileSync(join(satBridgeDir, "pool-satellite"), "1\n");
  writeFileSync(
    join(satBridgeDir, "accounts-state.json"),
    readFileSync(join(ownerBridgeDir, "accounts-state.json"), "utf8"),
  );
  createBridgeAccounts(satBridgeDir, ["a1", "a3"]);

  const satStatus = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "host-sat" });
  assert.equal(satStatus.ok, true);
  assert.equal(satStatus.value.role, "satellite");
  assert.deepEqual(
    satStatus.value.accounts.map((a) => ({
      label: a.label,
      position: a.position,
      tier: a.tier,
      locallyAvailable: a.locallyAvailable,
    })),
    [
      { label: "a3", position: 1, tier: 10, locallyAvailable: true },
      { label: "a1", position: 2, tier: 10, locallyAvailable: true },
      { label: "a2", position: 3, tier: 3, locallyAvailable: false },
    ],
  );
  assert.deepEqual(satStatus.value.accounts[2].activeGroups, []);

  // Satellite rejects shared mutations with READ_ONLY
  const satMut = await fake.harness.callRpc("agy-pool.v1.account.setEnabled", {
    hostId: "host-sat",
    label: "a1",
    enabled: false,
  });
  assert.equal(satMut.ok, false);
  assert.equal(satMut.error.code, "READ_ONLY");
  assert.match(satMut.error.message, /owner/i);
  for (const [method, input] of [
    ["agy-pool.v1.account.move", { label: "a1", position: 1 }],
    ["agy-pool.v1.account.setTier", { label: "a1", tier: 7 }],
  ]) {
    const res = await fake.harness.callRpc(method, { hostId: "host-sat", ...input });
    assert.equal(res.ok, false, method);
    assert.equal(res.error.code, "READ_ONLY", method);
  }
});

// ---------------------------------------------------------------------------
// 3. Refresh job lifecycle via Host Worker (retain lease, worker stop, 15m TTL, crash recovery)
// ---------------------------------------------------------------------------

test("Host refresh job: worker retention lease, dedup/BUSY, survives worker stop, 15m JOB_NOT_FOUND, crash recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-refresh-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["a1", "a2"]);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });

  const { wrapper, ctlFile } = makeFakeProbeBin(root);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  writeFileSync(
    ctlFile,
    JSON.stringify({
      delayMs: 180,
      defaultPayload: usagePayload(0.75, 0.45),
    }),
  );

  const { hostEntry } = await importBuiltHostAndServer();
  const worker1 = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(root, "tmp1") },
  });

  const started = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a1",
  });
  assert.equal(started.ok, true);
  assert.equal(started.value.status, "running");
  assert.equal(worker1.experimental_getRetainedWorkerLeaseCount(), 1);

  // Deduplication for same label, BUSY for different label
  const deduped = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a1",
  });
  assert.equal(deduped.ok, true);
  assert.equal(deduped.value.jobId, started.value.jobId);

  const busyRes = await worker1.experimental_call("agy-pool.v1.refresh", {
    hostId: "h1",
    label: "a2",
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.error.code, "BUSY");

  // Wait for completion and lease release
  await waitFor(async () => {
    const st = await worker1.experimental_call("agy-pool.v1.refresh.status", {
      hostId: "h1",
      jobId: started.value.jobId,
    });
    return st.ok && st.value.status === "completed";
  }, 5_000, "refresh job completion");
  // Poll loop is async, also wait briefly until lease count drops to 0
  await waitFor(() => worker1.experimental_getRetainedWorkerLeaseCount() === 0, 2_000, "lease release");

  // Simulate idle worker shutdown (dispose worker1), then start worker2 (e.g. minute 5)
  await worker1.experimental_dispose();
  const worker2 = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: hostDataDir, tempDir: join(root, "tmp2") },
  });
  t.after(() => worker2.experimental_dispose());

  const persisted = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: started.value.jobId,
  });
  assert.equal(persisted.ok, true);
  assert.equal(persisted.value.accounts[0].status, "updated");

  // 15-minute boundary expiration -> JOB_NOT_FOUND
  const jobsPath = join(bridgeDataDir, "accounts-refresh-jobs.json");
  const jobsJson = JSON.parse(readFileSync(jobsPath, "utf8"));
  jobsJson.jobs[started.value.jobId].completedAtMs = Date.now() - 15 * 60_000 - 1;
  writeFileSync(jobsPath, JSON.stringify(jobsJson));

  const expired = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: started.value.jobId,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, "JOB_NOT_FOUND");

  // Crash recovery: spawn child process that starts refresh job and gets SIGKILLed
  writeFileSync(ctlFile, JSON.stringify({ delayMs: 2_000, defaultPayload: usagePayload(0.8, 0.8) }));
  const crashScript = join(root, "crash-worker.mjs");
  writeFileSync(
    crashScript,
    `import { startRefreshJob } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
startRefreshJob(${JSON.stringify(bridgeDataDir)}, "h1", "a2");
await new Promise(() => {});
`,
  );
  const child = spawn(process.execPath, [crashScript], { stdio: "ignore" });
  await waitFor(() => {
    try {
      const j = JSON.parse(readFileSync(jobsPath, "utf8"));
      return Object.values(j.jobs).some((r) => r.job.status === "running");
    } catch {
      return false;
    }
  }, 4_000, "crash job started");
  const runningId = Object.entries(JSON.parse(readFileSync(jobsPath, "utf8")).jobs).find(
    ([, r]) => r.job.status === "running",
  )[0];
  child.kill("SIGKILL");
  await new Promise((r) => child.once("close", r));

  const recovered = await worker2.experimental_call("agy-pool.v1.refresh.status", {
    hostId: "h1",
    jobId: runningId,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.value.status, "completed");
  assert.equal(recovered.value.accounts[0].status, "failed");
  assert.equal(recovered.value.accounts[0].reason, "PROBE_FAILED");
});

// ---------------------------------------------------------------------------
// 4. CLI `bb provider-agy-pool`: exit codes (0/1/2), JSON shapes, `--`, coexistence
// ---------------------------------------------------------------------------

test("CLI bb provider-agy-pool: all subcommands, exit codes 0/1/2, --, config [get], refresh failure exit 1, coexistence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["-dash", "acc1", "acc2"]);

  const { wrapper, ctlFile } = makeFakeProbeBin(root);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const hostList = () => [
    makeHostResponse({ id: "h-main", name: "Main", status: "connected" }),
  ];

  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList,
    fastCliPoll: true,
    hosts: {
      "h-main": { hostDataDir, tempDir: join(root, "tmp") },
    },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  assert.equal(fake.harness.registrations.cli?.name, "provider-agy-pool");

  // Coexistence with built-in `pool` CLI command name
  assert.notEqual(fake.harness.registrations.cli?.name, "pool");
  assert.equal(fake.harness.registrations.cli?.name, "provider-agy-pool");

  // SDK parse error (`unknown_option`) -> exit 2 with { ok: false, error: { code: "unknown_option" } }
  const badOpt = await fake.harness.runCli(["status", "--json", "--bad"]);
  assert.equal(badOpt.exitCode, 2);
  const badOptJson = JSON.parse(badOpt.stdout);
  assert.equal(badOptJson.ok, false);
  assert.equal(badOptJson.error.code, "unknown_option");

  // Handler domain validation -> exit 2 with INVALID_ARGUMENT
  const badPosition = await fake.harness.runCli(["account", "move", "acc1", "0", "--json"]);
  assert.equal(badPosition.exitCode, 2);
  assert.equal(JSON.parse(badPosition.stdout).error.code, "INVALID_ARGUMENT");
  const outOfRange = await fake.harness.runCli(["account", "move", "acc1", "9", "--json"]);
  assert.equal(outOfRange.exitCode, 2);
  assert.equal(JSON.parse(outOfRange.stdout).error.code, "INVALID_ARGUMENT");
  // Tier 0 is rejected with a pointer to `account disable`; other bad tiers too, all with exit 2.
  const tierZero = await fake.harness.runCli(["account", "tier", "acc1", "0", "--json"]);
  assert.equal(tierZero.exitCode, 2);
  assert.equal(JSON.parse(tierZero.stdout).error.code, "INVALID_ARGUMENT");
  assert.match(JSON.parse(tierZero.stdout).error.message, /account disable/u);
  const tierZeroHuman = await fake.harness.runCli(["account", "tier", "acc1", "0"]);
  assert.equal(tierZeroHuman.exitCode, 2);
  assert.match(tierZeroHuman.stderr, /account disable/u);
  for (const bad of ["-1", "1.5", "2x", "1e2"]) {
    const res = await fake.harness.runCli(["account", "tier", "acc1", bad, "--json"]);
    assert.equal(res.exitCode, 2, `tier ${bad}`);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }
  // The former position command `account priority` is gone.
  const oldCommand = await fake.harness.runCli(["account", "priority", "acc1", "1", "--json"]);
  assert.equal(oldCommand.exitCode, 2);

  const badThreshold = await fake.harness.runCli([
    "config",
    "set",
    "switchThreshold",
    "98%",
    "--json",
  ]);
  assert.equal(badThreshold.exitCode, 2);
  assert.equal(JSON.parse(badThreshold.stdout).error.code, "INVALID_ARGUMENT");

  const badThresholdNaN = await fake.harness.runCli([
    "config",
    "set",
    "switchThreshold",
    "NaN",
    "--json",
  ]);
  assert.equal(badThresholdNaN.exitCode, 2);
  assert.equal(JSON.parse(badThresholdNaN.stdout).error.code, "INVALID_ARGUMENT");

  // Domain error ACCOUNT_NOT_FOUND -> exit 1
  const missingAcc = await fake.harness.runCli(["account", "enable", "no-such", "--json"]);
  assert.equal(missingAcc.exitCode, 1);
  assert.equal(JSON.parse(missingAcc.stdout).error.code, "ACCOUNT_NOT_FOUND");

  // `config` without verb == `config get`
  const cfgNoVerb = await fake.harness.runCli(["config", "--json"]);
  assert.equal(cfgNoVerb.exitCode, 0);
  assert.equal(JSON.parse(cfgNoVerb.stdout).value.config.accountSelection, "lru");

  const cfgSet = await fake.harness.runCli([
    "config",
    "set",
    "accountSelection",
    "spread",
    "--json",
  ]);
  assert.equal(cfgSet.exitCode, 0);
  assert.equal(JSON.parse(cfgSet.stdout).value.config.accountSelection, "spread");

  // Reorder with `--` for `-dash` label
  const reorderRes = await fake.harness.runCli([
    "account",
    "reorder",
    "--json",
    "--",
    "-dash",
    "acc2",
    "acc1",
  ]);
  assert.equal(reorderRes.exitCode, 0);
  assert.deepEqual(
    JSON.parse(reorderRes.stdout).value.accounts.map((a) => a.label),
    ["-dash", "acc2", "acc1"],
  );

  const moveRes = await fake.harness.runCli(["account", "move", "acc1", "1", "--json"]);
  assert.equal(moveRes.exitCode, 0);
  assert.deepEqual(
    JSON.parse(moveRes.stdout).value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 10]],
  );
  const tierRes = await fake.harness.runCli(["account", "tier", "acc2", "4", "--json"]);
  assert.equal(tierRes.exitCode, 0);
  const tierJson = JSON.parse(tierRes.stdout);
  assert.deepEqual(
    tierJson.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 4]],
  );
  assert.equal(tierJson.value.routingRevision, JSON.parse(moveRes.stdout).value.routingRevision + 1);
  const tierHuman = await fake.harness.runCli(["account", "tier", "acc2", "5"]);
  assert.equal(tierHuman.exitCode, 0);
  assert.match(tierHuman.stdout, /^#\tTier\tLabel/mu);
  assert.match(tierHuman.stdout, /^3\t5\tacc2\t/mu);
  // account list --json carries position and tier, no `priority`.
  const listJson = JSON.parse((await fake.harness.runCli(["account", "list", "--json"])).stdout);
  assert.deepEqual(listJson.value.accounts.map((a) => [a.label, a.position, a.tier]),
    [["acc1", 1, 10], ["-dash", 2, 10], ["acc2", 3, 5]]);
  assert.equal(listJson.value.accounts.some((a) => Object.hasOwn(a, "priority")), false);
  // Reorder keeps tiers.
  const reorderKeepsTier = JSON.parse((await fake.harness.runCli([
    "account", "reorder", "--json", "--", "acc2", "acc1", "-dash",
  ])).stdout);
  assert.deepEqual(reorderKeepsTier.value.accounts.map((a) => [a.label, a.tier]),
    [["acc2", 5], ["acc1", 10], ["-dash", 10]]);
  await fake.harness.runCli(["account", "reorder", "--json", "--", "acc1", "-dash", "acc2"]);
  await fake.harness.runCli(["account", "tier", "acc2", "10", "--json"]);

  const disRes = await fake.harness.runCli(["account", "disable", "acc2", "--json"]);
  assert.equal(disRes.exitCode, 0);
  assert.equal(
    JSON.parse(disRes.stdout).value.accounts.find((a) => a.label === "acc2").enabled,
    false,
  );

  // Refresh where all attempted accounts fail (no useful update + failed > 0) -> ok: true, exit 1
  writeFileSync(ctlFile, JSON.stringify({ failLabels: ["acc1", "-dash"] }));
  const refFail = await fake.harness.runCli(["refresh", "--json"]);
  assert.equal(refFail.exitCode, 1);
  const refFailJson = JSON.parse(refFail.stdout);
  assert.equal(refFailJson.ok, true);
  assert.equal(refFailJson.value.status, "completed");
  assert.ok(refFailJson.value.accounts.some((a) => a.status === "failed"));

  // Clear 5s throttle window in usage cache, then refresh success -> ok: true, exit 0
  const usagePath = join(bridgeDataDir, "accounts-usage.json");
  const uJson = JSON.parse(readFileSync(usagePath, "utf8"));
  uJson.accounts.acc1.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(usagePath, JSON.stringify(uJson));
  writeFileSync(ctlFile, JSON.stringify({ defaultPayload: usagePayload(0.85, 0.7) }));
  const refOk = await fake.harness.runCli(["refresh", "acc1", "--json"]);
  assert.equal(refOk.exitCode, 0);
  assert.equal(JSON.parse(refOk.stdout).value.accounts[0].status, "updated");

  // Human status output check
  const humanStatus = await fake.harness.runCli(["status"]);
  assert.equal(humanStatus.exitCode, 0);
  assert.match(humanStatus.stdout, /Host: h-main \(owner\)/);
  assert.match(humanStatus.stdout, /acc1/);
});

// ---------------------------------------------------------------------------
// 5. Built `dist/app.js` UI on the fake DOM (`harness-fake-dom.mjs`) + live UI -> host -> bridge test
// ---------------------------------------------------------------------------

test("UI dist/app.js: renders settings tree, handles controls/keyboard/STALE_REVISION/stale quotas, and routes live bridge without restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agy-ui-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, ["acc1", "acc2"]);

  // Seed one stale window + one unknown utilization window + one Other window + one cooling account
  const nowMs = Date.now();
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "stay" });
  const ledger = loadPoolLedger(bridgeDataDir);
  markAccountQuotaCooldown(ledger, "acc2", nowMs + 120_000, "quota reached", "claude-opus-5-5");
  saveLedger(bridgeDataDir, ledger);

  writeFileSync(
    join(bridgeDataDir, "accounts-usage.json"),
    JSON.stringify({
      schemaVersion: 1,
      accounts: {
        acc1: {
          lastAttemptAtMs: nowMs - 20 * 60_000,
          lastSuccessAtMs: nowMs - 20 * 60_000,
          lastResult: "partial",
          failureCount: 0,
          errorCode: null,
          groups: {
            gemini: [
              {
                bucketId: "duration:18000000",
                durationMs: 18_000_000,
                utilization: 0.42,
                resetAtMs: nowMs + 3_600_000,
                exhausted: false,
                observedAtMs: nowMs - 20 * 60_000, // stale (>15m)
              },
              {
                bucketId: "hash:abc123",
                durationMs: null,
                utilization: null, // Unknown -> "Unavailable"
                resetAtMs: null,
                exhausted: false,
                observedAtMs: nowMs - 60_000,
              },
            ],
          },
        },
      },
    }),
  );

  const { hostEntry, providerBridge, serverPlugin } = await importBuiltHostAndServer();
  const hostList = () => [makeHostResponse({ id: "h1", name: "Host One", status: "connected" })];
  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry,
    serverPlugin,
    hostList,
    hosts: { "h1": { hostDataDir, tempDir: join(root, "tmp") } },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });

  // Track every RPC call from UI -> server -> host
  const rpcCalls = [];
  const slots = { providerIcons: [], settingsSections: [] };

  const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  const savedRuntime = globalThis.__bbPluginRuntime;
  const fakeWin = {
    document: doc,
    navigator: { userAgent: "node" },
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    Event: FakeEvent,
    event: undefined,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = fakeWin;
  globalThis.window = fakeWin;
  globalThis.document = doc;

  const React = require("react");
  const jsxRuntime = require("react/jsx-runtime");
  globalThis.__bbPluginRuntime = {
    react: React,
    jsxRuntime,
    pluginSdkApp: {
      definePluginApp: (setup) => setup,
      useRpc: () => ({
        call: async (method, input) => {
          rpcCalls.push({ method, input });
          return await fake.harness.callRpc(method, input);
        },
      }),
    },
  };
  const OrigMessageChannel = globalThis.MessageChannel;
  if (typeof OrigMessageChannel === "function") {
    globalThis.MessageChannel = class UnreffedMessageChannel extends OrigMessageChannel {
      constructor() {
        super();
        this.port1?.unref?.();
        this.port2?.unref?.();
      }
    };
    t.after(() => {
      globalThis.MessageChannel = OrigMessageChannel;
    });
  }

  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");

  let quietPollCallback = null;
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 15_000) quietPollCallback = fn;
    return origSetInterval(fn, ms, ...args);
  };
  t.after(() => {
    globalThis.setInterval = origSetInterval;
  });

  const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?t=${Date.now()}`);
  appMod.default({
    slots: {
      experimental_providerIcon: (reg) => slots.providerIcons.push(reg),
      settingsSection: (reg) => slots.settingsSections.push(reg),
    },
  });

  assert.equal(slots.providerIcons.length, 1);
  assert.deepEqual(
    slots.settingsSections.map((s) => s.id),
    ["agy-safety", "agy-account-pool"],
  );
  const poolSection = slots.settingsSections.find((s) => s.id === "agy-account-pool");
  assert.equal(poolSection.title, "Antigravity Account Pool");

  const container = new FakeElement("div", doc);
  doc.body.appendChild(container);
  const reactRoot = createRoot(container);
  let unmounted = false;
  t.after(async () => {
    if (!unmounted) {
      unmounted = true;
      ReactDOM.flushSync(() => {
        reactRoot.unmount();
      });
      await sleep(30);
    }
    globalThis.window = savedWindow;
    globalThis.document = savedDocument;
    globalThis.__bbPluginRuntime = savedRuntime;
  });

  ReactDOM.flushSync(() => {
    reactRoot.render(React.createElement(poolSection.component));
  });

  await waitFor(
    () => findByAriaLabel(container, "Account selection strategy") && container.textContent.includes("acc1"),
    4_000,
    "UI initial load",
  );

  // Verify status badges, stale quota, Other window, Unavailable, Cooling (Claude)
  assert.match(container.textContent, /Other window/);
  assert.match(container.textContent, /Unavailable/);
  assert.match(container.textContent, /Stale/);
  assert.match(container.textContent, /Cooling \(Claude\)/);
  assert.match(container.textContent, /Active \(Gemini, Claude\)/);

  // Э7 (contract E7 п. 8): the threshold field is in the account row, in % used.
  // Save 98.5 % (more precise than a whole percent) -> exactly 0.985 through
  // account.setSwitchThreshold; afterwards Save is inactive and the source is `account`.
  assert.equal(findByAriaLabel(container, "Switch threshold"), undefined, "no top-bar threshold field");
  const isIdle = () => !findByAriaLabel(container, "Refresh usage").disabled;
  const thresholdInput = findByAriaLabel(container, "Switch threshold for acc1");
  const saveThresholdBtn = findByAriaLabel(container, "Save switch threshold for acc1");
  setInputValue(thresholdInput, "98.5", FakeEvent, ReactDOM);
  clickElement(saveThresholdBtn, FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.account.setSwitchThreshold" && c.input.label === "acc1" &&
        c.input.switchThreshold === 0.985 && Number.isInteger(c.input.expectedRevision)) &&
      findByAriaLabel(container, "Save switch threshold for acc1").disabled &&
      findByAriaLabel(container, "Use default switch threshold for acc1") !== undefined &&
      isIdle(),
    3_000,
    "threshold saved",
  );
  assert.equal(findByAriaLabel(container, "Switch threshold for acc1").value, "98.5");
  assert.equal(JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8")).accounts.acc1.switchThreshold, 0.985);

  // Keyboard Enter on the position input moves acc2 -> position 1 via account.move
  const prioAcc2 = findByAriaLabel(container, "Position for acc2");
  setInputValue(prioAcc2, "1", FakeEvent, ReactDOM);
  ReactDOM.flushSync(() => {
    const ev = new FakeEvent("keydown", prioAcc2);
    ev.key = "Enter";
    prioAcc2.dispatchEvent(ev);
  });
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.account.move" && c.input.label === "acc2" && c.input.position === 1) &&
      !findByAriaLabel(container, "Move acc1 up").disabled,
    3_000,
    "position updated",
  );
  assert.equal(rpcCalls.some((c) => c.method === "agy-pool.v1.account.setTier"), false, "position change never calls setTier");
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "10", "position change keeps the tier");

  // Verify STALE_REVISION handling: mutate externally, then click Move acc1 up -> reloads & prompts retry
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });
  const moveAcc1Up = findByAriaLabel(container, "Move acc1 up");
  clickElement(moveAcc1Up, FakeEvent, ReactDOM);
  await waitFor(
    () =>
      container.textContent.includes("Pool state changed elsewhere; reloaded latest state") &&
      !findByAriaLabel(container, "Move acc1 up").disabled,
    3_000,
    "STALE_REVISION message displayed",
  );
  // Strategy select should reflect external change ("first") and retry succeeds
  assert.equal(findByAriaLabel(container, "Account selection strategy").value, "first");
  clickElement(findByAriaLabel(container, "Move acc1 up"), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.filter((c) => c.method === "agy-pool.v1.account.reorder").length >= 2 &&
      isIdle(),
    3_000,
    "reorder retry succeeded",
  );

  // Verify 1s client tick updates countdown without issuing RPC calls
  const callsBeforeTick = rpcCalls.length;
  const coolingTextBefore = container.textContent.match(/Cooling \(Claude\) · [^·]+/)?.[0];
  const coolingText = () => container.textContent.match(/Cooling \(Claude\) · [^·]+/)?.[0];
  await waitFor(() => coolingText() !== coolingTextBefore, 5_000, "the client tick advances the countdown");
  const coolingTextAfter = coolingText();
  assert.equal(rpcCalls.length, callsBeforeTick, "1s client tick does not call RPC");
  assert.notEqual(coolingTextBefore, coolingTextAfter, "1s client tick advances countdown");

  // Clear cooldown on acc2
  const groupSelect = findByAriaLabel(container, "Cooldown group for acc2");
  setInputValue(groupSelect, "3p", FakeEvent, ReactDOM);
  clickElement(findByAriaLabel(container, "Clear cooldown for acc2"), FakeEvent, ReactDOM);
  await waitFor(
    () => !container.textContent.includes("Cooling (Claude)"),
    3_000,
    "cooldown cleared in UI",
  );

  // Tier is a separate control with an explicit Save and its own RPC; positions never change.
  const positionsBeforeTier = ["acc1", "acc2"].map((l) => findByAriaLabel(container, `Position for ${l}`).value);
  const tierInput = () => findByAriaLabel(container, "Tier for acc1");
  const saveTier = () => findByAriaLabel(container, "Save tier for acc1");
  assert.equal(tierInput().value, "10");
  assert.equal(saveTier().disabled, true, "Save tier disabled while the draft is unchanged");
  assert.match(tierInput().getAttribute("aria-description") ?? "", /reserve/u);
  // Tier 0 is rejected client-side with a pointer to the Enabled switch.
  setInputValue(tierInput(), "0", FakeEvent, ReactDOM);
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(() => container.textContent.includes("use the Enabled switch"), 3_000, "tier 0 rejected");
  assert.equal(rpcCalls.some((c) => c.method === "agy-pool.v1.account.setTier"), false);
  assert.equal(tierInput().value, "10");
  // STALE_REVISION on tier: external change, reload, then retry succeeds.
  setInputValue(tierInput(), "3", FakeEvent, ReactDOM);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.9 });
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      container.textContent.includes("Pool state changed elsewhere; reloaded latest state") &&
      isIdle(),
    3_000,
    "tier STALE_REVISION reloaded",
  );
  assert.equal(tierInput().value, "10", "stale reload shows the current tier");
  setInputValue(tierInput(), "3", FakeEvent, ReactDOM);
  clickElement(saveTier(), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.filter((c) => c.method === "agy-pool.v1.account.setTier" && c.input.label === "acc1" && c.input.tier === 3).length >= 2 &&
      tierInput().value === "3" &&
      isIdle(),
    3_000,
    "tier saved on retry",
  );
  assert.deepEqual(["acc1", "acc2"].map((l) => findByAriaLabel(container, `Position for ${l}`).value), positionsBeforeTier);
  assert.equal(JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8")).accounts.acc1.priority, 3);
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "10");
  // Restore the default tier outside the UI; the quiet poll below must pick it up.
  mutatePoolState(bridgeDataDir, { kind: "setTier", label: "acc1", tier: 10 });

  // Verify 15s quiet background poll preserves dirty user drafts while updating server state
  assert.equal(typeof quietPollCallback, "function", "15s quiet poll interval registered");
  setInputValue(findByAriaLabel(container, "Switch threshold for acc2"), "77", FakeEvent, ReactDOM);
  setInputValue(findByAriaLabel(container, "Position for acc1"), "2", FakeEvent, ReactDOM);
  setInputValue(findByAriaLabel(container, "Tier for acc2"), "7", FakeEvent, ReactDOM);
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.55 });
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "accountSelection", value: "spread" });
  quietPollCallback();
  await waitFor(
    () => findByAriaLabel(container, "Account selection strategy").value === "spread",
    3_000,
    "quiet background poll applied server strategy",
  );
  assert.equal(findByAriaLabel(container, "Switch threshold for acc2").value, "77", "dirty threshold draft preserved on quiet poll");
  assert.equal(findByAriaLabel(container, "Position for acc1").value, "2", "dirty position draft preserved on quiet poll");
  assert.equal(findByAriaLabel(container, "Tier for acc2").value, "7", "dirty tier draft preserved on quiet poll");
  // Untouched acc2 position and acc1 tier stay synced, and explicit Save + strategy restore syncs cleanly
  assert.equal(findByAriaLabel(container, "Position for acc2").value, "2");
  assert.equal(findByAriaLabel(container, "Tier for acc1").value, "10");
  clickElement(findByAriaLabel(container, "Save switch threshold for acc2"), FakeEvent, ReactDOM);
  await waitFor(
    () =>
      rpcCalls.some((c) => c.method === "agy-pool.v1.account.setSwitchThreshold" && c.input.label === "acc2" &&
        c.input.switchThreshold === 0.77) &&
      findByAriaLabel(container, "Save switch threshold for acc2").disabled &&
      findByAriaLabel(container, "Use default switch threshold for acc2") !== undefined &&
      isIdle(),
    3_000,
    "dirty threshold saved explicitly",
  );
  assert.equal(findByAriaLabel(container, "Switch threshold for acc2").value, "77");
  setInputValue(findByAriaLabel(container, "Account selection strategy"), "first", FakeEvent, ReactDOM);
  await waitFor(
    () =>
      findByAriaLabel(container, "Account selection strategy").value === "first" &&
      !findByAriaLabel(container, "Account selection strategy").disabled,
    3_000,
    "strategy restored to first",
  );
  assertCallsNameHost(rpcCalls);

  // Now verify UI -> host -> live bridge WITHOUT restarting bridge!
  const fakeAgyScript = join(process.cwd(), "fake-agy.mjs");
  const bridgeInvocations = join(root, "bridge-invocations.ndjson");
  const fakeAgyExec = join(root, "fake-agy");
  writeFileSync(
    fakeAgyExec,
    `#!/usr/bin/env bash
if [[ "$*" == *"--input-format"* ]]; then
  printf '%s\\n' "$HOME" >> ${JSON.stringify(bridgeInvocations)}
fi
exec "${process.execPath}" "${fakeAgyScript}" "$@"
`,
  );
  chmodSync(fakeAgyExec, 0o755);

  // Spawn real bridge worker (`provider-bridge-worker-entry.mjs` + `dist/host.js`) on same bridgeDataDir
  const workerEntry = join(
    process.cwd(),
    "node_modules",
    "@get-bb",
    "plugin-sdk",
    "dist",
    "provider-bridge-worker-entry.mjs",
  );
  const worker = spawn(
    process.execPath,
    [workerEntry, join(process.cwd(), "dist", "host.js"), "provider-agy", bridgeDataDir],
    {
      env: {
        ...process.env,
        AGY_TRANSPORT: "stream-json",
        AGY_PATH: fakeAgyExec,
        AGY_FAKE_TRANSCRIPT: bridgeInvocations,
        AGY_FAKE_RECORD_ENV: "HOME",
        AGY_FAKE_MODELS_OUT: "gemini-4-neon\tGemini 4 Neon\nclaude-opus-5-5\tClaude Opus 5.5\n",
        AGY_QUOTA_PROBE: "0",
        AGY_CLIPROXY: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  t.after(async () => {
    try { worker.stdin.end(); } catch {}
    try { worker.stdout.destroy(); } catch {}
    try { worker.stderr.destroy(); } catch {}
    if (worker.pid !== undefined && process.platform !== "win32") {
      try { process.kill(-worker.pid, "SIGTERM"); } catch {}
    }
    try { worker.kill("SIGTERM"); } catch {}
    await Promise.race([
      new Promise((resolve) => worker.once("close", resolve)),
      sleep(400).then(() => {
        if (worker.pid !== undefined && process.platform !== "win32") {
          try { process.kill(-worker.pid, "SIGKILL"); } catch {}
        }
        try { worker.kill("SIGKILL"); } catch {}
      }),
    ]);
  });

  const outLines = [];
  let stdoutBuf = "";
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line.startsWith("{")) outLines.push(JSON.parse(line));
    }
  });
  let workerStderr = "";
  worker.stderr?.setEncoding("utf8");
  worker.stderr?.on("data", (chunk) => {
    workerStderr += chunk;
  });

  const sendBridge = (msg) => {
    worker.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const hasBoundary = (threadId) =>
    outLines.some(
      (m) =>
        m.method === "thread/delta" &&
        m.params?.threadId === threadId &&
        Array.isArray(m.params.deltas) &&
        m.params.deltas.some((d) => d.kind === "turn.boundary" && d.status === "completed"),
    );

  const bridgeOptions = {
    model: "gemini-4-neon",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };

  sendBridge({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: 2, grammarVersions: [3, 3], client: { name: "test", version: "1" } },
  });
  await waitFor(() => outLines.some((m) => m.id === 0), 4_000, "bridge initialize");

  // Currently acc1 is at position 1 (first), both in tier 10; start thread 1 -> picks acc1
  sendBridge({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: { threadId: "t-ui-1", cwd: root, options: bridgeOptions, instructionMode: "append" },
  });
  try {
    await waitFor(() => outLines.some((m) => m.id === 1), 3_000, "thread/start 1 response");
  } catch (err) {
    throw new Error(`${err.message}\noutLines=${JSON.stringify(outLines)}\nstderr=${workerStderr}`);
  }
  const t1Res = outLines.find((m) => m.id === 1);
  sendBridge({
    jsonrpc: "2.0",
    id: 2,
    method: "turn/start",
    params: {
      threadId: "t-ui-1",
      providerThreadId: t1Res.result?.providerThreadId ?? "conv-1",
      input: [{ type: "text", text: "hi", mentions: [] }],
      clientRequestId: "creq_zyxwvutsra",
      options: bridgeOptions,
    },
  });
  try {
    await waitFor(() => hasBoundary("t-ui-1"), 4_000, "turn-1 boundary");
  } catch (err) {
    throw new Error(`${err.message}\noutLines=${JSON.stringify(outLines)}\nstderr=${workerStderr}`);
  }

  // Now disable acc1 in the UI WITHOUT restarting the bridge worker
  const toggleAcc1 = findByAriaLabel(container, "Enable acc1");
  clickElement(toggleAcc1, FakeEvent, ReactDOM);
  await waitFor(
    () => readPoolState(bridgeDataDir).accounts.find((a) => a.label === "acc1")?.entry.enabled === false,
    3_000,
    "acc1 disabled via UI",
  );

  // Start thread 2 on the SAME already-running bridge worker -> must pick acc2 (0 new launches on acc1)
  sendBridge({
    jsonrpc: "2.0",
    id: 3,
    method: "thread/start",
    params: { threadId: "t-ui-2", cwd: root, options: bridgeOptions, instructionMode: "append" },
  });
  await waitFor(() => outLines.some((m) => m.id === 3), 3_000, "thread/start 2 response");
  const t2Res = outLines.find((m) => m.id === 3);
  sendBridge({
    jsonrpc: "2.0",
    id: 4,
    method: "turn/start",
    params: {
      threadId: "t-ui-2",
      providerThreadId: t2Res.result?.providerThreadId ?? "conv-2",
      input: [{ type: "text", text: "hi2", mentions: [] }],
      clientRequestId: "creq_zyxwvutsrb",
      options: bridgeOptions,
    },
  });
  await waitFor(() => hasBoundary("t-ui-2"), 4_000, "turn-2 boundary");

  const invs = readFileSync(bridgeInvocations, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0 && !l.startsWith("{"));
  assert.deepEqual(
    invs.map((homePath) => basename(homePath)),
    ["acc1", "acc2"],
    "Bridge picked acc1 first, then immediately picked acc2 after UI disabled acc1 without restart",
  );
});

// ---------------------------------------------------------------------------
// Satellite-local accounts on the surfaces (§3.1 «Локальные аккаунты спутника», §7, §8): on a satellite the
// owner's canonical positions come first unchanged, then its own local HOMEs
// with `localOnly: true`; administrative commands on such a label are
// READ_ONLY with a hint to add the account on the owner. The owner never
// reports localOnly.
// ---------------------------------------------------------------------------

test("satellite-local accounts in status, account list, CLI and settings; administrative commands are READ_ONLY", async (t) => {
  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });
  const ownerV2 = (accounts, homes) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-h8-owner-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    createBridgeAccounts(dir, homes);
    writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts }));
    mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
    return readFileSync(join(dir, "accounts-state.json"), "utf8");
  };
  const setup = (sharedText, homes, { satellite = true } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "agy-h8-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const hostDataDir = join(root, "host-data");
    const bridgeDataDir = join(root, "bridge-data");
    mkdirSync(hostDataDir, { recursive: true });
    createBridgeAccounts(bridgeDataDir, homes);
    if (satellite) writeFileSync(join(bridgeDataDir, "pool-satellite"), "1\n");
    writeFileSync(join(bridgeDataDir, "accounts-state.json"), sharedText);
    const { fake, hostHarnesses } = wireServerWithHostEntries({
      hostEntry, serverPlugin, fastCliPoll: true,
      hostList: () => [makeHostResponse({ id: "h", name: "H", status: "connected" })],
      hosts: { h: { hostDataDir, tempDir: join(root, "tmp") } },
    });
    t.after(async () => {
      for (const h of hostHarnesses.values()) await h.experimental_dispose();
    });
    return { fake, bridgeDataDir };
  };
  const rows = (value) => value.accounts.map((a) => [a.label, a.position, a.tier, a.enabled, a.localOnly]);
  const files = (dir) => ["accounts-state.json", "accounts-overlay.json", "conversations-state.json"]
    .map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null));
  const assertReadOnly = async (fake, dir, label, labels) => {
    const before = files(dir);
    for (const [method, input] of [
      ["agy-pool.v1.account.setEnabled", { label, enabled: true }],
      ["agy-pool.v1.account.setEnabled", { label, enabled: false }],
      ["agy-pool.v1.account.move", { label, position: 1 }],
      ["agy-pool.v1.account.setTier", { label, tier: 7 }],
      ["agy-pool.v1.account.unpark", { label }],
      ["agy-pool.v1.account.clearCooldown", { label, group: "all" }],
      ["agy-pool.v1.account.reorder", { labels }],
    ]) {
      const res = await fake.harness.callRpc(method, { hostId: "h", ...input });
      assert.equal(res.ok, false, `${method} ${label}`);
      assert.equal(res.error.code, "READ_ONLY", `${method} ${label}`);
      assert.match(res.error.message, /add it on the owner/u, `${method} ${label}: hint`);
    }
    for (const argv of [
      ["account", "enable", label], ["account", "disable", label], ["account", "move", label, "1"],
      ["account", "tier", label, "7"], ["account", "unpark", label], ["account", "clear-cooldown", label],
      ["account", "reorder", "--json", "--", ...labels],
    ]) {
      const res = await fake.harness.runCli(argv.includes("--json") ? argv : [...argv, "--json"]);
      assert.equal(res.exitCode, 1, `${argv.join(" ")}: exit 1`);
      assert.equal(JSON.parse(res.stdout).error.code, "READ_ONLY", argv.join(" "));
      assert.match(JSON.parse(res.stdout).error.message, /add it on the owner/u);
    }
    assert.deepEqual(files(dir), before, `${label}: files unchanged`);
  };

  // v1 and v2: a local HOME without a shared record after the canonical positions.
  for (const format of ["v1", "v2"]) {
    const accounts = { c1: row({ priority: 20 }), c2: row({ priority: 5 }) };
    const sharedText = format === "v1" ? JSON.stringify({ accounts }) : ownerV2(accounts, ["c1", "c2"]);
    const { fake, bridgeDataDir } = setup(sharedText, ["c1", "loc"]);
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.equal(status.ok, true);
    assert.deepEqual(rows(status.value), [
      ["c1", 1, 20, true, false], ["c2", 2, 5, true, false], ["loc", 3, 10, true, true],
    ], `${format}: status`);
    const list = await fake.harness.callRpc("agy-pool.v1.account.list", { hostId: "h" });
    assert.deepEqual(rows(list.value), rows(status.value), `${format}: account list`);
    const human = await fake.harness.runCli(["account", "list"]);
    assert.equal(human.exitCode, 0);
    assert.match(human.stdout, /loc \(local only\)/u, `${format}: human output marks local only`);
    assert.doesNotMatch(human.stdout, /c1 \(local only\)/u);
    const statusHuman = await fake.harness.runCli(["status"]);
    assert.match(statusHuman.stdout, /loc \(local only\)/u);
    await assertReadOnly(fake, bridgeDataDir, "loc", ["c1", "c2", "loc"]);
  }

  // v2: archived owner records (no owner HOME) with the satellite's local HOME.
  {
    const sharedText = ownerV2({ c1: row(), arc: row({ priority: 30 }), arcOff: row({ priority: 0 }) }, ["c1"]);
    const { fake, bridgeDataDir } = setup(sharedText, ["c1", "arc", "arcOff"]);
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.deepEqual(rows(status.value), [
      ["c1", 1, 10, true, false], ["arc", 2, 30, true, true], ["arcOff", 3, 10, false, true],
    ], "archived rows after the canonical one, tier and enabled from the record");
    await assertReadOnly(fake, bridgeDataDir, "arcOff", ["c1", "arc", "arcOff"]);
  }

  // The owner never reports localOnly.
  {
    const { fake } = setup(JSON.stringify({ accounts: { c1: row() } }), ["c1", "loc"], { satellite: false });
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.deepEqual(rows(status.value).map((r) => r[4]), [false, false]);
  }

  // The settings section marks the row "Local only" without management actions.
  {
    const { fake } = setup(JSON.stringify({ accounts: { c1: row() } }), ["c1", "loc"]);
    const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
    const saved = [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime];
    const fakeWin = {
      document: doc, navigator: { userAgent: "node" }, HTMLIFrameElement: class HTMLIFrameElement {},
      Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, Event: FakeEvent, event: undefined,
      addEventListener() {}, removeEventListener() {},
    };
    doc.defaultView = fakeWin;
    globalThis.window = fakeWin;
    globalThis.document = doc;
    const React = require("react");
    const uiCalls = [];
    globalThis.__bbPluginRuntime = {
      react: React,
      jsxRuntime: require("react/jsx-runtime"),
      pluginSdkApp: {
        definePluginApp: (setupFn) => setupFn,
        useRpc: () => ({
          call: async (method, input) => {
            uiCalls.push({ method, input });
            return await fake.harness.callRpc(method, input);
          },
        }),
      },
    };
    const ReactDOM = require("react-dom");
    const { createRoot } = require("react-dom/client");
    const sections = [];
    const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?h8=${Date.now()}`);
    appMod.default({ slots: { experimental_providerIcon: () => {}, settingsSection: (reg) => sections.push(reg) } });
    const container = new FakeElement("div", doc);
    doc.body.appendChild(container);
    const reactRoot = createRoot(container);
    try {
      ReactDOM.flushSync(() => {
        reactRoot.render(React.createElement(sections.find((x) => x.id === "agy-account-pool").component));
      });
      await waitFor(() => container.textContent.includes("loc"), 4_000, "satellite UI load");
      assert.match(container.textContent, /Local only/u);
      for (const label of ["Enable loc", "Position for loc", "Tier for loc", "Clear cooldown for loc", "Unpark loc"]) {
        const el = findByAriaLabel(container, label);
        if (el) assert.equal(el.disabled, true, `${label} is disabled`);
      }
      assert.ok(findByAriaLabel(container, "Enable loc"), "the row renders its (disabled) toggle");
      assertCallsNameHost(uiCalls);
    } finally {
      ReactDOM.flushSync(() => reactRoot.unmount());
      await sleep(30);
      [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime] = saved;
    }
  }
});

// ---------------------------------------------------------------------------
// Migration commit through the surfaces (§3.1 п. 4, §7, §8): on an owner's
// v1 file the reads — status, account list, config get and refresh — keep
// accounts-state.json v1; the first administrative mutation through RPC, the
// CLI or the settings section commits v2 in one write and answers with the
// state after the commit, keeping the tiers, enabled flags and positions the
// v1 view showed. On a satellite a mutation is READ_ONLY and the file stays.
// ---------------------------------------------------------------------------

test("reads keep an owner's v1 file v1; the first mutation through RPC, CLI or settings commits v2 with the same tiers, enabled and positions; a satellite mutation is READ_ONLY", async (t) => {
  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });
  const v1Accounts = () => ({
    t20: row({ priority: 20, lastUsedMs: 5 }),
    t10a: row({ priority: 10, lastUsedMs: 3 }),
    dflt: row({ lastUsedMs: 2 }),
    t10b: row({ priority: 10, lastUsedMs: 1 }),
    off: row({ priority: 0, lastUsedMs: 4 }),
  });
  const labels = Object.keys(v1Accounts());
  const sharedFile = (dir) => join(dir, "accounts-state.json");
  const formatOf = (dir) => (JSON.parse(readFileSync(sharedFile(dir), "utf8")).schemaVersion === 2 ? "v2" : "v1");
  const setup = ({ satellite = false } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "agy-migrate-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const hostDataDir = join(root, "host-data");
    const bridgeDataDir = join(root, "bridge-data");
    mkdirSync(hostDataDir, { recursive: true });
    createBridgeAccounts(bridgeDataDir, labels);
    if (satellite) writeFileSync(join(bridgeDataDir, "pool-satellite"), "1\n");
    writeFileSync(sharedFile(bridgeDataDir), JSON.stringify({ accounts: v1Accounts(), conversations: {} }));
    const { fake, hostHarnesses } = wireServerWithHostEntries({
      hostEntry, serverPlugin, fastCliPoll: true,
      hostList: () => [makeHostResponse({ id: "h", name: "H", status: "connected" })],
      hosts: { h: { hostDataDir, tempDir: join(root, "tmp") } },
    });
    t.after(async () => {
      for (const h of hostHarnesses.values()) await h.experimental_dispose();
    });
    return { root, fake, bridgeDataDir };
  };
  const rows = (value) => value.accounts.map((a) => [a.label, a.position, a.tier, a.enabled]);
  const statusRows = async (fake) => {
    const status = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
    assert.equal(status.ok, true);
    return rows(status.value);
  };
  const withRow = (before, label, patch) =>
    before.map((r) => (r[0] === label ? [r[0], patch.position ?? r[1], patch.tier ?? r[2], patch.enabled ?? r[3]] : r));

  const probeDir = mkdtempSync(join(tmpdir(), "agy-migrate-probe-"));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const probe = makeFakeProbeBin(probeDir);
  writeFileSync(probe.ctlFile, JSON.stringify({ defaultPayload: usagePayload(0.7, 0.5) }));
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = probe.wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // Reads on the owner keep v1: RPC and CLI status, account list, config get
  // and refresh (the refresh reconciles through the ordinary v1 writer).
  const reads = setup();
  const initialRows = await statusRows(reads.fake);
  assert.deepEqual(initialRows, [
    ["t20", 1, 20, true], ["t10b", 2, 10, true], ["dflt", 3, 10, true], ["t10a", 4, 10, true], ["off", 5, 10, false],
  ], "the v1 view: tiers from priority, `priority: 0` as disabled, positions by tier and least recent use");
  {
    const { fake, bridgeDataDir } = reads;
    const list = await fake.harness.callRpc("agy-pool.v1.account.list", { hostId: "h" });
    assert.deepEqual(rows(list.value), initialRows);
    const config = await fake.harness.callRpc("agy-pool.v1.config.get", { hostId: "h" });
    assert.equal(config.ok, true);
    assert.equal(config.value.config.accountSelection, "lru");
    const job = await fake.harness.callRpc("agy-pool.v1.refresh", { hostId: "h" });
    assert.equal(job.ok, true);
    let done = null;
    const deadline = Date.now() + 10_000;
    while (done === null && Date.now() < deadline) {
      const st = await fake.harness.callRpc("agy-pool.v1.refresh.status", { hostId: "h", jobId: job.value.jobId });
      if (st.ok && st.value.status === "completed") done = st.value;
      else await sleep(25);
    }
    assert.ok(done !== null, "refresh completes");
    assert.ok(done.accounts.some((a) => a.status === "updated"), "refresh probed accounts");
    assert.equal(formatOf(bridgeDataDir), "v1", "RPC reads and refresh keep v1");
    for (const argv of [["status"], ["account", "list"], ["config", "get"], ["refresh"]]) {
      const res = await fake.harness.runCli([...argv, "--json"]);
      assert.ok(res.exitCode === 0 || argv[0] === "refresh", `${argv.join(" ")}: exit ${res.exitCode}`);
      assert.equal(formatOf(bridgeDataDir), "v1", `CLI ${argv.join(" ")} keeps v1`);
    }
    assert.equal(JSON.parse(readFileSync(sharedFile(bridgeDataDir), "utf8")).accounts.off.priority, 0, "the v1 encoding stays");
    assert.deepEqual(await statusRows(fake), initialRows);
  }

  // RPC: the first setTier commits v2 against routingRevision 0.
  {
    const { fake, bridgeDataDir } = setup();
    const before = await statusRows(fake);
    const res = await fake.harness.callRpc("agy-pool.v1.account.setTier", {
      hostId: "h", label: "t10b", tier: 15, expectedRevision: 0,
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(formatOf(bridgeDataDir), "v2", "RPC: v2 committed");
    assert.deepEqual(rows(res.value), withRow(before, "t10b", { tier: 15 }), "RPC: the answer is the committed state");
    assert.deepEqual(await statusRows(fake), rows(res.value));
    const v2 = readPoolState(bridgeDataDir);
    assert.deepEqual(
      v2.accounts.map((a) => [a.label, a.entry.priority ?? 10, a.entry.enabled !== false]),
      [["t20", 20, true], ["t10b", 15, true], ["dflt", 10, true], ["t10a", 10, true], ["off", 10, false]],
      "RPC: tiers and enabled on disk",
    );
  }

  // CLI: the first `account disable` commits v2.
  {
    const { fake, bridgeDataDir } = setup();
    const before = await statusRows(fake);
    const res = await fake.harness.runCli(["account", "disable", "dflt", "--json"]);
    assert.equal(res.exitCode, 0, res.stdout);
    assert.equal(formatOf(bridgeDataDir), "v2", "CLI: v2 committed");
    assert.deepEqual(rows(JSON.parse(res.stdout).value), withRow(before, "dflt", { enabled: false }), "CLI: the answer is the committed state");
    assert.deepEqual(await statusRows(fake), withRow(before, "dflt", { enabled: false }));
  }

  // Settings section: saving the switch threshold commits v2; the rows keep
  // their tiers, enabled flags and positions.
  {
    const { fake, bridgeDataDir } = setup();
    const before = await statusRows(fake);
    const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
    const saved = [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime];
    const fakeWin = {
      document: doc, navigator: { userAgent: "node" }, HTMLIFrameElement: class HTMLIFrameElement {},
      Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, Event: FakeEvent, event: undefined,
      addEventListener() {}, removeEventListener() {},
    };
    doc.defaultView = fakeWin;
    globalThis.window = fakeWin;
    globalThis.document = doc;
    const React = require("react");
    const answers = [];
    globalThis.__bbPluginRuntime = {
      react: React,
      jsxRuntime: require("react/jsx-runtime"),
      pluginSdkApp: {
        definePluginApp: (setupFn) => setupFn,
        useRpc: () => ({
          call: async (method, input) => {
            const out = await fake.harness.callRpc(method, input);
            answers.push({ method, input, out });
            return out;
          },
        }),
      },
    };
    const ReactDOM = require("react-dom");
    const { createRoot } = require("react-dom/client");
    const sections = [];
    const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?migrate=${Date.now()}`);
    appMod.default({ slots: { experimental_providerIcon: () => {}, settingsSection: (reg) => sections.push(reg) } });
    const container = new FakeElement("div", doc);
    doc.body.appendChild(container);
    const reactRoot = createRoot(container);
    try {
      ReactDOM.flushSync(() => {
        reactRoot.render(React.createElement(sections.find((x) => x.id === "agy-account-pool").component));
      });
      await waitFor(() => findByAriaLabel(container, "Switch threshold for t10b") && container.textContent.includes("t10b"), 4_000, "settings load");
      assert.equal(formatOf(bridgeDataDir), "v1", "settings: loading reads only");
      // Э7 (contract E7 п. 8): the settings mutation is Save of the row threshold.
      setInputValue(findByAriaLabel(container, "Switch threshold for t10b"), "90", FakeEvent, ReactDOM);
      clickElement(findByAriaLabel(container, "Save switch threshold for t10b"), FakeEvent, ReactDOM);
      await waitFor(() => answers.some((a) => a.method === "agy-pool.v1.account.setSwitchThreshold"), 3_000, "settings: setSwitchThreshold");
      const set = answers.find((a) => a.method === "agy-pool.v1.account.setSwitchThreshold").out;
      assert.equal(set.ok, true, JSON.stringify(set.error));
      assert.equal(formatOf(bridgeDataDir), "v2", "settings: v2 committed");
      assert.equal(set.value.config.switchThreshold, 0.98, "settings: the pool threshold is unchanged");
      assert.equal(JSON.parse(readFileSync(sharedFile(bridgeDataDir), "utf8")).pool.switchThreshold, 0.98);
      assert.deepEqual(
        Object.fromEntries(set.value.accounts.map((a) => [a.label, [a.switchThreshold, a.switchThresholdSource]])),
        Object.fromEntries(labels.map((l) => [l, l === "t10b" ? [0.9, "account"] : [0.98, "pool"]])),
        "settings: only the chosen row has an own threshold",
      );
      const committedAccounts = JSON.parse(readFileSync(sharedFile(bridgeDataDir), "utf8")).accounts;
      for (const l of labels) {
        assert.equal(Object.hasOwn(committedAccounts[l], "switchThreshold"), l === "t10b", `settings: ${l} own threshold in the file`);
      }
      assert.deepEqual(rows(set.value), before, "settings: the committed state keeps tiers, enabled and positions");
      assert.equal(findByAriaLabel(container, "Position for t10a").value, "4");
      assert.equal(findByAriaLabel(container, "Tier for t20").value, "20");
      assertCallsNameHost(answers);
    } finally {
      ReactDOM.flushSync(() => reactRoot.unmount());
      await sleep(30);
      [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime] = saved;
    }
  }

  // Satellite: every surface answers READ_ONLY and the v1 file stays.
  {
    const { fake, bridgeDataDir } = setup({ satellite: true });
    const before = readFileSync(sharedFile(bridgeDataDir), "utf8");
    const rpc = await fake.harness.callRpc("agy-pool.v1.account.setTier", { hostId: "h", label: "t20", tier: 5 });
    assert.equal(rpc.ok, false);
    assert.equal(rpc.error.code, "READ_ONLY");
    const cfg = await fake.harness.callRpc("agy-pool.v1.config.set", { hostId: "h", key: "switchThreshold", value: 0.9 });
    assert.equal(cfg.ok, false);
    assert.equal(cfg.error.code, "READ_ONLY");
    const cli = await fake.harness.runCli(["account", "disable", "t20", "--json"]);
    assert.equal(cli.exitCode, 1);
    assert.equal(JSON.parse(cli.stdout).error.code, "READ_ONLY");
    assert.equal(readFileSync(sharedFile(bridgeDataDir), "utf8"), before, "satellite: the file is unchanged");
    assert.equal(formatOf(bridgeDataDir), "v1");
  }
});

// ---------------------------------------------------------------------------
// Э7: own switch threshold per account on the surfaces (§7.1, §7.2, §8; contract E7 п. 3–5).
// ---------------------------------------------------------------------------

const e7Row = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });

/** An owner (or satellite) bridge-data with the given shared file text and HOMEs, wired to the server. */
async function e7Setup(t, { sharedText, homes, satellite = false }) {
  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const root = mkdtempSync(join(tmpdir(), "agy-e7-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostDataDir = join(root, "host-data");
  const bridgeDataDir = join(root, "bridge-data");
  mkdirSync(hostDataDir, { recursive: true });
  createBridgeAccounts(bridgeDataDir, homes);
  if (satellite) writeFileSync(join(bridgeDataDir, "pool-satellite"), "1\n");
  if (sharedText !== undefined) writeFileSync(join(bridgeDataDir, "accounts-state.json"), sharedText);
  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry, serverPlugin, fastCliPoll: true,
    hostList: () => [makeHostResponse({ id: "h", name: "H", status: "connected" })],
    hosts: { h: { hostDataDir, tempDir: join(root, "tmp") } },
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });
  return { root, fake, bridgeDataDir };
}

/** A committed owner v2 file: v1 records, then one administrative write; returns the file text. */
function e7OwnerV2(t, accounts, homes, mutations = []) {
  const dir = mkdtempSync(join(tmpdir(), "agy-e7-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  createBridgeAccounts(dir, homes);
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts }));
  mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: "lru" }, 0);
  for (const mutation of mutations) mutatePoolState(dir, mutation);
  return { dir, text: () => readFileSync(join(dir, "accounts-state.json"), "utf8") };
}

const e7View = (value) => Object.fromEntries(value.accounts.map((a) => [a.label, [a.switchThreshold, a.switchThresholdSource]]));

test("account.setSwitchThreshold: values, null reset, AccountView source, INVALID_ARGUMENT, ACCOUNT_NOT_FOUND, STALE_REVISION, READ_ONLY, v1 migration commit", async (t) => {
  const { poolStatusSchema, accountViewSchema } = await import("./src/pool-contracts.ts");
  const owner = e7OwnerV2(t, { a: e7Row(), b: e7Row(), arc: e7Row() }, ["a", "b", "arc"]);
  const { root, fake, bridgeDataDir } = await e7Setup(t, { sharedText: owner.text(), homes: ["a", "b", "arc"] });
  const file = () => readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8");
  const call = (input) => fake.harness.callRpc("agy-pool.v1.account.setSwitchThreshold", { hostId: "h", ...input });
  const privacy = (res) => {
    const text = JSON.stringify(res);
    assert.equal(text.includes(root), false, "no paths in the answer");
    assert.equal(/tok-|stdout|stderr/u.test(text), false, "no tokens or process output in the answer");
  };

  const initial = await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
  assert.deepEqual(e7View(initial.value), { a: [0.98, "pool"], b: [0.98, "pool"], arc: [0.98, "pool"] });
  for (const value of [0, 1, 0.9]) {
    const res = await call({ label: "a", switchThreshold: value });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    privacy(res);
    assert.deepEqual(e7View(res.value).a, [value, "account"], `own ${value}`);
    assert.deepEqual(e7View(res.value).b, [0.98, "pool"]);
    assert.equal(JSON.parse(file()).accounts.a.switchThreshold, value);
  }
  const reset = await call({ label: "a", switchThreshold: null });
  assert.deepEqual(e7View(reset.value).a, [0.98, "pool"], "null returns to the pool threshold");
  assert.equal(Object.hasOwn(JSON.parse(file()).accounts.a, "switchThreshold"), false);
  await call({ label: "a", switchThreshold: 0.9 });

  // Invalid arguments: nothing changes.
  const before = file();
  for (const input of [
    { label: "a" }, { label: "a", switchThreshold: "0.9" }, { label: "a", switchThreshold: "90%" },
    { label: "a", switchThreshold: true }, { label: "a", switchThreshold: -0.01 }, { label: "a", switchThreshold: 1.01 },
    { label: "a", switchThreshold: 0.5, extra: 1 },
  ]) {
    const res = await call(input);
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.error.code, "INVALID_ARGUMENT", JSON.stringify(input));
    privacy(res);
  }
  assert.equal(file(), before, "invalid arguments change nothing");

  // Unknown and archived labels.
  const unknown = await call({ label: "nope", switchThreshold: 0.5 });
  assert.equal(unknown.error.code, "ACCOUNT_NOT_FOUND");
  rmSync(join(bridgeDataDir, "accounts", "arc"), { recursive: true });
  const archived = await call({ label: "arc", switchThreshold: 0.5 });
  assert.equal(archived.error.code, "ACCOUNT_NOT_FOUND");

  // STALE_REVISION on another expectedRevision.
  const rev = (await fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" })).value.routingRevision;
  const stale = await call({ label: "b", switchThreshold: 0.5, expectedRevision: rev + 7 });
  assert.equal(stale.error.code, "STALE_REVISION");
  const fresh = await call({ label: "b", switchThreshold: 0.5, expectedRevision: rev });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.value.routingRevision, rev + 1);
  const same = await call({ label: "b", switchThreshold: 0.5, expectedRevision: rev + 1 });
  assert.equal(same.value.routingRevision, rev + 1, "the same value keeps the revision");

  // Strict response schema: both new fields required, no extra key.
  const view = fresh.value.accounts[0];
  assert.equal(accountViewSchema.safeParse(view).success, true);
  for (const broken of [
    (({ switchThreshold, ...rest }) => rest)(view),
    (({ switchThresholdSource, ...rest }) => rest)(view),
    { ...view, extra: true },
    { ...view, switchThresholdSource: "own" },
  ]) {
    assert.equal(accountViewSchema.safeParse(broken).success, false);
    assert.equal(poolStatusSchema.safeParse({ ...fresh.value, accounts: [broken] }).success, false);
  }

  // Satellite: READ_ONLY; a localOnly label gets the owner hint; the views carry the effective threshold.
  const satOwner = e7OwnerV2(t, { a: e7Row(), z: e7Row() }, ["a", "z"], [
    { kind: "setSwitchThreshold", label: "a", switchThreshold: 0.6 },
    { kind: "setSwitchThreshold", label: "z", switchThreshold: 0.4 },
  ]);
  rmSync(join(satOwner.dir, "accounts", "z"), { recursive: true });
  mutatePoolState(satOwner.dir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });
  const sat = await e7Setup(t, { sharedText: satOwner.text(), homes: ["a", "z", "loc"], satellite: true });
  const satStatus = await sat.fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
  assert.deepEqual(e7View(satStatus.value), { a: [0.6, "account"], z: [0.4, "account"], loc: [0.98, "pool"] });
  assert.deepEqual(satStatus.value.accounts.map((a) => a.localOnly), [false, true, true]);
  const satFile = readFileSync(join(sat.bridgeDataDir, "accounts-state.json"), "utf8");
  const ro = await sat.fake.harness.callRpc("agy-pool.v1.account.setSwitchThreshold", { hostId: "h", label: "a", switchThreshold: 0.5 });
  assert.equal(ro.error.code, "READ_ONLY");
  assert.match(ro.error.message, /owner host/u);
  for (const label of ["z", "loc"]) {
    const res = await sat.fake.harness.callRpc("agy-pool.v1.account.setSwitchThreshold", { hostId: "h", label, switchThreshold: null });
    assert.equal(res.error.code, "READ_ONLY");
    assert.match(res.error.message, /add it on the owner/u);
  }
  assert.equal(readFileSync(join(sat.bridgeDataDir, "accounts-state.json"), "utf8"), satFile);

  // An owner's v1 file: the call commits v2 with the same tiers, enabled and positions, and one own threshold.
  const v1 = await e7Setup(t, {
    sharedText: JSON.stringify({ accounts: { t20: e7Row({ priority: 20 }), t10: e7Row({ priority: 10, lastUsedMs: 3 }), off: e7Row({ priority: 0 }) } }),
    homes: ["t20", "t10", "off"],
  });
  const rows = (value) => value.accounts.map((a) => [a.label, a.position, a.tier, a.enabled]);
  const v1Before = await v1.fake.harness.callRpc("agy-pool.v1.status", { hostId: "h" });
  const v1File = () => JSON.parse(readFileSync(join(v1.bridgeDataDir, "accounts-state.json"), "utf8"));
  assert.equal(v1File().schemaVersion, undefined);
  const commit = await v1.fake.harness.callRpc("agy-pool.v1.account.setSwitchThreshold", { hostId: "h", label: "t10", switchThreshold: 0.6 });
  assert.equal(commit.ok, true, JSON.stringify(commit.error));
  assert.equal(v1File().schemaVersion, 2);
  assert.deepEqual(rows(commit.value), rows(v1Before.value));
  assert.deepEqual(Object.entries(v1File().accounts).filter(([, e]) => Object.hasOwn(e, "switchThreshold")).map(([l, e]) => [l, e.switchThreshold]),
    [["t10", 0.6]]);
});

test("CLI account threshold: value and default, exit codes 0/1/2, --, threshold in status and account list, config set switchThreshold keeps own thresholds", async (t) => {
  const owner = e7OwnerV2(t, { a: e7Row(), "-dash": e7Row(), b: e7Row() }, ["a", "-dash", "b"]);
  const { fake, bridgeDataDir } = await e7Setup(t, { sharedText: owner.text(), homes: ["a", "-dash", "b"] });
  const cli = (argv) => fake.harness.runCli(argv);

  const set = await cli(["account", "threshold", "a", "0.9", "--json"]);
  assert.equal(set.exitCode, 0, set.stdout + set.stderr);
  const setJson = JSON.parse(set.stdout);
  assert.equal(setJson.ok, true);
  assert.deepEqual(e7View(setJson.value).a, [0.9, "account"]);
  const human = await cli(["account", "threshold", "b", "0.7"]);
  assert.equal(human.exitCode, 0);
  assert.match(human.stdout, /threshold 0\.7 \(own\)/u, "the mutation shows the resulting state");
  const dflt = await cli(["account", "threshold", "b", "default", "--json"]);
  assert.equal(dflt.exitCode, 0);
  assert.deepEqual(e7View(JSON.parse(dflt.stdout).value).b, [0.98, "pool"]);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8")).accounts.b, "switchThreshold"), false);

  const before = readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8");
  for (const bad of ["90%", "1.5", "-0.1", "abc", "NaN", "Infinity", "Default", "DEFAULT", ""]) {
    const res = await cli(["account", "threshold", "a", bad, "--json"]);
    assert.equal(res.exitCode, 2, `threshold ${JSON.stringify(bad)}: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT", `threshold ${JSON.stringify(bad)}`);
  }
  assert.equal(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8"), before);
  const missing = await cli(["account", "threshold", "nope", "0.5", "--json"]);
  assert.equal(missing.exitCode, 1);
  assert.equal(JSON.parse(missing.stdout).error.code, "ACCOUNT_NOT_FOUND");

  // `--` separates a label starting with a dash.
  const dash = await cli(["account", "threshold", "--json", "--", "-dash", "0.5"]);
  assert.equal(dash.exitCode, 0, dash.stdout + dash.stderr);
  assert.deepEqual(e7View(JSON.parse(dash.stdout).value)["-dash"], [0.5, "account"]);

  // status and account list: human and --json.
  for (const argv of [["status"], ["account", "list"]]) {
    const res = await cli(argv);
    assert.equal(res.exitCode, 0);
    const line = (label) => res.stdout.split("\n").find((l) => l.split("\t")[2] === label);
    assert.match(line("a"), /\tthreshold 0\.9 \(own\)\t/u, `${argv.join(" ")}: a`);
    assert.match(line("b"), /\tthreshold 0\.98 \(default\)\t/u, `${argv.join(" ")}: b`);
    assert.match(res.stdout, /^#\tTier\tLabel\tThreshold\t/mu);
    const json = JSON.parse((await cli([...argv, "--json"])).stdout);
    assert.deepEqual(e7View(json.value), { a: [0.9, "account"], b: [0.98, "pool"], "-dash": [0.5, "account"] });
  }

  // config set switchThreshold moves only the (default) rows.
  const cfg = await cli(["config", "set", "switchThreshold", "0.8"]);
  assert.equal(cfg.exitCode, 0);
  const after = (await cli(["status"])).stdout;
  assert.match(after, /\tb\tthreshold 0\.8 \(default\)\t/u);
  assert.match(after, /\ta\tthreshold 0\.9 \(own\)\t/u);
  assert.match(after, /\t-dash\tthreshold 0\.5 \(own\)\t/u);

  // Satellite: READ_ONLY, exit 1.
  const sat = await e7Setup(t, { sharedText: owner.text(), homes: ["a", "b"], satellite: true });
  const ro = await sat.fake.harness.runCli(["account", "threshold", "a", "0.5", "--json"]);
  assert.equal(ro.exitCode, 1);
  assert.equal(JSON.parse(ro.stdout).error.code, "READ_ONLY");
  const roDefault = await sat.fake.harness.runCli(["account", "threshold", "a", "default", "--json"]);
  assert.equal(roDefault.exitCode, 1);
  assert.equal(JSON.parse(roDefault.stdout).error.code, "READ_ONLY");
});

/** Mounts the settings section from dist/app.js on the fake DOM; RPC goes to `fake`, calls are recorded. */
async function e7MountSettings(t, fake) {
  const { doc, FakeNode, FakeElement, FakeEvent } = createMinimalDom();
  const saved = [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime, globalThis.setInterval];
  const fakeWin = {
    document: doc, navigator: { userAgent: "node" }, HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, Event: FakeEvent, event: undefined,
    addEventListener() {}, removeEventListener() {},
  };
  doc.defaultView = fakeWin;
  globalThis.window = fakeWin;
  globalThis.document = doc;
  const React = require("react");
  const calls = [];
  globalThis.__bbPluginRuntime = {
    react: React,
    jsxRuntime: require("react/jsx-runtime"),
    pluginSdkApp: {
      definePluginApp: (setupFn) => setupFn,
      useRpc: () => ({
        call: async (method, input) => {
          const record = { method, input };
          calls.push(record);
          record.out = await fake.harness.callRpc(method, input);
          return record.out;
        },
      }),
    },
  };
  let quietPoll = null;
  const origSetInterval = saved[3];
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 15_000) quietPoll = fn;
    return origSetInterval(fn, ms, ...args);
  };
  const ReactDOM = require("react-dom");
  const { createRoot } = require("react-dom/client");
  const sections = [];
  const appMod = await import(`${pathToFileURL(join(process.cwd(), "dist", "app.js")).href}?e7=${Date.now()}-${Math.random()}`);
  appMod.default({ slots: { experimental_providerIcon: () => {}, settingsSection: (reg) => sections.push(reg) } });
  const container = new FakeElement("div", doc);
  doc.body.appendChild(container);
  const reactRoot = createRoot(container);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    ReactDOM.flushSync(() => reactRoot.unmount());
    await sleep(30);
    [globalThis.window, globalThis.document, globalThis.__bbPluginRuntime, globalThis.setInterval] = saved;
    assertCallsNameHost(calls);
  };
  t.after(unmount);
  ReactDOM.flushSync(() => {
    reactRoot.render(React.createElement(sections.find((x) => x.id === "agy-account-pool").component));
  });
  const row = (label) => findAll(container, (n) => n.nodeType === 1 && n.getAttribute("data-account") === label)[0];
  const ui = {
    container, calls, unmount,
    el: (label) => findByAriaLabel(container, label),
    row,
    type: (label, value) => setInputValue(findByAriaLabel(container, `Switch threshold for ${label}`), value, FakeEvent, ReactDOM),
    click: (ariaLabel) => clickElement(findByAriaLabel(container, ariaLabel), FakeEvent, ReactDOM),
    field: (label) => findByAriaLabel(container, `Switch threshold for ${label}`).value,
    save: (label) => findByAriaLabel(container, `Save switch threshold for ${label}`),
    useDefault: (label) => findByAriaLabel(container, `Use default switch threshold for ${label}`),
    hasDefaultMark: (label) => findAll(row(label), (n) => n.nodeType === 1 && n.tagName === "SPAN" && n.textContent === "default").length > 0,
    rowError: (label) => findAll(row(label), (n) => n.nodeType === 1 && n.getAttribute("role") === "alert")[0]?.textContent ?? null,
    idle: () => findByAriaLabel(container, "Refresh usage") && !findByAriaLabel(container, "Refresh usage").disabled,
    set: (ariaLabel, value) => setInputValue(findByAriaLabel(container, ariaLabel), value, FakeEvent, ReactDOM),
    firePoll: () => quietPoll(),
    retry: () => clickElement(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Retry")[0], FakeEvent, ReactDOM),
    poll: async () => {
      const before = calls.filter((c) => c.method === "agy-pool.v1.status").length;
      quietPoll();
      await waitFor(() => calls.filter((c) => c.method === "agy-pool.v1.status" && c.out).length > before, 3_000, "quiet poll");
      await sleep(30);
    },
    thresholdCalls: () => calls.filter((c) => c.method === "agy-pool.v1.account.setSwitchThreshold"),
  };
  return ui;
}

test("UI per-account switch threshold: percent display and rounding, default mark, Save pins the exact pool value on a default row, Use default, validation, STALE_REVISION, read-only rows, help text, no top-bar field", async (t) => {
  const own = [["e98", 0.98], ["e985", 0.985], ["e98765", 0.98765], ["e7", 0.07], ["e0", 0], ["e100", 1], ["own", 0.123456789]];
  const defaults = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10"];
  const labels = [...own.map(([l]) => l), ...defaults];
  const owner = e7OwnerV2(t, Object.fromEntries(labels.map((l) => [l, e7Row()])), labels, [
    { kind: "setPoolConfig", key: "switchThreshold", value: 0.987654321 },
    ...own.map(([label, value]) => ({ kind: "setSwitchThreshold", label, switchThreshold: value })),
  ]);
  const { fake, bridgeDataDir } = await e7Setup(t, { sharedText: owner.text(), homes: labels });
  const stateFile = () => JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8"));
  const R = () => stateFile().routingRevision;
  const ui = await e7MountSettings(t, fake);
  await waitFor(() => ui.el("Switch threshold for d10") && ui.idle(), 4_000, "settings load");
  const lastCall = () => ui.thresholdCalls().at(-1);
  const saveAndWait = async (label, expected, note) => {
    const count = ui.thresholdCalls().length;
    ui.click(`Save switch threshold for ${label}`);
    await waitFor(() => ui.thresholdCalls().length > count && lastCall().out && ui.idle(), 3_000, note);
    assert.deepEqual(lastCall().input, expected, `${note}: RPC argument`);
    assert.equal(lastCall().out.ok, true, `${note}: ${JSON.stringify(lastCall().out.error)}`);
    await sleep(20);
  };

  // (1) No top-bar field; a "Switch at" block after Tier in every row; percent display.
  assert.equal(ui.el("Switch threshold"), undefined);
  assert.equal(ui.el("Save switch threshold"), undefined);
  for (const label of labels) {
    const row = ui.row(label);
    assert.match(row.textContent, /Switch at/u, `${label}: caption`);
    assert.match(row.textContent, /% used/u, `${label}: % used`);
    assert.ok(ui.save(label), `${label}: Save`);
    const order = findAll(row, (n) => n.nodeType === 1 && n.getAttribute("aria-label") !== null).map((n) => n.getAttribute("aria-label"));
    assert.ok(order.indexOf(`Tier for ${label}`) < order.indexOf(`Switch threshold for ${label}`), `${label}: after Tier`);
    assert.ok(order.indexOf(`Switch threshold for ${label}`) < order.indexOf(`Refresh ${label}`), `${label}: before Refresh quota`);
    assert.match(ui.el(`Switch threshold for ${label}`).getAttribute("aria-description"), /soft preference/u);
    assert.match(ui.el(`Switch threshold for ${label}`).getAttribute("title"), /not a ban/u);
  }
  assert.deepEqual(
    Object.fromEntries(own.map(([l]) => [l, ui.field(l)])),
    { e98: "98", e985: "98.5", e98765: "98.765", e7: "7", e0: "0", e100: "100", own: "12.345679" },
  );
  for (const [label] of own) {
    assert.equal(ui.hasDefaultMark(label), false, `${label}: no default mark`);
    assert.ok(ui.useDefault(label), `${label}: Use default`);
  }
  for (const label of defaults) {
    assert.equal(ui.field(label), "98.765432");
    assert.equal(ui.hasDefaultMark(label), true, `${label}: default mark`);
    assert.equal(ui.useDefault(label), undefined, `${label}: no Use default`);
    assert.equal(ui.save(label).disabled, false, `${label}: Save active without an edit`);
  }

  // (4) Own row, unchanged draft (untouched, other format, edited and returned): Save inactive, no request.
  assert.equal(ui.save("own").disabled, true);
  ui.type("own", "12,345679");
  assert.equal(ui.save("own").disabled, true, "12,345679 equals the shown 12.345679");
  ui.type("own", "20");
  assert.equal(ui.save("own").disabled, false);
  ui.type("own", "12.345679");
  assert.equal(ui.save("own").disabled, true, "edited and returned");
  ui.click("Save switch threshold for own");
  await sleep(50);
  assert.equal(ui.thresholdCalls().length, 0, "no request for an unchanged own row");
  assert.equal(stateFile().accounts.own.switchThreshold, 0.123456789);

  // (6) Empty or invalid input: Save active, a row error, no RPC, the text stays.
  for (const label of ["d9", "own"]) {
    for (const bad of ["101", "-1", "98%", "1e2", "98.1234567", ""]) {
      ui.type(label, bad);
      assert.equal(ui.save(label).disabled, false, `${label} "${bad}": Save active`);
      ui.click(`Save switch threshold for ${label}`);
      await waitFor(() => /Switch threshold must be a percentage/u.test(ui.rowError(label) ?? ""), 2_000, `${label} "${bad}" error`);
      assert.equal(ui.field(label), bad, `${label} "${bad}": the text stays`);
    }
  }
  assert.equal(ui.thresholdCalls().length, 0, "invalid input never calls RPC");
  ui.type("d9", "98.765432");
  ui.type("own", "12.345679");

  // (3) Default rows, unchanged by number: the exact pool value is sent.
  ui.type("d2", "98.765432");
  await saveAndWait("d2", { hostId: "h", label: "d2", switchThreshold: 0.987654321, expectedRevision: R() }, "d2 re-typed");
  ui.type("d3", "98,765432");
  await saveAndWait("d3", { hostId: "h", label: "d3", switchThreshold: 0.987654321, expectedRevision: R() }, "d3 comma");
  ui.type("d4", "50");
  ui.type("d4", "98.765432");
  await saveAndWait("d4", { hostId: "h", label: "d4", switchThreshold: 0.987654321, expectedRevision: R() }, "d4 edited and returned");

  // (5) Another number: p / 100.
  ui.type("d5", "98,5");
  await saveAndWait("d5", { hostId: "h", label: "d5", switchThreshold: 0.985, expectedRevision: R() }, "d5 98,5");
  assert.equal(ui.field("d5"), "98.5");
  ui.type("d6", "98.765");
  await saveAndWait("d6", { hostId: "h", label: "d6", switchThreshold: 0.98765, expectedRevision: R() }, "d6 98.765");
  assert.equal(ui.field("d6"), "98.765");
  ui.type("own", "7");
  await saveAndWait("own", { hostId: "h", label: "own", switchThreshold: 0.07, expectedRevision: R() }, "own 7");
  assert.equal(stateFile().accounts.own.switchThreshold, 0.07);

  // (9) STALE_REVISION: reload, the draft stays, the retry uses the new revision.
  ui.type("own", "90");
  const staleRev = R();
  mutatePoolState(bridgeDataDir, { kind: "setTier", label: "e98", tier: 3 });
  const count = ui.thresholdCalls().length;
  ui.click("Save switch threshold for own");
  await waitFor(() => ui.thresholdCalls().length > count && lastCall().out && ui.idle() &&
    /reloaded latest state/u.test(ui.rowError("own") ?? ""), 3_000, "own STALE_REVISION");
  assert.equal(lastCall().out.error.code, "STALE_REVISION");
  assert.deepEqual(lastCall().input, { hostId: "h", label: "own", switchThreshold: 0.9, expectedRevision: staleRev });
  assert.equal(ui.field("own"), "90", "the draft survives STALE_REVISION");
  assert.equal(ui.save("own").disabled, false);
  await saveAndWait("own", { hostId: "h", label: "own", switchThreshold: 0.9, expectedRevision: staleRev + 1 }, "own retry");

  // (8) Use default.
  const ucount = ui.thresholdCalls().length;
  const urev = R();
  ui.click("Use default switch threshold for own");
  await waitFor(() => ui.thresholdCalls().length > ucount && lastCall().out && ui.idle(), 3_000, "Use default");
  assert.deepEqual(lastCall().input, { hostId: "h", label: "own", switchThreshold: null, expectedRevision: urev });
  await sleep(20);
  assert.equal(ui.field("own"), "98.765432");
  assert.equal(ui.hasDefaultMark("own"), true);
  assert.equal(ui.useDefault("own"), undefined);
  assert.equal(ui.save("own").disabled, false);
  assert.equal(Object.hasOwn(stateFile().accounts.own, "switchThreshold"), false);

  // (2) Default row, untouched: pins the exact pool value; afterwards an own row.
  await saveAndWait("d1", { hostId: "h", label: "d1", switchThreshold: 0.987654321, expectedRevision: R() }, "d1 untouched");
  assert.equal(ui.field("d1"), "98.765432");
  assert.equal(ui.hasDefaultMark("d1"), false);
  assert.ok(ui.useDefault("d1"));
  assert.equal(ui.save("d1").disabled, true);
  assert.equal(stateFile().accounts.d1.switchThreshold, 0.987654321);

  // (7) Status reads during an edit.
  ui.type("d7", "90");
  await ui.poll();
  assert.equal(ui.field("d7"), "90");
  assert.equal(ui.save("d7").disabled, false);
  await saveAndWait("d7", { hostId: "h", label: "d7", switchThreshold: 0.9, expectedRevision: R() }, "d7 after a quiet poll");
  ui.type("d8", "50");
  ui.type("e7", "20");
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.5 });
  mutatePoolState(bridgeDataDir, { kind: "setSwitchThreshold", label: "e7", switchThreshold: 0.2 });
  const R2 = R();
  await ui.poll();
  assert.equal(ui.field("d8"), "50", "the changed draft survives the poll");
  assert.equal(ui.field("d10"), "50", "an untouched default row shows the new pool value");
  assert.equal(ui.field("d9"), "98.765432", "an entered text equal to the former shown value stays");
  assert.equal(ui.field("own"), "50");
  assert.equal(ui.field("d1"), "98.765432", "a pinned row keeps its own value after config set");
  assert.equal(ui.field("e7"), "20");
  assert.equal(ui.save("e7").disabled, true, "own row draft equal to the new shown value: Save inactive");
  assert.equal(ui.save("d8").disabled, false);
  await saveAndWait("d8", { hostId: "h", label: "d8", switchThreshold: 0.5, expectedRevision: R2 }, "d8 equal to the new pool value");

  // (11) Help.
  const help = findAll(ui.container, (n) => n.nodeType === 1 && n.tagName === "DETAILS")[0].textContent;
  for (const phrase of [
    "Switch at", "switch threshold", "soft preference for new threads inside the tier", "not a ban",
    "keep working", "a lower tier stays reserve", "both groups (Gemini and Claude 3P)", "both windows (5h and 7d)",
    "Rows marked default use the pool threshold", "Pool default: 50 % used",
    "bb provider-agy-pool config set switchThreshold <0..1>", "Expiring first",
  ]) {
    assert.ok(help.includes(phrase), `help mentions "${phrase}"`);
  }
  assert.equal(help.includes("Switch threshold"), false, "no Switch threshold item in the help");
  await ui.unmount();

  // (10) Satellite and localOnly rows: Save and Use default unavailable.
  const satOwner = e7OwnerV2(t, { a: e7Row(), b: e7Row() }, ["a", "b"], [
    { kind: "setSwitchThreshold", label: "a", switchThreshold: 0.6 },
  ]);
  const sat = await e7Setup(t, { sharedText: satOwner.text(), homes: ["a", "b", "loc"], satellite: true });
  const satUi = await e7MountSettings(t, sat.fake);
  await waitFor(() => satUi.el("Switch threshold for loc") && satUi.idle(), 4_000, "satellite load");
  for (const label of ["a", "b", "loc"]) {
    assert.equal(satUi.save(label).disabled, true, `${label}: Save disabled on a satellite`);
    assert.equal(satUi.el(`Switch threshold for ${label}`).disabled, true);
  }
  assert.equal(satUi.useDefault("a").disabled, true);
  assert.equal(satUi.field("a"), "60");
  assert.equal(satUi.field("loc"), "98");
  assert.equal(satUi.hasDefaultMark("loc"), true);
  assert.equal(satUi.thresholdCalls().length, 0);
});

test("UI entered threshold text stays until Save, Use default or the account is gone: equal to the shown value, a poll, STALE_REVISION; both attempts send exact arguments", async (t) => {
  const labels = ["d", "e", "gone", "own"];
  const owner = e7OwnerV2(t, Object.fromEntries(labels.map((l) => [l, e7Row()])), labels, [
    { kind: "setPoolConfig", key: "switchThreshold", value: 0.98765432 },
    { kind: "setSwitchThreshold", label: "own", switchThreshold: 0.5 },
  ]);
  const { fake, bridgeDataDir } = await e7Setup(t, { sharedText: owner.text(), homes: labels });
  const stateFile = () => JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8"));
  const ui = await e7MountSettings(t, fake);
  await waitFor(() => ui.el("Switch threshold for own") && ui.idle(), 4_000, "settings load");
  const lastCall = () => ui.thresholdCalls().at(-1);
  const press = async (name, note) => {
    const count = ui.thresholdCalls().length;
    ui.click(name);
    await waitFor(() => ui.thresholdCalls().length > count && lastCall().out && ui.idle(), 3_000, note);
    await sleep(20);
  };

  // The contract example: the draft equals the shown number, the pool value changes elsewhere.
  assert.equal(ui.field("d"), "98.765432");
  ui.type("d", "98,765432");
  ui.type("gone", "98,765432");
  ui.type("own", "50,0");
  assert.equal(ui.save("own").disabled, true, "50,0 equals the shown 50");
  const rev = stateFile().routingRevision;
  mutatePoolState(bridgeDataDir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.4 });
  await press("Save switch threshold for d", "first attempt");
  assert.equal(lastCall().out.error.code, "STALE_REVISION");
  assert.deepEqual(lastCall().input, { hostId: "h", label: "d", switchThreshold: 0.98765432, expectedRevision: rev });
  assert.match(ui.rowError("d"), /reloaded latest state/u);
  assert.equal(ui.field("d"), "98,765432", "the entered text survives STALE_REVISION");
  assert.equal(ui.field("e"), "40", "an untouched field shows the new value");
  assert.equal(ui.save("d").disabled, false);
  await press("Save switch threshold for d", "retry");
  assert.deepEqual(lastCall().input, { hostId: "h", label: "d", switchThreshold: 0.98765432, expectedRevision: rev + 1 });
  assert.equal(lastCall().out.ok, true);
  assert.equal(ui.field("d"), "98.765432", "a successful Save drops the draft");
  assert.equal(stateFile().accounts.d.switchThreshold, 0.98765432);

  // A poll: the text stays, Save follows the last shown value.
  assert.equal(ui.field("own"), "50,0");
  mutatePoolState(bridgeDataDir, { kind: "setSwitchThreshold", label: "own", switchThreshold: 0.6 });
  await ui.poll();
  assert.equal(ui.field("own"), "50,0", "the entered text survives a poll");
  assert.equal(ui.save("own").disabled, false, "50,0 differs from the new shown 60");
  mutatePoolState(bridgeDataDir, { kind: "setSwitchThreshold", label: "own", switchThreshold: 0.5 });
  await ui.poll();
  assert.equal(ui.field("own"), "50,0");
  assert.equal(ui.save("own").disabled, true, "equal to the last shown value again");

  // Use default drops the draft.
  await press("Use default switch threshold for own", "Use default");
  assert.deepEqual(lastCall().input, { hostId: "h", label: "own", switchThreshold: null, expectedRevision: stateFile().routingRevision - 1 });
  assert.equal(ui.field("own"), "40");

  // A gone account drops its draft; the returned row starts untouched.
  assert.equal(ui.field("gone"), "98,765432");
  const home = join(bridgeDataDir, "accounts", "gone");
  rmSync(home, { recursive: true });
  await ui.poll();
  assert.equal(ui.row("gone") === undefined, true);
  createBridgeAccounts(bridgeDataDir, ["gone"]);
  await ui.poll();
  assert.equal(ui.field("gone"), "40");
});

test("UI account labels constructor, __proto__ and toString: the section renders, threshold, tier, position and cooldown group belong to their row only", async (t) => {
  const labels = ["constructor", "__proto__", "toString"];
  const owner = e7OwnerV2(t, Object.fromEntries(labels.map((l) => [l, e7Row()])), labels, [
    { kind: "setPoolConfig", key: "switchThreshold", value: 0.987654321 },
  ]);
  const { fake, bridgeDataDir } = await e7Setup(t, { sharedText: owner.text(), homes: labels });
  const R = () => JSON.parse(readFileSync(join(bridgeDataDir, "accounts-state.json"), "utf8")).routingRevision;
  const ui = await e7MountSettings(t, fake);
  await waitFor(() => ui.el("Switch threshold for toString") && ui.idle(), 4_000, "settings load");
  const act = async (method, name, expected) => {
    const ofMethod = () => ui.calls.filter((c) => c.method === method);
    const count = ofMethod().length;
    ui.click(name);
    await waitFor(() => ofMethod().length > count && ofMethod().at(-1).out && ui.idle(), 3_000, name);
    assert.deepEqual(ofMethod().at(-1).input, expected, name);
    assert.equal(ofMethod().at(-1).out.ok, true, `${name}: ${JSON.stringify(ofMethod().at(-1).out.error)}`);
    await sleep(20);
  };
  for (const label of labels) {
    assert.equal(ui.field(label), "98.765432", `${label}: untouched field`);
    assert.equal(ui.hasDefaultMark(label), true);
    assert.equal(ui.el(`Tier for ${label}`).value, "10");
    assert.match(ui.el(`Position for ${label}`).value, /^[123]$/u);
    assert.equal(ui.el(`Cooldown group for ${label}`).value, "all");
  }
  for (const label of ["constructor", "__proto__"]) {
    await act("agy-pool.v1.account.setSwitchThreshold", `Save switch threshold for ${label}`,
      { hostId: "h", label, switchThreshold: 0.987654321, expectedRevision: R() });
    assert.equal(ui.save(label).disabled, true);
    ui.type(label, "70");
    await ui.poll();
    assert.equal(ui.field(label), "70", `${label}: the draft survives a poll`);
    await act("agy-pool.v1.account.setSwitchThreshold", `Save switch threshold for ${label}`,
      { hostId: "h", label, switchThreshold: 0.7, expectedRevision: R() });
    ui.set(`Tier for ${label}`, "4");
    await ui.poll();
    assert.equal(ui.el(`Tier for ${label}`).value, "4");
    await act("agy-pool.v1.account.setTier", `Save tier for ${label}`, { hostId: "h", label, tier: 4, expectedRevision: R() });
    ui.set(`Position for ${label}`, "9");
    assert.equal(ui.el(`Position for ${label}`).value, "9");
    ui.set(`Cooldown group for ${label}`, "3p");
    await act("agy-pool.v1.account.clearCooldown", `Clear cooldown for ${label}`, { hostId: "h", label, group: "3p" });
  }
  assert.equal(ui.field("toString"), "98.765432");
  assert.equal(ui.el("Tier for toString").value, "10");
  assert.equal(ui.el("Cooldown group for toString").value, "all");
});

/**
 * Two owner machines `ha` and `hb` with the same labels, different pool thresholds and revisions.
 * `gate(pred)` holds the answers of matching calls (the call itself runs at once) until `release()`;
 * an `answer` that returns an Error makes the call reject at that moment. With `prepare` the gates
 * are set before the section mounts, and the caller waits for the load itself.
 */
async function e7TwoMachines(t, { prepare, hostList } = {}) {
  const { hostEntry, serverPlugin } = await importBuiltHostAndServer();
  const root = mkdtempSync(join(tmpdir(), "agy-e7-two-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = {};
  const hosts = {};
  for (const [id, mutations] of Object.entries({
    ha: [{ kind: "setPoolConfig", key: "switchThreshold", value: 0.987654321 }],
    hb: [
      { kind: "setPoolConfig", key: "switchThreshold", value: 0.912345678 },
      { kind: "setTier", label: "y", tier: 6 },
      { kind: "setTier", label: "y", tier: 7 },
    ],
  })) {
    const hostDataDir = join(root, id, "host-data");
    mkdirSync(hostDataDir, { recursive: true });
    dirs[id] = join(root, id, "bridge-data");
    createBridgeAccounts(dirs[id], ["x", "y"]);
    writeFileSync(join(dirs[id], "accounts-state.json"),
      e7OwnerV2(t, { x: e7Row(), y: e7Row() }, ["x", "y"], mutations).text());
    hosts[id] = { hostDataDir, tempDir: join(root, id, "tmp") };
  }
  const { fake, hostHarnesses } = wireServerWithHostEntries({
    hostEntry, serverPlugin, fastCliPoll: true, hosts,
    hostList: hostList ?? (() => Object.keys(hosts).map((id) => makeHostResponse({ id, name: id, status: "connected" }))),
  });
  t.after(async () => {
    for (const h of hostHarnesses.values()) await h.experimental_dispose();
  });
  const gates = [];
  const gate = (pred, answer) => {
    let release;
    const opened = new Promise((resolve) => { release = resolve; });
    const g = { pred, answer, opened, held: 0, delivered: 0, release: () => { gates.splice(gates.indexOf(g), 1); release(); } };
    gates.push(g);
    return g;
  };
  const callRpc = async (method, input) => {
    const g = gates.find((x) => x.pred(method, input));
    const out = g?.answer ? g.answer(input) : await fake.harness.callRpc(method, input);
    if (g) {
      g.held++;
      await g.opened;
      g.delivered++;
    }
    if (out instanceof Error) throw out;
    return out;
  };
  prepare?.(gate);
  const ui = await e7MountSettings(t, { harness: { callRpc } });
  if (!prepare) await waitFor(() => ui.el("Switch threshold for y") && ui.idle(), 4_000, "settings load");
  const R = (id) => JSON.parse(readFileSync(join(dirs[id], "accounts-state.json"), "utf8")).routingRevision;
  const statusOf = (hostId) => (method, input) => method === "agy-pool.v1.status" && input.hostId === hostId;
  const settle = async (g) => {
    const { held } = g;
    g.release();
    await waitFor(() => g.delivered === held, 3_000, "held answer delivered");
    await sleep(40);
  };
  const act = async (method, name, expected) => {
    const ofMethod = () => ui.calls.filter((c) => c.method === method);
    const count = ofMethod().length;
    ui.click(name);
    await waitFor(() => ofMethod().length > count && ofMethod().at(-1).out && ui.idle(), 3_000, name);
    assert.deepEqual(ofMethod().at(-1).input, expected, name);
    assert.equal(ofMethod().at(-1).out.ok, true, `${name}: ${JSON.stringify(ofMethod().at(-1).out.error)}`);
    await sleep(20);
  };
  const controls = () => findAll(ui.container, (n) => n.nodeType === 1 &&
    ["BUTTON", "INPUT", "SELECT"].includes(n.tagName) && n.getAttribute("aria-label") !== "Host machine");
  const alerts = () => findAll(ui.container, (n) => n.nodeType === 1 && n.getAttribute("role") === "alert").map((n) => n.textContent);
  return { ui, dirs, gate, statusOf, settle, act, R, controls, alerts };
}

test("UI machine change: a late poll answer of the previous machine is dropped, controls wait for the selected machine's status, threshold and tier take host, revision and pool value from it", async (t) => {
  const { ui, gate, statusOf, settle, act, R, controls, alerts } = await e7TwoMachines(t);
  assert.notEqual(R("ha"), R("hb"));
  assert.equal(ui.field("x"), "98.765432");
  ui.type("x", "33");
  ui.set("Tier for x", "3");
  ui.set("Cooldown group for x", "3p");

  const early = gate(statusOf("ha"));
  ui.firePoll();
  await waitFor(() => early.held === 1, 3_000, "early poll of ha held");
  early.pred = () => false;
  const late = gate(statusOf("ha"));
  ui.firePoll();
  await waitFor(() => late.held === 1, 3_000, "late poll of ha held");
  const first = gate(statusOf("hb"));
  ui.set("Host machine", "hb");
  await waitFor(() => first.held === 1, 3_000, "first status of hb held");

  const noActions = (note) => {
    assert.equal(ui.row("x") === undefined, true, `${note}: no account rows`);
    assert.ok(controls().length > 0);
    for (const control of controls()) {
      assert.equal(control.disabled, true, `${note}: ${control.getAttribute("aria-label")} is unavailable`);
    }
  };
  noActions("before the status of hb");
  await settle(early);
  noActions("after a late answer of ha");
  await settle(first);
  const showsB = (note) => {
    assert.equal(ui.el("Host machine").value, "hb", note);
    assert.equal(ui.field("x"), "91.234568", `${note}: threshold of hb, no draft of ha`);
    assert.equal(ui.el("Tier for x").value, "10", `${note}: no tier draft of ha`);
    assert.equal(ui.el("Tier for y").value, "7", `${note}: tier of hb`);
    assert.equal(ui.el("Cooldown group for x").value, "all", note);
    assert.deepEqual(alerts(), [], note);
  };
  showsB("hb loaded");
  await settle(late);
  showsB("after the second late answer of ha");
  await act("agy-pool.v1.account.setSwitchThreshold", "Save switch threshold for x",
    { hostId: "hb", label: "x", switchThreshold: 0.912345678, expectedRevision: R("hb") });
  ui.set("Tier for x", "5");
  await act("agy-pool.v1.account.setTier", "Save tier for x", { hostId: "hb", label: "x", tier: 5, expectedRevision: R("hb") });
});

test("UI machine change A -> B -> A: an answer requested for the first selection of A is dropped", async (t) => {
  const { ui, dirs, gate, statusOf, settle, act, R } = await e7TwoMachines(t);
  const old = gate(statusOf("ha"));
  ui.firePoll();
  await waitFor(() => old.held === 1, 3_000, "poll of ha held");
  old.pred = () => false;
  ui.set("Host machine", "hb");
  await waitFor(() => ui.el("Tier for y")?.value === "7" && ui.idle(), 3_000, "hb loaded");
  mutatePoolState(dirs.ha, { kind: "setPoolConfig", key: "switchThreshold", value: 0.4 });
  ui.set("Host machine", "ha");
  await waitFor(() => ui.el("Tier for y")?.value === "10" && ui.idle(), 3_000, "ha loaded again");
  assert.equal(ui.field("x"), "40");
  ui.set("Tier for y", "4");
  await settle(old);
  assert.equal(ui.field("x"), "40", "the old answer does not return the old threshold");
  assert.equal(ui.el("Tier for y").value, "4");
  await act("agy-pool.v1.account.setSwitchThreshold", "Save switch threshold for x",
    { hostId: "ha", label: "x", switchThreshold: 0.4, expectedRevision: R("ha") });
  ui.set("Tier for y", "4");
  await act("agy-pool.v1.account.setTier", "Save tier for y", { hostId: "ha", label: "y", tier: 4, expectedRevision: R("ha") });
});

test("UI machine change: late answers of a mutation, its STALE_REVISION and error, and of a refresh job of the previous machine change nothing", async (t) => {
  const { ui, gate, settle, act, R, alerts } = await e7TwoMachines(t);
  const toHost = async (id, tierOfY) => {
    ui.set("Host machine", id);
    await waitFor(() => ui.el("Tier for y")?.value === tierOfY && ui.idle(), 3_000, `${id} loaded and idle`);
  };
  const job = (status) => ({ ok: true, value: {
    jobId: "job-1", hostId: "ha", status,
    accounts: [{ label: "x", status: status === "running" ? "pending" : "updated" }],
  } });
  const fail = (code) => () => ({ ok: false, error: { code, message: "late answer" } });
  const cases = [
    ["tier saved", "agy-pool.v1.account.setTier", undefined, () => { ui.set("Tier for x", "3"); ui.click("Save tier for x"); }],
    ["threshold STALE_REVISION", "agy-pool.v1.account.setSwitchThreshold", fail("STALE_REVISION"), () => ui.click("Save switch threshold for x")],
    ["enabled HOST_UNAVAILABLE", "agy-pool.v1.account.setEnabled", fail("HOST_UNAVAILABLE"), () => ui.click("Enable x")],
    ["strategy IO_ERROR", "agy-pool.v1.config.set", fail("IO_ERROR"), () => ui.set("Account selection strategy", "first")],
    ["refresh started", "agy-pool.v1.refresh", () => job("running"), () => ui.click("Refresh usage")],
  ];
  for (const [note, method, answer, start] of cases) {
    const g = gate((m) => m === method, answer);
    start();
    await waitFor(() => g.held === 1, 3_000, `${note}: held`);
    await toHost("hb", "7");
    ui.type("x", "55");
    const statusCalls = ui.calls.filter((c) => c.method === "agy-pool.v1.status").length;
    await settle(g);
    assert.equal(ui.field("x"), "55", `${note}: the draft of hb stays`);
    assert.equal(ui.el("Tier for y").value, "7", `${note}: the status of hb stays`);
    assert.equal(ui.el("Tier for x").value, "10", note);
    assert.deepEqual(alerts(), [], `${note}: no error`);
    assert.equal(/Refresh/u.test(ui.container.textContent.replace(/Refresh (usage|quota)|Refresh usage \/ Refresh quota/gu, "")), false, `${note}: no notice`);
    assert.equal(ui.calls.filter((c) => c.method === "agy-pool.v1.status").length, statusCalls, `${note}: no reload`);
    await toHost("ha", "10");
  }

  // A running refresh job: its poll answer arrives after the machine change.
  const started = gate((m) => m === "agy-pool.v1.refresh", () => job("running"));
  const polled = gate((m) => m === "agy-pool.v1.refresh.status", () => job("completed"));
  ui.click("Refresh usage");
  await waitFor(() => started.held === 1, 3_000, "refresh sent");
  await settle(started);
  assert.match(ui.container.textContent, /Refreshing usage \(0\/1\)/u);
  await waitFor(() => polled.held === 1, 4_000, "refresh.status held");
  await toHost("hb", "7");
  assert.equal(/Refreshing usage/u.test(ui.container.textContent), false, "the notice of ha is gone");
  await settle(polled);
  assert.equal(/Refresh completed/u.test(ui.container.textContent), false, "no notice of ha on hb");

  // An own action of hb still runs after a late answer of ha released its pending state.
  await act("agy-pool.v1.account.setSwitchThreshold", "Save switch threshold for x",
    { hostId: "hb", label: "x", switchThreshold: 0.912345678, expectedRevision: R("hb") });
});

// §8, one rule for the machine: only the machine list or the user selects it; until then the
// section calls nothing but `hosts`, and every other call carries hostId.

const isHostsCall = (method) => method === "agy-pool.v1.hosts";
const machine = (id, status = "connected") => makeHostResponse({ id, name: id, status });
const listed = (...ids) => ({ ok: true, value: { hosts: ids.map((id) => ({ id, name: id, connected: true })) } });
const LIST_REFUSED = { ok: false, error: { code: "HOST_UNAVAILABLE", message: "list refused" } };
const methodsOf = (calls) => calls.map((c) => c.method);
const statusInputs = (ui) => ui.calls.filter((c) => c.method === "agy-pool.v1.status").map((c) => c.input);
const isLoading = (ui) => ui.container.textContent.includes("Loading account pool...");
const hostOptions = (ui) =>
  findAll(ui.el("Host machine"), (n) => n.tagName === "OPTION").map((n) => n.value ?? n.getAttribute("value"));
const machineShown = (ui) => () => ui.row("x") !== undefined && ui.idle();

test("UI machine discovery: while the machine list is delayed past the poll interval only hosts is called; its answer selects the first connected machine and loads its status", async (t) => {
  let list;
  const { ui, settle, alerts } = await e7TwoMachines(t, {
    hostList: () => [machine("off", "disconnected"), machine("ha"), machine("hb")],
    prepare: (gate) => { list = gate(isHostsCall); },
  });
  await waitFor(() => list.held === 1, 3_000, "machine list held");
  for (let i = 0; i < 2; i++) {
    ui.firePoll();
    await sleep(40);
  }
  assert.deepEqual(methodsOf(ui.calls), Array(3).fill("agy-pool.v1.hosts"), "no call but hosts before a machine is selected");
  assert.equal(isLoading(ui), true, "a quiet list read keeps Loading");
  assert.deepEqual(alerts(), []);
  await settle(list);
  await waitFor(machineShown(ui), 3_000, "status of the selected machine");
  assert.equal(ui.el("Host machine").value, "ha");
  assert.equal(ui.field("x"), "98.765432");
  assert.deepEqual(statusInputs(ui), [{ hostId: "ha" }], "three list answers, one selection, one status");
  assert.equal(isLoading(ui), false);
});

test("UI machine discovery: two overlapping list reads — the first answer selects the machine; a late answer, refusal or exception of the other changes no machine, draft, error or pending action", async (t) => {
  const lateOutcomes = {
    "late answer": () => listed("hb", "ha"),
    "late refusal": () => LIST_REFUSED,
    "late exception": () => new Error("late transport error"),
  };
  for (const via of ["poll", "Retry"]) {
    for (const [outcome, answer] of Object.entries(lateOutcomes)) {
      const note = `${via}, ${outcome}`;
      let first;
      const { ui, gate, settle, R, alerts } = await e7TwoMachines(t, {
        hostList: () => [machine("ha"), machine("hb", "disconnected")],
        prepare: (g) => { first = g(isHostsCall, answer); },
      });
      await waitFor(() => first.held === 1, 3_000, `${note}: first read held`);
      first.pred = () => false;
      if (via === "Retry") {
        const refused = gate(isHostsCall, () => LIST_REFUSED);
        ui.firePoll();
        await waitFor(() => refused.held === 1, 3_000, `${note}: poll of the list`);
        await settle(refused);
        assert.match(alerts().join(), /HOST_UNAVAILABLE: list refused/u, note);
        ui.retry();
      } else {
        ui.firePoll();
      }
      await waitFor(machineShown(ui), 3_000, `${note}: the other read selects ha`);
      ui.type("x", "98,0");

      // Retry: an action is pending when the late outcome arrives; poll: a row error is shown.
      const action = gate((m) => m === "agy-pool.v1.account.setTier");
      ui.set("Tier for y", via === "Retry" ? "5" : "0");
      ui.click("Save tier for y");
      if (via === "Retry") await waitFor(() => action.held === 1, 3_000, `${note}: action pending`);
      const view = () => ({
        machine: ui.el("Host machine")?.value, threshold: ui.el("Switch threshold for x")?.value, tier: ui.el("Tier for y")?.value,
        alerts: alerts(), idle: ui.idle(), loading: isLoading(ui), calls: ui.calls.length,
      });
      const before = view();
      assert.equal(before.threshold, "98,0", note);
      assert.equal(before.idle, via !== "Retry", note);
      assert.equal(before.alerts.length, via === "Retry" ? 0 : 1, note);
      await settle(first);
      assert.deepEqual(view(), { ...before, machine: "ha" }, `${note}: nothing changed`);
      assert.deepEqual(hostOptions(ui), ["ha", "hb"], `${note}: the Host options stay those of the answer that selected the machine`);
      if (via === "Retry") {
        await settle(action);
        await waitFor(() => ui.idle(), 3_000, `${note}: action finished`);
      }
      const expectedRevision = R("ha");
      ui.click("Save switch threshold for x");
      await waitFor(() => ui.thresholdCalls()[0]?.out && ui.idle(), 3_000, `${note}: Save`);
      assert.deepEqual(ui.thresholdCalls()[0].input, { hostId: "ha", label: "x", switchThreshold: 0.98, expectedRevision }, note);
      assert.equal(ui.thresholdCalls()[0].out.ok, true, note);
      await ui.unmount();
    }
  }
});

test("UI machine discovery: a late list without the machine the user selected is dropped — Host, its options and the entered threshold stay, Save goes to the shown machine", async (t) => {
  let first;
  const { ui, gate, settle, R, alerts } = await e7TwoMachines(t, {
    prepare: (g) => { first = g(isHostsCall, () => listed("ha", "hb")); },
  });
  await waitFor(() => first.held === 1, 3_000, "first read held");
  first.pred = () => false;
  const late = gate(isHostsCall, () => listed("ha", "hc"));
  ui.firePoll();
  await waitFor(() => late.held === 1, 3_000, "poll of the list held");
  await settle(first);
  await waitFor(machineShown(ui), 3_000, "ha loaded");
  ui.set("Host machine", "hb");
  await waitFor(() => ui.el("Switch threshold for x")?.value === "91.234568" && ui.idle(), 3_000, "hb loaded");
  ui.type("x", "42");
  await settle(late);
  assert.equal(ui.el("Host machine").value, "hb", "Host still shows the selected machine");
  assert.deepEqual(hostOptions(ui), ["ha", "hb"], "the Host options stay");
  assert.equal(ui.field("x"), "42", "the entered threshold stays");
  assert.deepEqual(alerts(), []);
  const expectedRevision = R("hb");
  ui.click("Save switch threshold for x");
  await waitFor(() => ui.thresholdCalls()[0]?.out && ui.idle(), 3_000, "Save");
  assert.deepEqual(ui.thresholdCalls()[0].input, { hostId: "hb", label: "x", switchThreshold: 0.42, expectedRevision });
  assert.equal(ui.thresholdCalls()[0].out.ok, true);
});

for (const [via, title] of [
  ["Retry", "Retry after a failed machine list reads the list again, shows the Host selector and loads the status with hostId"],
  ["poll", "the background poll recovers from a failed machine list the same way without touching the indicators"],
]) {
  test(`UI machine discovery: ${title}`, async (t) => {
    for (const answer of [() => LIST_REFUSED, () => new Error("list refused")]) {
      let failed;
      const { ui, gate, settle, alerts } = await e7TwoMachines(t, {
        prepare: (g) => { failed = g(isHostsCall, answer); },
      });
      await waitFor(() => failed.held === 1, 3_000, "machine list held");
      await settle(failed);
      const shownError = alerts();
      assert.match(shownError.join(), /HOST_UNAVAILABLE: list refused.*Retry/u);
      assert.equal(isLoading(ui), false, "Loading does not hang");

      const again = gate(isHostsCall);
      if (via === "Retry") ui.retry();
      else ui.firePoll();
      await sleep(40);
      assert.deepEqual(methodsOf(ui.calls), Array(2).fill("agy-pool.v1.hosts"), "the list is read again, no status without a machine");
      assert.deepEqual(alerts(), shownError);
      assert.equal(isLoading(ui), false);
      await settle(again);
      await waitFor(machineShown(ui), 3_000, "status after recovery");
      assert.equal(ui.el("Host machine").value, "ha");
      assert.deepEqual(statusInputs(ui), [{ hostId: "ha" }]);
      assert.deepEqual(alerts(), []);
      await ui.unmount();
    }
  });
}

test("UI machine discovery: an empty machine list is HOST_UNAVAILABLE with Retry, and a machine that appears later is selected", async (t) => {
  let machines = [];
  const { ui, alerts } = await e7TwoMachines(t, { hostList: () => machines, prepare: () => {} });
  const emptyError = /HOST_UNAVAILABLE: No machines found\. Connect a machine to bb, then press Retry\./u;
  await waitFor(() => alerts().length > 0, 3_000, "empty list error");
  assert.match(alerts().join(), emptyError);
  assert.equal(isLoading(ui), false, "Loading does not hang");
  ui.retry();
  await sleep(40);
  assert.match(alerts().join(), emptyError);
  assert.equal(isLoading(ui), false, "Loading does not hang after Retry");
  assert.deepEqual(methodsOf(ui.calls), Array(2).fill("agy-pool.v1.hosts"));
  machines = [machine("hb", "disconnected")];
  ui.firePoll();
  await waitFor(() => statusInputs(ui).length === 1 && alerts().length > 0, 3_000, "a disconnected machine is still selected");
  assert.deepEqual(statusInputs(ui), [{ hostId: "hb" }]);
  machines = [machine("hb")];
  ui.retry();
  await waitFor(machineShown(ui), 3_000, "the selected machine is back");
  assert.equal(ui.field("x"), "91.234568");
  assert.deepEqual(statusInputs(ui), [{ hostId: "hb" }, { hostId: "hb" }]);
  assert.deepEqual(alerts(), []);
});

/**
 * Acceptance tests for PLUG-485 Phase 1 (v2):
 * CRITICAL_SETTINGS (`workerPool`, `allowRemoteWorkers`), bb.host transport,
 * WorkerPoolHealth, anti-flap & pool CLI, streaming git bundle & quarantine ref.
 */
import assert from "node:assert/strict";
import test, { after, afterEach, beforeEach } from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import hostEntry, {
  createWorkerHostRuntime,
  readBackingDiskStatus,
  resolveDefaultCacheRoot,
  resolveEphemeralWorktreeDir,
} from "../src/host.js";
import { createT } from "../src/i18n/index.js";
import {
  ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON,
  REMOTE_CHECK_STREAM_CAP_BYTES,
  WORKER_POOL_DEFAULT_ACCEPTED_JSON,
  WORKER_POOL_PROTOCOL_VERSION,
  isProjectAllowedRemoteWorkers,
  isWorkerPoolSettingPendingApproval,
  parseAllowRemoteWorkers,
  parseWorkerPoolConfig,
  truncateUtf8Tail,
  workerPoolHostContract,
  type WorkerHeartbeatResponse,
} from "../src/worker-pool-contract.js";
import {
  WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "../src/worker-pool.js";
import { makeTempDir } from "./helpers/temp.js";

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
delete process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) {
    process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
  } else {
    delete process.env.BB_THREAD_ID;
  }
});

const okCli = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
function fakeCli(): BbCli {
  return { run: async () => okCli() };
}
function fakeCmd(): CmdRunner {
  return { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
}

const activeHosts: Array<{ harness: { dispose: () => Promise<void> } }> = [];
afterEach(async () => {
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h) await h.harness.dispose();
  }
});

const flushAsync = () => new Promise((r) => setTimeout(r, 25));

async function createOrchestratorHost(
  settings: Record<string, string | boolean> = {},
) {
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-wp-host-"),
    settings: {
      workGraph: "off",
      approvalMode: "",
      language: "ru",
      ...settings,
    },
    sdk: {
      threads: {
        get: async (args: { threadId: string }) => ({
          id: args.threadId,
          archivedAt: null,
          deletedAt: null,
        }),
      },
    } as never,
  });
  activeHosts.push(host);

  const instance = await createPlugin(host.bb, {
    bbCli: fakeCli(),
    cmd: fakeCmd(),
  });

  const db = host.bb.storage.database();
  db.prepare(
    "INSERT OR REPLACE INTO thread_roles (thread_id, role, decided_at, source) VALUES (?, ?, ?, ?)",
  ).run("thr_coord", "orchestrator", Date.now(), "owner");

  return {
    ...host,
    db,
    getSettings: async () => instance.settings.get(),
  };
}

test("PLUG-485 (P1) workerPool and allowRemoteWorkers are CRITICAL_SETTINGS with accepted copy and fail-closed project gate", async () => {
  // (a) Defaults are fail-closed off
  const emptyPool = parseWorkerPoolConfig("");
  assert.equal(emptyPool.config.enabled, false);
  assert.deepEqual(emptyPool.config.nodes, []);
  assert.equal(emptyPool.errors.length, 0);

  assert.equal(isProjectAllowedRemoteWorkers("", "proj_a"), false);
  assert.equal(isProjectAllowedRemoteWorkers("{bad-json", "proj_a"), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: "true" }), "proj_a"), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: 1 }), "proj_a"), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: false }), "proj_a"), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: true }), "proj_b"), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: true }), ""), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: true }), null), false);
  assert.equal(isProjectAllowedRemoteWorkers(JSON.stringify({ proj_a: true }), "proj_a"), true);

  const nonBoolParsed = parseAllowRemoteWorkers(JSON.stringify({ proj_a: "yes", proj_b: true }));
  assert.equal(nonBoolParsed.projects.proj_a, false);
  assert.equal(nonBoolParsed.projects.proj_b, true);
  assert.ok(nonBoolParsed.errors.length >= 1);

  // Title length <= 160 in both RU and EN without setting values
  for (const lang of ["ru", "en"] as const) {
    const tr = createT(lang);
    for (const setting of ["workerPool", "allowRemoteWorkers"] as const) {
      const title = tr("pool.settingCard.title", { setting });
      assert.ok(title.length > 0 && title.length <= 160, `${lang} title length=${title.length}`);
      assert.ok(title.includes(setting));
    }
  }

  // (b) CRITICAL_SETTINGS in server.ts: startup accepted copy, outside_menu card, stale revision rejection, revert & keep
  for (const setting of ["workerPool", "allowRemoteWorkers"] as const) {
    const host = await createOrchestratorHost({ language: "ru" });
    const accepted = () =>
      (
        host.db
          .prepare(`SELECT value FROM plugin_meta WHERE key = 'workerpool_accepted:${setting}'`)
          .get() as { value: string } | undefined
      )?.value;
    const rev = () =>
      Number(
        (
          host.db
            .prepare(`SELECT value FROM plugin_meta WHERE key = 'workerpool_setting_rev:${setting}'`)
            .get() as { value: string } | undefined
        )?.value ?? 0,
      );

    const expectedInit =
      setting === "workerPool"
        ? WORKER_POOL_DEFAULT_ACCEPTED_JSON
        : ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON;
    assert.equal(accepted(), expectedInit);
    assert.equal(isWorkerPoolSettingPendingApproval(setting, "", accepted()), false);

    const val1 =
      setting === "workerPool"
        ? JSON.stringify({
            enabled: true,
            nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2 }],
          })
        : JSON.stringify({ proj_a: true });
    const val2 =
      setting === "workerPool"
        ? JSON.stringify({
            enabled: true,
            nodes: [{ id: "worker-b", hostId: "worker-b", maxCheckSlots: 1 }],
          })
        : JSON.stringify({ proj_a: true, proj_b: true });

    // First outside_menu change
    await host.harness.setSettings({ [setting]: val1 });
    await flushAsync();
    assert.equal(rev(), 1);
    assert.equal(accepted(), expectedInit, "accepted copy unchanged before Keep");
    assert.equal(isWorkerPoolSettingPendingApproval(setting, val1, accepted()), true);

    const changedEvents = host.db
      .prepare("SELECT payload FROM events WHERE kind = 'setting.changed' ORDER BY id")
      .all() as { payload: string }[];
    assert.ok(
      changedEvents.some((e) => e.payload.includes(`"${setting}"`) && e.payload.includes("outside_menu")),
    );

    const card1 = host.harness.pendingInteractions.find(
      (c) => (c.payload as Record<string, unknown>).setting === setting,
    );
    assert.ok(card1, `card1 created for ${setting}`);
    assert.ok(card1.title.length <= 160);
    assert.ok(!card1.title.includes(val1));
    const p1 = card1.payload as Record<string, unknown>;
    assert.equal(p1.newValue, val1);
    assert.equal(p1.revision, 1);
    assert.equal(p1.newValueHash, createHash("sha256").update(val1).digest("hex"));

    // Second outside_menu change makes card1 stale
    await host.harness.setSettings({ [setting]: val2 });
    await flushAsync();
    assert.equal(rev(), 2);
    const card2 = host.harness.pendingInteractions.find(
      (c) => c.id !== card1.id && (c.payload as Record<string, unknown>).setting === setting,
    );
    assert.ok(card2, `card2 created for ${setting}`);
    assert.equal((card2.payload as Record<string, unknown>).revision, 2);

    // Submitting stale card1 is rejected and leaves accepted copy untouched
    const staleDesc = await card1.describeSubmission?.({ action: "keep" });
    assert.match(String(staleDesc?.title ?? ""), /устарела|stale/i);
    host.harness.submitInteraction(card1.id, { action: "keep" });
    await flushAsync();
    assert.equal(accepted(), expectedInit, "stale keep must not update accepted copy");
    const staleCount = host.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'setting.card_stale'")
      .get() as { n: number };
    assert.equal(staleCount.n, 1);

    // Submitting revert on card2 restores oldValue (val1) with source=menu without changing accepted copy
    host.harness.submitInteraction(card2.id, { action: "revert" });
    await flushAsync();
    const afterRevertVal = String(((await host.getSettings()) as Record<string, unknown>)[setting] ?? "");
    assert.equal(afterRevertVal, val1);
    assert.equal(accepted(), expectedInit, "revert must not change accepted copy");

    // RPC z.enum accepts workerPool and allowRemoteWorkers for setSettingIntent and revertCriticalSetting
    const intentRes = (await host.harness.callRpc("setSettingIntent", { setting })) as { ok: true };
    assert.equal(intentRes.ok, true);
    await host.harness.setSettings({ [setting]: val2 });
    await flushAsync();
    assert.equal(accepted(), val2, "menu intent updates accepted copy");

    const revRpcRes = (await host.harness.callRpc("revertCriticalSetting", {
      setting,
      oldValue: val1,
    })) as { ok: true };
    assert.equal(revRpcRes.ok, true);
    assert.equal(accepted(), val2, "revertCriticalSetting preserves accepted copy");

    // Fresh outside_menu change + Keep updates accepted copy
    const val3 =
      setting === "workerPool"
        ? JSON.stringify({ enabled: false, nodes: [] })
        : JSON.stringify({ proj_a: false });
    await host.harness.setSettings({ [setting]: val3 });
    await flushAsync();
    const card3 = host.harness.pendingInteractions.find(
      (c) =>
        c.id !== card1.id &&
        c.id !== card2.id &&
        (c.payload as Record<string, unknown>).setting === setting,
    );
    assert.ok(card3, `card3 created for ${setting}`);
    host.harness.submitInteraction(card3.id, { action: "keep" });
    await flushAsync();
    assert.equal(accepted(), val3, "fresh keep updates accepted copy");
  }
});

test("PLUG-485 (host-entry): package.json bb.host, experimental_retainWorker lifecycle, dataDir cacheRoot, orphan worktree cleanup, backing disk and 2MiB UTF-8 cap", async () => {
  // package.json declares bb.host -> ./src/host.ts
  const pkgPath = new URL("../package.json", import.meta.url).pathname;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    bb?: { host?: string };
    engines?: { bbPluginSdk?: string };
  };
  assert.equal(pkg.bb?.host, "./src/host.ts");
  assert.equal(pkg.engines?.bbPluginSdk, ">=0.6.132");

  // Host entry exposes experimental_apiVersion=1 and contract with no retryable methods
  assert.equal(hostEntry.experimental_apiVersion, 1);
  for (const [method, def] of Object.entries(workerPoolHostContract)) {
    assert.notEqual(
      def.experimental_retryable,
      true,
      `${method} must not enable experimental_retryable`,
    );
  }

  // Worker retention + dataDir cacheRoot + orphan worktree cleanup on activation
  const root = makeTempDir("orch-host-rt-");
  const dataDir = join(root, "data");
  const tempDir = join(root, "temp");
  const orphanDir = join(tempDir, "worktrees", "orphan-lease");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, "leftover.txt"), "stale\n");

  let retainCalls = 0;
  let leaseDisposed = 0;
  const lifecycle = new AbortController();
  const fakeContext = {
    signal: new AbortController().signal,
    lifecycle: { signal: lifecycle.signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => {
      retainCalls += 1;
      return {
        dispose: async () => {
          leaseDisposed += 1;
        },
      };
    },
  };

  assert.equal(resolveDefaultCacheRoot(dataDir), join(dataDir, "worker-pool"));
  assert.equal(
    resolveEphemeralWorktreeDir(tempDir, "lease-1"),
    join(tempDir, "worktrees", "lease-1"),
  );

  const backingPath = join(root, "host-disk.json");
  const nowMs = Date.now();
  writeFileSync(
    backingPath,
    JSON.stringify({ freeMb: 15_000, updatedAtMs: nowMs - 1_000 }),
  );

  const runtime = createWorkerHostRuntime({
    wallNowMs: () => nowMs,
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 50_000,
    kernelBootId: "kern-boot-1",
    daemonInstanceId: "inst-uuid-1",
  });

  const pingRes = await runtime.handlers["worker-pool.ping"](
    { hostBackingDiskStatusPath: backingPath },
    fakeContext as never,
  );
  assert.equal(pingRes.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);
  assert.equal(pingRes.sandbox_boot_id, "kern-boot-1:inst-uuid-1");
  assert.equal(pingRes.runtimeAlive, true);
  assert.equal(pingRes.bwrapAvailable, true);
  assert.equal(pingRes.guestFreeDiskMb, 50_000);
  assert.equal(pingRes.hostBackingFreeDiskMb, 15_000);
  assert.equal(pingRes.effectiveFreeDiskMb, 15_000);
  assert.equal(retainCalls, 1, "experimental_retainWorker called once on activation");
  assert.equal(runtime.isRetained(), true);
  assert.equal(existsSync(orphanDir), false, "orphan worktree cleaned on activation");
  assert.equal(existsSync(join(dataDir, "worker-pool")), true, "default cacheRoot created under dataDir");

  // Second ping does not re-acquire retention lease
  await runtime.handlers["worker-pool.ping"]({}, fakeContext as never);
  assert.equal(retainCalls, 1);

  // dispose() releases the worker retention lease
  await runtime.dispose();
  assert.equal(leaseDisposed, 1);
  assert.equal(runtime.isRetained(), false);

  // Backing disk fail-closed edge cases: missing, unreadable JSON, stale (> 120s), plain integer
  const missing = await readBackingDiskStatus(join(root, "nope.json"), 50_000, nowMs);
  assert.equal(missing.effectiveFreeDiskMb, 0);
  assert.equal(missing.error, "host-backing-disk-unreadable");

  const stalePath = join(root, "stale-disk.json");
  writeFileSync(stalePath, JSON.stringify({ freeMb: 40_000, updatedAtMs: nowMs - 120_001 }));
  const stale = await readBackingDiskStatus(stalePath, 50_000, nowMs);
  assert.equal(stale.effectiveFreeDiskMb, 0);
  assert.equal(stale.error, "host-backing-disk-stale");

  const intPath = join(root, "int-disk.txt");
  writeFileSync(intPath, "12345\n");
  utimesSync(intPath, nowMs / 1000, (nowMs - 5_000) / 1000);
  const intRead = await readBackingDiskStatus(intPath, 50_000, nowMs);
  assert.equal(intRead.hostBackingFreeDiskMb, 12345);
  assert.equal(intRead.effectiveFreeDiskMb, 12345);
  assert.equal(intRead.error, null);

  // 2 MiB UTF-8 stream cap preserves valid UTF-8 boundary (multi-byte Cyrillic/emoji)
  const multiByte = "Ж".repeat(REMOTE_CHECK_STREAM_CAP_BYTES); // 2 bytes each -> 4 MiB
  const truncated = truncateUtf8Tail(multiByte, REMOTE_CHECK_STREAM_CAP_BYTES);
  const truncBytes = Buffer.byteLength(truncated, "utf8");
  assert.ok(truncBytes <= REMOTE_CHECK_STREAM_CAP_BYTES);
  assert.ok(truncBytes >= REMOTE_CHECK_STREAM_CAP_BYTES - 4);
  assert.ok(!truncated.includes("\uFFFD"), "no broken UTF-8 replacement chars");
});

function healthyHeartbeat(
  overrides: Partial<WorkerHeartbeatResponse> = {},
): WorkerHeartbeatResponse {
  return {
    protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
    sandbox_boot_id: "boot-kern-1:inst-1",
    runtimeAlive: true,
    bwrapAvailable: true,
    freeRamMb: 8192,
    guestFreeDiskMb: 50_000,
    hostBackingFreeDiskMb: 40_000,
    effectiveFreeDiskMb: 40_000,
    hostBackingDiskError: null,
    nodeVersion: process.version,
    arch: process.arch,
    activeCheckLeases: 0,
    ...overrides,
  };
}

test("PLUG-485 (P2) bb.host transport validates protocolVersion and SDK compatibility without ssh driver", async () => {
  // (a) package.json declares bb.host -> ./src/host.ts and host entry uses experimental_defineHostEntry
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url).pathname, "utf8"),
  ) as { bb?: { host?: string } };
  assert.equal(pkg.bb?.host, "./src/host.ts");
  assert.equal(hostEntry.experimental_apiVersion, 1);

  // (b) Missing bb.hosts.experimental_client degrades fail-closed without breaking local orchestrator
  const rawFakeHost = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-wp-notransport-"),
    settings: {
      workGraph: "off",
      approvalMode: "",
      language: "en",
      workerPool: JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2 }],
      }),
    },
    sdk: {
      threads: {
        get: async (args: { threadId: string }) => ({
          id: args.threadId,
          archivedAt: null,
          deletedAt: null,
        }),
      },
    } as never,
  });
  activeHosts.push(rawFakeHost);
  const bbWithoutHosts = { ...rawFakeHost.bb, hosts: undefined } as unknown as typeof rawFakeHost.bb;
  await createPlugin(bbWithoutHosts, { bbCli: fakeCli(), cmd: fakeCmd() });
  const cliStatusNoTransport = await rawFakeHost.harness.runCli([
    "pool",
    "status",
    "--json",
  ]);
  assert.equal(cliStatusNoTransport.exitCode, 0);
  const statusNoTransport = JSON.parse(cliStatusNoTransport.stdout) as {
    sdkTransportAvailable: boolean;
    errors: string[];
    nodes: Array<{ id: string; state: string }>;
  };
  assert.equal(statusNoTransport.sdkTransportAvailable, false);
  assert.ok(statusNoTransport.errors.some((e) => e.includes("experimental_client")));
  assert.equal(statusNoTransport.nodes[0]?.state, "cooldown");

  // And when bb.hosts.experimental_client IS present on host, server creates typed client
  const hostWithTransport = await createOrchestratorHost({
    workerPool: JSON.stringify({
      enabled: true,
      nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2 }],
    }),
  });
  const cliStatusWithTransport = await hostWithTransport.harness.runCli([
    "pool",
    "status",
    "--json",
  ]);
  assert.equal(cliStatusWithTransport.exitCode, 0);
  assert.equal(
    (JSON.parse(cliStatusWithTransport.stdout) as { sdkTransportAvailable: boolean }).sdkTransportAvailable,
    true,
  );

  // (b2) Incompatible protocolVersion fails closed and puts node into cooldown
  const capturedCalls: Array<{ method: string; options: { hostId: string; timeoutMs?: number } }> = [];
  const badProtoClient: WorkerPoolHostClient = {
    call: async (method, _input, options) => {
      capturedCalls.push({ method, options });
      return healthyHeartbeat({ protocolVersion: WORKER_POOL_PROTOCOL_VERSION + 99 }) as never;
    },
  };
  const pool = new WorkerPoolHealth({
    hostClient: badProtoClient,
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2 }],
        thresholds: { pingTimeoutMs: 2100 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  const pingRes = await pool.pingNode("worker-a");
  assert.equal(pingRes.ok, false);
  assert.equal(pingRes.state, "cooldown");
  assert.match(pingRes.error ?? "", /protocol-version-mismatch/);
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0]?.options.timeoutMs, 2100);
  assert.equal(pool.tryAcquireCheckSlot(), null);

  // (c) No ssh/scp/rsync driver in worker pool modules and no /api/v1/ calls in src/host.ts
  for (const rel of [
    "../src/worker-pool-contract.ts",
    "../src/worker-pool.ts",
    "../src/host.ts",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url).pathname, "utf8");
    assert.ok(
      !/spawn\s*\(\s*["'](?:ssh|scp|rsync)["']|execFile(?:Sync)?\s*\(\s*["'](?:ssh|scp|rsync)["']/.test(src),
      `${rel} must not invoke ssh/scp/rsync`,
    );
  }
  const hostSrc = readFileSync(new URL("../src/host.ts", import.meta.url).pathname, "utf8");
  assert.ok(!hostSrc.includes("/api/v1/"), "src/host.ts must not call server /api/v1/*");
});

test("PLUG-485 (P3) WorkerPoolHealth enforces 5 states, separate check/delegate slots, and canonical RAM/disk/RTT/freshness thresholds", async () => {
  let monoMs = 100_000;
  let pingLatencyMs = 50;
  let nextResp: WorkerHeartbeatResponse = healthyHeartbeat();

  const client: WorkerPoolHostClient = {
    call: async () => {
      monoMs += pingLatencyMs;
      return nextResp as never;
    },
  };

  const poolRaw = JSON.stringify({
    enabled: true,
    nodes: [
      { id: "worker-a", hostId: "worker-a", enabled: true, draining: false, maxCheckSlots: 1, maxDelegateSlots: 2 },
      { id: "worker-b", hostId: "worker-b", enabled: true, draining: true, maxCheckSlots: 2, maxDelegateSlots: 1 },
      { id: "worker-c", hostId: "worker-c", enabled: false, draining: false, maxCheckSlots: 2, maxDelegateSlots: 1 },
    ],
  });

  const pool = new WorkerPoolHealth({
    hostClient: client,
    readAcceptedPoolRaw: () => poolRaw,
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => monoMs,
  });

  // Initial ping makes worker-a healthy, worker-b draining, worker-c disabled
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-b");
  const snap1 = pool.getStatusSnapshot();
  assert.equal(snap1.nodes.find((n) => n.id === "worker-a")?.state, "healthy");
  assert.equal(snap1.nodes.find((n) => n.id === "worker-b")?.state, "draining");
  assert.equal(snap1.nodes.find((n) => n.id === "worker-c")?.state, "disabled");

  // Independent checkSlots and delegateSlots: exhausting all delegateSlots does NOT block checkSlots
  const d1 = pool.tryAcquireDelegateSlot("worker-a");
  const d2 = pool.tryAcquireDelegateSlot("worker-a");
  const d3 = pool.tryAcquireDelegateSlot("worker-a");
  assert.ok(d1 && d2);
  assert.equal(d3, null, "maxDelegateSlots=2 exhausted");
  assert.equal(pool.getStatusSnapshot().nodes.find((n) => n.id === "worker-a")?.state, "healthy");

  const c1 = pool.tryAcquireCheckSlot();
  assert.ok(c1, "checkSlot still available when delegateSlots are full");
  assert.equal(c1.node.id, "worker-a");
  assert.equal(pool.getStatusSnapshot().nodes.find((n) => n.id === "worker-a")?.state, "busy");
  assert.equal(pool.tryAcquireCheckSlot(), null, "maxCheckSlots=1 exhausted");

  // Releasing checkSlot returns to healthy while delegateSlots remain occupied
  c1.release();
  assert.equal(pool.getStatusSnapshot().nodes.find((n) => n.id === "worker-a")?.state, "healthy");
  d1();
  d2();

  // RTT threshold: 2499ms passes, 2500ms fails -> cooldown
  pingLatencyMs = 2499;
  assert.equal((await pool.pingNode("worker-a")).ok, true);
  assert.equal(pool.getStatusSnapshot().nodes.find((n) => n.id === "worker-a")?.state, "healthy");

  pingLatencyMs = 2500;
  const rttFail = await pool.pingNode("worker-a");
  assert.equal(rttFail.ok, false);
  assert.equal(rttFail.state, "cooldown");
  assert.match(rttFail.error ?? "", /ping-rtt-exceeded/);

  // Freshness threshold: 29_999ms fresh, 30_000ms stale -> cooldown
  const freshPool = new WorkerPoolHealth({
    hostClient: {
      call: async () => nextResp as never,
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => "{}",
    monotonicNowMs: () => monoMs,
  });
  pingLatencyMs = 10;
  nextResp = healthyHeartbeat({ freeRamMb: 4096, guestFreeDiskMb: 50_000, hostBackingFreeDiskMb: 10_240, effectiveFreeDiskMb: 10_240 });
  assert.equal((await freshPool.pingNode("worker-a")).ok, true);
  monoMs += 29_999;
  assert.equal(freshPool.getStatusSnapshot().nodes[0]?.state, "healthy");
  monoMs += 1; // total 30_000ms
  assert.equal(freshPool.getStatusSnapshot().nodes[0]?.state, "cooldown");
  assert.equal(freshPool.getStatusSnapshot().nodes[0]?.lastError, "heartbeat-stale");

  // RAM threshold: 4096 passes, 4095 fails; Disk: min(50000, 10239) = 10239 fails
  const threshPool = new WorkerPoolHealth({
    hostClient: { call: async () => nextResp as never },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => "{}",
    monotonicNowMs: () => monoMs,
  });
  nextResp = healthyHeartbeat({ freeRamMb: 4095 });
  const ramFail = await threshPool.pingNode("worker-a");
  assert.equal(ramFail.ok, false);
  assert.equal(ramFail.state, "cooldown");
  assert.match(ramFail.error ?? "", /low-ram/);

  const diskPool = new WorkerPoolHealth({
    hostClient: { call: async () => nextResp as never },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => "{}",
    monotonicNowMs: () => monoMs,
  });
  nextResp = healthyHeartbeat({
    guestFreeDiskMb: 50_000,
    hostBackingFreeDiskMb: 10_239,
    effectiveFreeDiskMb: 50_000, // even if worker misreported effective, server recomputes min()
  });
  const diskFail = await diskPool.pingNode("worker-a");
  assert.equal(diskFail.ok, false);
  assert.equal(diskFail.state, "cooldown");
  assert.equal(diskFail.effectiveFreeDiskMb, 10_239);
  assert.match(diskFail.error ?? "", /low-disk/);

  // Backing disk stale/unreadable fails closed to cooldown
  const staleBackingPool = new WorkerPoolHealth({
    hostClient: { call: async () => nextResp as never },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => "{}",
    monotonicNowMs: () => monoMs,
  });
  nextResp = healthyHeartbeat({
    hostBackingFreeDiskMb: 0,
    effectiveFreeDiskMb: 0,
    hostBackingDiskError: "host-backing-disk-stale",
  });
  const staleRes = await staleBackingPool.pingNode("worker-a");
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error, "host-backing-disk-stale");
  assert.equal(staleRes.state, "cooldown");

  // (d) parseWorkerPoolConfig heartbeatFreshMs (10000..30000), pollIntervalMs (3000..14999) + clamp rule
  const clamped = parseWorkerPoolConfig(
    JSON.stringify({
      enabled: true,
      nodes: [],
      thresholds: { heartbeatFreshMs: 12_000, pollIntervalMs: 8_000 },
    }),
  );
  assert.equal(clamped.config.thresholds.heartbeatFreshMs, 12_000);
  assert.equal(clamped.config.thresholds.pollIntervalMs, 5_999);
  assert.ok(clamped.errors.some((e) => e.includes("clamped to 5999")));

  const outOfRange = parseWorkerPoolConfig(
    JSON.stringify({
      enabled: true,
      nodes: [],
      thresholds: { heartbeatFreshMs: 5_000, pollIntervalMs: 20_000 },
    }),
  );
  assert.equal(outOfRange.config.thresholds.heartbeatFreshMs, 30_000);
  assert.equal(outOfRange.config.thresholds.pollIntervalMs, 10_000);
  assert.ok(outOfRange.errors.length >= 2);
});

test("PLUG-485 (P4) anti-flap exponential cooldown, 3-ping recovery with stable sandbox_boot_id, zombie-tunnel rejection and pool CLI", async () => {
  let monoMs = 10_000;
  let resp: WorkerHeartbeatResponse = healthyHeartbeat({ sandbox_boot_id: "boot-1:a" });
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const bootNotifications: Array<string | null> = [];

  const client: WorkerPoolHostClient = {
    call: async () => resp as never,
  };

  const poolCfg = JSON.stringify({
    enabled: true,
    nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2, maxDelegateSlots: 1 }],
  });

  const pool = new WorkerPoolHealth({
    hostClient: client,
    readAcceptedPoolRaw: () => poolCfg,
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    recordEvent: (kind, payload) => events.push({ kind, payload }),
    monotonicNowMs: () => monoMs,
  });
  pool.onNodeBootChanged("worker-a", (b) => bootNotifications.push(b));

  // Initial healthy ping
  assert.equal((await pool.pingNode("worker-a")).state, "healthy");

  // (a) Zombie tunnel: runtimeAlive=false, bwrapAvailable=false, empty sandbox_boot_id -> cooldown
  resp = healthyHeartbeat({ runtimeAlive: false });
  let r = await pool.pingNode("worker-a");
  assert.equal(r.ok, false);
  assert.equal(r.state, "cooldown");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownStep, 0);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownRemainingMs, 30_000);

  // (b) Exponential cooldown steps: 30s -> 2m (120s) -> 10m (600s, cap)
  monoMs += 30_000;
  // Probe 1 ok (boot-1:a), Probe 2 fails (bwrapAvailable=false) -> step 1 (120s)
  resp = healthyHeartbeat({ sandbox_boot_id: "boot-1:a" });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.state, "cooldown");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 1);

  resp = healthyHeartbeat({ bwrapAvailable: false });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownStep, 1);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownRemainingMs, 120_000);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 0);

  // Advance 120s: Probe 1 ok (boot-1:a), Probe 2 returns DIFFERENT sandbox_boot_id -> step 2 (600s)
  monoMs += 120_000;
  resp = healthyHeartbeat({ sandbox_boot_id: "boot-1:a" });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 1);

  resp = healthyHeartbeat({ sandbox_boot_id: "boot-2:b" });
  const bootChangeRecovery = await pool.pingNode("worker-a");
  assert.equal(bootChangeRecovery.ok, false);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownStep, 2);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownRemainingMs, 600_000);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 0);

  // Another failure stays capped at 10m (600s) with empty sandbox_boot_id
  monoMs += 600_000;
  resp = healthyHeartbeat({ sandbox_boot_id: "" });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownStep, 2);
  assert.equal(pool.getStatusSnapshot().nodes[0]?.cooldownRemainingMs, 600_000);

  // (c) Recovery requires strictly 3 consecutive healthy pings with unchanged sandbox_boot_id after window expires
  monoMs += 599_999; // still inside cooldown window
  resp = healthyHeartbeat({ sandbox_boot_id: "boot-3:c" });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 0);

  monoMs += 1; // window expired
  await pool.pingNode("worker-a"); // ping 1
  assert.equal(pool.getStatusSnapshot().nodes[0]?.state, "cooldown");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 1);

  monoMs += 1_000;
  await pool.pingNode("worker-a"); // ping 2
  assert.equal(pool.getStatusSnapshot().nodes[0]?.state, "cooldown");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.consecutiveHealthyPings, 2);

  monoMs += 1_000;
  const recovered = await pool.pingNode("worker-a"); // ping 3 -> healthy!
  assert.equal(recovered.state, "healthy");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.sandboxBootId, "boot-3:c");

  // (d) Sudden sandbox_boot_id change on healthy/busy node invalidates active leases, records event, enters cooldown
  const slot = pool.tryAcquireCheckSlot();
  assert.ok(slot);
  resp = healthyHeartbeat({ sandbox_boot_id: "boot-4:d" });
  const bootChanged = await pool.pingNode("worker-a");
  assert.equal(bootChanged.ok, false);
  assert.equal(bootChanged.state, "cooldown");
  assert.equal(bootChanged.error, "sandbox-boot-id-changed");
  assert.deepEqual(bootNotifications, ["boot-4:d"]);
  assert.ok(events.some((e) => e.kind === "worker-pool.boot-changed"));
  slot.release();

  // (e) CLI `pool status [--json]` and `pool ping [--node <id>] [--json]`
  let cliPingResp: WorkerHeartbeatResponse = healthyHeartbeat({ sandbox_boot_id: "boot-cli:1" });
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-wp-cli-"),
    settings: {
      workGraph: "off",
      approvalMode: "",
      language: "en",
      workerPool: JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2, maxDelegateSlots: 1 }],
      }),
      allowRemoteWorkers: JSON.stringify({ proj_a: true }),
    },
    sdk: {
      threads: {
        get: async (args: { threadId: string }) => ({
          id: args.threadId,
          archivedAt: null,
          deletedAt: null,
        }),
      },
    } as never,
  });
  activeHosts.push(host);
  await createPlugin(host.bb, {
    bbCli: fakeCli(),
    cmd: fakeCmd(),
    workerPoolHostClient: {
      call: async () => cliPingResp as never,
    },
    workerPoolMonotonicNowMs: () => monoMs,
  });

  // Ping success -> exitCode 0
  const pingOk = await host.harness.runCli(["pool", "ping", "--node", "worker-a", "--json"]);
  assert.equal(pingOk.exitCode, 0);
  const pingOkJson = JSON.parse(pingOk.stdout) as { ok: boolean; results: Array<{ id: string; state: string }> };
  assert.equal(pingOkJson.ok, true);
  assert.equal(pingOkJson.results[0]?.id, "worker-a");
  assert.equal(pingOkJson.results[0]?.state, "healthy");

  // Status JSON reports all fields
  const statusRes = await host.harness.runCli(["pool", "status", "--json"]);
  assert.equal(statusRes.exitCode, 0);
  const statusJson = JSON.parse(statusRes.stdout) as {
    enabled: boolean;
    sdkTransportAvailable: boolean;
    protocolVersion: number;
    allowedProjects: string[];
    queueDepth: number;
    nodes: Array<{ id: string; state: string; sandboxBootId: string; checkSlots: { active: number; max: number } }>;
  };
  assert.equal(statusJson.enabled, true);
  assert.equal(statusJson.sdkTransportAvailable, true);
  assert.equal(statusJson.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);
  assert.deepEqual(statusJson.allowedProjects, ["proj_a"]);
  assert.equal(statusJson.queueDepth, 0);
  assert.equal(statusJson.nodes[0]?.state, "healthy");
  assert.equal(statusJson.nodes[0]?.sandboxBootId, "boot-cli:1");
  assert.deepEqual(statusJson.nodes[0]?.checkSlots, { active: 0, max: 2 });

  // Ping failure -> exitCode 1
  cliPingResp = healthyHeartbeat({ runtimeAlive: false });
  const pingFail = await host.harness.runCli(["pool", "ping", "--json"]);
  assert.equal(pingFail.exitCode, 1);

  // Unknown --node -> worker-node-not-found
  const notFound = await host.harness.runCli(["pool", "ping", "--node", "worker-unknown", "--json"]);
  assert.equal(notFound.exitCode, 1);
  const notFoundJson = JSON.parse(notFound.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(notFoundJson.ok, false);
  assert.equal(notFoundJson.error.code, "worker-node-not-found");
});

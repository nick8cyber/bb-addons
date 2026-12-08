/**
 * Acceptance tests for PLUG-485 Phase 1 (v2):
 * CRITICAL_SETTINGS (`workerPool`, `allowRemoteWorkers`), bb.host transport,
 * WorkerPoolHealth, anti-flap & pool CLI, streaming git bundle & quarantine ref.
 */
import assert from "node:assert/strict";
import test, { after, afterEach, beforeEach } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import hostEntry, {
  createWorkerHostRuntime,
  isSafeBranchName,
  readBackingDiskStatus,
  resolveDefaultCacheRoot,
  resolveEphemeralWorktreeDir,
} from "../src/host.js";
import { createT } from "../src/i18n/index.js";
import {
  ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON,
  BUNDLE_CHUNK_BYTES,
  FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  REMOTE_CHECK_STREAM_CAP_BYTES,
  SHA40_RE,
  WORKER_POOL_DEFAULT_ACCEPTED_JSON,
  WORKER_POOL_PROTOCOL_VERSION,
  formatQuarantineRef,
  isProjectAllowedRemoteWorkers,
  isSafeIdentifier,
  isWorkerPoolSettingPendingApproval,
  parseAllowRemoteWorkers,
  parseQuarantineRef,
  parseWorkerPoolConfig,
  sha256Hex,
  truncateUtf8Tail,
  workerPoolHostContract,
  type WorkerHeartbeatResponse,
} from "../src/worker-pool-contract.js";
import {
  WorkerPoolHealth,
  streamGitBundle,
  type WorkerPoolHostClient,
} from "../src/worker-pool.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { formatCheckFailure } from "../src/release.js";
import { runReleaseChecksWithPool } from "../src/release-checks.js";
import Database from "better-sqlite3";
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

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  if (await predicate()) return;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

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
    await waitUntil(
      () =>
        rev() === 1 &&
        host.harness.pendingInteractions.some(
          (c) => (c.payload as Record<string, unknown>).setting === setting,
        ),
      `${setting} outside_menu rev 1 + card1`,
    );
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
    await waitUntil(
      () =>
        rev() === 2 &&
        host.harness.pendingInteractions.some(
          (c) => c.id !== card1.id && (c.payload as Record<string, unknown>).setting === setting,
        ),
      `${setting} outside_menu rev 2 + card2`,
    );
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
    await waitUntil(
      () =>
        (
          host.db
            .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'setting.card_stale'")
            .get() as { n: number }
        ).n === 1,
      `${setting} setting.card_stale event`,
    );
    assert.equal(accepted(), expectedInit, "stale keep must not update accepted copy");
    const staleCount = host.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'setting.card_stale'")
      .get() as { n: number };
    assert.equal(staleCount.n, 1);

    // Submitting revert on card2 restores oldValue (val1) with source=menu without changing accepted copy
    host.harness.submitInteraction(card2.id, { action: "revert" });
    await waitUntil(
      async () =>
        String(((await host.getSettings()) as Record<string, unknown>)[setting] ?? "") === val1,
      `${setting} revert restores val1`,
    );
    const afterRevertVal = String(((await host.getSettings()) as Record<string, unknown>)[setting] ?? "");
    assert.equal(afterRevertVal, val1);
    assert.equal(accepted(), expectedInit, "revert must not change accepted copy");

    // RPC z.enum accepts workerPool and allowRemoteWorkers for setSettingIntent and revertCriticalSetting
    const intentRes = (await host.harness.callRpc("setSettingIntent", { setting })) as { ok: true };
    assert.equal(intentRes.ok, true);
    await host.harness.setSettings({ [setting]: val2 });
    await waitUntil(() => accepted() === val2, `${setting} menu intent updates accepted to val2`);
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
    await waitUntil(
      () =>
        host.harness.pendingInteractions.some(
          (c) =>
            c.id !== card1.id &&
            c.id !== card2.id &&
            (c.payload as Record<string, unknown>).setting === setting,
        ),
      `${setting} outside_menu card3`,
    );
    const card3 = host.harness.pendingInteractions.find(
      (c) =>
        c.id !== card1.id &&
        c.id !== card2.id &&
        (c.payload as Record<string, unknown>).setting === setting,
    );
    assert.ok(card3, `card3 created for ${setting}`);
    host.harness.submitInteraction(card3.id, { action: "keep" });
    await waitUntil(() => accepted() === val3, `${setting} fresh keep updates accepted to val3`);
    assert.equal(accepted(), val3, "fresh keep updates accepted copy");
  }

  // (c) When allowRemoteWorkers[projectId] !== true, runReleaseChecksWithPool runs strictly locally with 0 worker RPCs
  const gateDb = new Database(":memory:");
  for (const m of MIGRATIONS) gateDb.exec(m);
  const gateStore = new DelegationStore(gateDb);
  let remoteRpcCalls = 0;
  const gatePool = new WorkerPoolHealth({
    hostClient: {
      call: async () => {
        remoteRpcCalls += 1;
        return healthyHeartbeat() as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 2 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: false, proj_b: "true" }),
  });
  let localCalls = 0;
  for (const pid of ["proj_a", "proj_b", "proj_c", "", null]) {
    const out = await runReleaseChecksWithPool({
      pool: gatePool,
      store: gateStore,
      repo: makeTempDir("orch-p1-gate-"),
      settingsProjectId: pid,
      checks: ["echo ok"],
      checksMinutes: 10,
      releaseId: 1,
      taskKey: "TASK-1",
      candidateSha: "a".repeat(40),
      runLocalChecks: async () => {
        localCalls += 1;
      },
      formatCheckFailure,
    });
    assert.equal(out.executed, "local");
  }
  assert.equal(localCalls, 5);
  assert.equal(remoteRpcCalls, 0, "0 remote RPCs when allowRemoteWorkers is false/missing/non-boolean");
  gateDb.close();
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
    "../src/release-checks.ts",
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

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

test("PLUG-485 (P5) streaming 256KB git bundle from named refs with finally cleanup, cache-hit via merge-base, prerequisite fallback, fsckObjects and quarantine ref", async () => {
  const root = makeTempDir("orch-wp-bundle-");
  const srcRepo = join(root, "src-repo");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  mkdirSync(srcRepo, { recursive: true });
  gitSync(srcRepo, ["init", "-q", "-b", "main"]);
  gitSync(srcRepo, ["config", "user.email", "agent@bb.local"]);
  gitSync(srcRepo, ["config", "user.name", "BB Agent"]);

  // Commit 1 (base) with > 300 KiB incompressible-ish payload to force multiple 256 KiB chunks
  const blob1 = Buffer.alloc(320_000);
  for (let i = 0; i < blob1.length; i++) blob1[i] = (i * 31 + 17) & 0xff;
  writeFileSync(join(srcRepo, "data1.bin"), blob1);
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "base commit"]);
  const baseSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  // Commit 2 (candidate)
  writeFileSync(join(srcRepo, "app.txt"), "candidate v2\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "candidate commit"]);
  const candidateSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  // Commit 3 on top so candidateSha !== HEAD (forces temporary refs/bb-bundle/<transferId>)
  writeFileSync(join(srcRepo, "extra.txt"), "extra commit on top\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "extra tip"]);

  const repoKey = sha256Hex("repo:synthetic-worker-pool-test");
  const runtime = createWorkerHostRuntime({
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    kernelBootId: "boot-b",
    daemonInstanceId: "inst-b",
  });
  const hostCtx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let maxChunkBytes = 0;
  const observedTimeouts: Array<{ method: string; eof?: boolean; timeoutMs?: number }> = [];
  let staleAdvertisedTipOnce: string | null = null;
  const realBundleChunkErrors: string[] = [];

  const client: WorkerPoolHostClient = {
    call: async (method, input, options) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (method === "worker-pool.cacheTips" && staleAdvertisedTipOnce) {
          const staleTip = staleAdvertisedTipOnce;
          staleAdvertisedTipOnce = null;
          observedTimeouts.push({ method, timeoutMs: options.timeoutMs });
          // Advertise a real ancestor commit that is NOT present in the target bare cache yet,
          // so the server generates a real incremental bundle and the worker hits real
          // `git fetch` -> `Repository lacks these prerequisite commits` -> `bundle-missing-prerequisites`.
          await runtime.handlers[method](input as never, hostCtx as never);
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            tips: [staleTip],
          } as never;
        }
        if (method === "worker-pool.bundleChunk") {
          const bInput = input as { dataBase64: string; eof: boolean };
          const len = Buffer.from(bInput.dataBase64, "base64").length;
          maxChunkBytes = Math.max(maxChunkBytes, len);
          observedTimeouts.push({ method, eof: bInput.eof, timeoutMs: options.timeoutMs });
          const res = (await runtime.handlers[method](input as never, hostCtx as never)) as {
            ok: boolean;
            errorCode?: string;
          };
          if (!res.ok && res.errorCode) {
            realBundleChunkErrors.push(res.errorCode);
          }
          return res as never;
        }
        observedTimeouts.push({ method, timeoutMs: options.timeoutMs });
        return (await runtime.handlers[method](input as never, hostCtx as never)) as never;
      } finally {
        inFlight -= 1;
      }
    },
  };

  // (a) & (c): Cold full transfer for candidateSha (!= HEAD) + baseSha using named refs + 256KiB cap + backpressure
  const capturedBundleArgvs: Array<readonly string[]> = [];
  const firstRes = await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    baseSha,
    bundleMaxBytes: 10 * 1024 * 1024,
    onGitBundleArgs: (a) => capturedBundleArgvs.push(a),
  });
  assert.equal(firstRes.cacheHit, false);
  assert.equal(firstRes.mode, "full");
  assert.equal(firstRes.retriedFull, false);
  assert.ok(firstRes.totalBytes > 0);
  assert.equal(maxInFlight, 1, "strict inFlight=1 backpressure");
  assert.ok(maxChunkBytes <= BUNDLE_CHUNK_BYTES, `chunk ${maxChunkBytes} <= 256KiB`);
  assert.equal(capturedBundleArgvs.length, 1);
  // Strictly named refs (never bare 40-hex SHA)
  const refArgs = capturedBundleArgvs[0]!.slice(3);
  assert.ok(refArgs.length >= 2);
  for (const r of refArgs) {
    assert.ok(!SHA40_RE.test(r), `bundle ref must not be bare SHA: ${r}`);
    assert.ok(r === "HEAD" || r.startsWith("refs/bb-bundle/"), `expected named ref, got ${r}`);
  }
  // Temporary refs/bb-bundle/* cleaned up in finally
  const leftoverRefs = gitSync(srcRepo, ["for-each-ref", "refs/bb-bundle/"]);
  assert.equal(leftoverRefs, "", "temp refs/bb-bundle/* must be deleted in finally");

  // Bare cache configured with gc.auto=0 and transfer.fsckObjects=true
  const bareRepo = join(dataDir, "worker-pool", "repos", `${repoKey}.git`);
  assert.equal(gitSync(bareRepo, ["config", "--get", "gc.auto"]), "0");
  assert.equal(gitSync(bareRepo, ["config", "--get", "transfer.fsckObjects"]), "true");

  // Explicit RPC timeouts verified
  assert.ok(observedTimeouts.some((o) => o.method === "worker-pool.cacheTips" && o.timeoutMs === 15_000));
  assert.ok(observedTimeouts.some((o) => o.method === "worker-pool.bundleChunk" && o.eof === false && o.timeoutMs === 30_000));
  assert.ok(observedTimeouts.some((o) => o.method === "worker-pool.bundleChunk" && o.eof === true && o.timeoutMs === FINAL_BUNDLE_CHUNK_TIMEOUT_MS));

  // (b) Cache hit via merge-base --is-ancestor skips git bundle create & chunk transfer
  capturedBundleArgvs.length = 0;
  const hitRes = await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    baseSha,
    bundleMaxBytes: 10 * 1024 * 1024,
    onGitBundleArgs: (a) => capturedBundleArgvs.push(a),
  });
  assert.equal(hitRes.cacheHit, true);
  assert.equal(hitRes.mode, "cache-hit");
  assert.equal(hitRes.chunksSent, 0);
  assert.equal(capturedBundleArgvs.length, 0, "git bundle create skipped on cache hit");

  // (d) REAL git fetch -> lacks prerequisite commits -> bundle-missing-prerequisites -> 1 automatic full retry
  writeFileSync(join(srcRepo, "app.txt"), "candidate v3\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "candidate v3"]);
  const v3Sha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  // Use a fresh bare repo key with empty object store while advertising `candidateSha` as tip once,
  // forcing a REAL incremental bundle whose prerequisite is missing in the worker's bare cache.
  const repoKeyPrereq = sha256Hex("repo:synthetic-prereq-fallback-test");
  capturedBundleArgvs.length = 0;
  realBundleChunkErrors.length = 0;
  staleAdvertisedTipOnce = candidateSha;
  const fallbackRes = await streamGitBundle({
    repoPath: srcRepo,
    repoKey: repoKeyPrereq,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: v3Sha,
    baseSha,
    bundleMaxBytes: 10 * 1024 * 1024,
    onGitBundleArgs: (a) => capturedBundleArgvs.push(a),
  });
  assert.equal(fallbackRes.cacheHit, false);
  assert.equal(fallbackRes.mode, "full-fallback");
  assert.equal(fallbackRes.retriedFull, true);
  assert.deepEqual(
    realBundleChunkErrors,
    ["bundle-missing-prerequisites"],
    "worker host must produce real bundle-missing-prerequisites from git fetch",
  );
  assert.equal(capturedBundleArgvs.length, 2);
  assert.ok(capturedBundleArgvs[0]!.includes("--not"), "first attempt incremental with --not");
  assert.ok(!capturedBundleArgvs[1]!.includes("--not"), "second attempt full without --not");
  assert.equal(gitSync(srcRepo, ["for-each-ref", "refs/bb-bundle/"]), "");
  const prereqBare = join(dataDir, "worker-pool", "repos", `${repoKeyPrereq}.git`);
  assert.equal(gitSync(prereqBare, ["rev-parse", "--verify", `${v3Sha}^{commit}`]), v3Sha);

  // Finally cleanup also runs when bundle exceeds bundleMaxBytes (error path)
  writeFileSync(join(srcRepo, "big.bin"), Buffer.alloc(64_000, 0x55));
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "v4"]);
  const v4Sha = gitSync(srcRepo, ["rev-parse", "HEAD"]);
  // Detach or commit another so v4Sha != HEAD -> creates temp ref
  writeFileSync(join(srcRepo, "v5.txt"), "v5\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "v5"]);
  await assert.rejects(
    () =>
      streamGitBundle({
        repoPath: srcRepo,
        repoKey,
        hostId: "worker-a",
        hostClient: client,
        candidateSha: v4Sha,
        bundleMaxBytes: 16, // tiny quota triggers abort mid-stream
      }),
    /bundle-too-large/,
  );
  assert.equal(gitSync(srcRepo, ["for-each-ref", "refs/bb-bundle/"]), "", "temp ref cleaned on error");

  await runtime.dispose();

  // (e) Quarantine ref validator `formatQuarantineRef` / `parseQuarantineRef` (§3.2)
  assert.equal(formatQuarantineRef("TASK-42", 1), "refs/bb-incoming/TASK-42/a1");
  assert.equal(formatQuarantineRef("PLUG-485", 12), "refs/bb-incoming/PLUG-485/a12");
  assert.deepEqual(parseQuarantineRef("refs/bb-incoming/TASK-42/a3"), { taskKey: "TASK-42", epoch: 3 });

  for (const badKey of ["../heads/main", "refs/heads/main", "bad key", "task-1", "A-1", ""]) {
    assert.throws(() => formatQuarantineRef(badKey, 1));
  }
  for (const badEpoch of [0, -1, 1.5, NaN]) {
    assert.throws(() => formatQuarantineRef("TASK-42", badEpoch));
  }
  for (const badRef of [
    "refs/heads/main",
    "refs/bb-incoming/../heads/main/a1",
    "refs/bb-incoming/TASK-42/a0",
    "refs/bb-incoming/TASK-42/b1",
    "refs/bb-incoming/TASK-42/a1/extra",
  ]) {
    assert.equal(parseQuarantineRef(badRef), null, `must reject ${badRef}`);
  }
});

test("PLUG-485 (T1) live startPolling immediate first ping and no cooldown escalation during active 30s window", async () => {
  let monoNow = 100_000;
  let pingCalls = 0;
  let pollTicks = 0;
  let pollTickWaiters: Array<() => void> = [];
  const waitForPollTicks = (targetTicks: number, timeoutMs = 5_000) =>
    pollTicks >= targetTicks
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          let settled = false;
          // Keep the event loop ref'd while waiting for the unref'd polling setInterval
          const guard = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${targetTicks} poll ticks (got ${pollTicks})`));
          }, timeoutMs);
          const check = () => {
            if (settled) return;
            if (pollTicks >= targetTicks) {
              settled = true;
              clearTimeout(guard);
              resolve();
            } else {
              pollTickWaiters.push(check);
            }
          };
          pollTickWaiters.push(check);
        });

  const pool = new WorkerPoolHealth({
    hostClient: {
      call: async () => {
        pingCalls += 1;
        throw new Error("worker unreachable");
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        thresholds: { pollIntervalMs: 3000, heartbeatFreshMs: 30_000 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => monoNow,
    pollIntervalOverrideMs: 25,
    onPollTick: () => {
      pollTicks += 1;
      const current = pollTickWaiters;
      pollTickWaiters = [];
      for (const fn of current) fn();
    },
  });

  try {
    pool.startPolling();
    // Immediate first ping runs without waiting for setInterval
    await waitForPollTicks(1);
    assert.equal(pingCalls, 1, "startPolling must immediately fire initial ping");
    const afterFirst = pool.getStatusSnapshot().nodes[0]!;
    assert.equal(afterFirst.state, "cooldown");
    assert.equal(afterFirst.cooldownStep, 0, "initial failure enters step 0 (30s)");
    assert.equal(afterFirst.cooldownRemainingMs, 30_000);

    // Let 3+ real background polling ticks fire while still inside the 30s cooldown window
    monoNow += 10_000;
    const ticksBeforeWindow = pollTicks;
    await waitForPollTicks(ticksBeforeWindow + 3);
    assert.equal(
      pingCalls,
      1,
      "background polling must skip nodes inside unexpired cooldown window",
    );
    const duringWindow = pool.getStatusSnapshot().nodes[0]!;
    assert.equal(duringWindow.cooldownStep, 0, "cooldownStep must NOT escalate 0->2 during 30s window");
    assert.equal(duringWindow.cooldownRemainingMs, 20_000, "cooldownUntilMonoMs must NOT be pushed out");

    // Manual diagnostic `pool ping` during active cooldown updates lastError without escalating or shifting timer
    const manualRes = await pool.pingNode("worker-a");
    assert.equal(manualRes.ok, false);
    assert.equal(pingCalls, 2);
    const afterManual = pool.getStatusSnapshot().nodes[0]!;
    assert.equal(afterManual.cooldownStep, 0, "manual ping inside unexpired cooldown must not escalate");
    assert.equal(afterManual.cooldownRemainingMs, 20_000, "manual ping inside unexpired cooldown must not shift timer");

    // Once the 30s window expires, background poll probes again and escalates step 0 -> 1 (120s) on failure
    monoNow += 20_001;
    const ticksBeforeExpiry = pollTicks;
    await waitForPollTicks(ticksBeforeExpiry + 1);
    assert.equal(pingCalls, 3, "background poll must probe after cooldown window expires");
    const afterEscalation = pool.getStatusSnapshot().nodes[0]!;
    assert.equal(afterEscalation.cooldownStep, 1, "failed probe after expiry escalates step 0->1 (2m)");
    assert.equal(afterEscalation.cooldownRemainingMs, 120_000);
  } finally {
    pool.stopPolling();
  }
});

test("PLUG-485 (bundle) partial cache hit (candidateCached && !baseCached) streams baseBundleRef only without false cooldown", async () => {
  const root = makeTempDir("orch-partial-hit-");
  const srcRepo = join(root, "src-repo");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  mkdirSync(srcRepo, { recursive: true });
  gitSync(srcRepo, ["init", "-q", "-b", "main"]);
  gitSync(srcRepo, ["config", "user.email", "agent@bb.local"]);
  gitSync(srcRepo, ["config", "user.name", "BB Agent"]);

  writeFileSync(join(srcRepo, "a.txt"), "root\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "root"]);

  // Candidate commit on feature branch
  gitSync(srcRepo, ["checkout", "-q", "-b", "feat"]);
  writeFileSync(join(srcRepo, "feat.txt"), "candidate\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "candidate"]);
  const candidateSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  // Advance main so baseSha is NOT an ancestor of candidateSha and NOT in worker cache
  gitSync(srcRepo, ["checkout", "-q", "main"]);
  writeFileSync(join(srcRepo, "main.txt"), "newer base\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "newer main"]);
  const baseSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  const repoKey = sha256Hex("repo:partial-cache-hit-test");
  const runtime = createWorkerHostRuntime({
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    kernelBootId: "boot-ph",
    daemonInstanceId: "inst-ph",
  });
  const hostCtx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };
  const client: WorkerPoolHostClient = {
    call: async (method, input) =>
      (await runtime.handlers[method](input as never, hostCtx as never)) as never,
  };

  // Seed worker bare cache with candidateSha ONLY (no baseSha)
  await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });

  // Now transfer with candidateSha (already cached) + baseSha (missing in cache)
  const observedArgvs: Array<readonly string[]> = [];
  const res = await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    baseSha,
    bundleMaxBytes: 10 * 1024 * 1024,
    onGitBundleArgs: (a) => observedArgvs.push(a),
  });
  assert.equal(res.cacheHit, false);
  assert.equal(res.mode, "incremental");
  assert.equal(res.retriedFull, false, "must succeed cleanly without full-bundle retry or cooldown");
  assert.equal(observedArgvs.length, 1);
  const refsPart = observedArgvs[0]!.slice(3, observedArgvs[0]!.indexOf("--not"));
  assert.equal(refsPart.length, 1, "only baseBundleRef should be passed when candidateCached=true");
  assert.ok(refsPart[0]!.endsWith("-base"), `expected -base ref, got ${refsPart[0]}`);

  const bareRepo = join(dataDir, "worker-pool", "repos", `${repoKey}.git`);
  assert.equal(gitSync(bareRepo, ["rev-parse", "--verify", `${candidateSha}^{commit}`]), candidateSha);
  assert.equal(gitSync(bareRepo, ["rev-parse", "--verify", `${baseSha}^{commit}`]), baseSha);
  assert.equal(gitSync(srcRepo, ["for-each-ref", "refs/bb-bundle/"]), "");

  await runtime.dispose();
});

test("PLUG-485 (security) path traversal leaseId/transferId '..' rejected without touching tempDir or cacheRoot, fail-closed totalSha256 and strict branch validation", async () => {
  const root = makeTempDir("orch-sec-path-");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  mkdirSync(join(tempDir, "worktrees", "active-peer"), { recursive: true });
  writeFileSync(join(tempDir, "sentinel.txt"), "keep-me\n");
  writeFileSync(join(tempDir, "worktrees", "active-peer", "live.txt"), "peer-alive\n");

  // Strict ID validator and resolveEphemeralWorktreeDir reject '..' and invalid IDs
  for (const badId of ["..", ".", "../x", "a/b", ".hidden", "foo..bar", ""]) {
    assert.equal(isSafeIdentifier(badId), false, `isSafeIdentifier must reject ${JSON.stringify(badId)}`);
    assert.throws(() => resolveEphemeralWorktreeDir(tempDir, badId));
    assert.equal(
      workerPoolHostContract["worker-pool.runCheck"].input.safeParse({
        leaseId: badId,
        repoKey: "a".repeat(64),
        candidateSha: "b".repeat(40),
        command: "true",
        checkScriptSha256: "c".repeat(64),
        lockfileSha256: "none",
        checksTimeoutMs: 5_000,
      }).success,
      false,
      `Zod runCheck must reject leaseId ${JSON.stringify(badId)}`,
    );
  }

  // First call activates runtime (cleans pre-existing orphans), THEN we plant active peer files
  const runtime = createWorkerHostRuntime({
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    kernelBootId: "boot-sec",
    daemonInstanceId: "inst-sec",
  });
  const hostCtx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };
  await runtime.handlers["worker-pool.ping"]({}, hostCtx as never);

  // Recreate sentinel + active peer after startup orphan sweep
  mkdirSync(join(tempDir, "worktrees", "active-peer"), { recursive: true });
  writeFileSync(join(tempDir, "sentinel.txt"), "keep-me\n");
  writeFileSync(join(tempDir, "worktrees", "active-peer", "live.txt"), "peer-alive\n");

  const traversalRun = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "..",
      repoKey: "a".repeat(64),
      candidateSha: "b".repeat(40),
      command: "true",
      checkScriptSha256: "c".repeat(64),
      lockfileSha256: "none",
      checksTimeoutMs: 5_000,
    },
    hostCtx as never,
  );
  assert.equal(traversalRun.ok, false);
  assert.equal(traversalRun.errorCode, "invalid-lease-id");
  assert.equal(existsSync(join(tempDir, "sentinel.txt")), true, "tempDir must NOT be deleted on leaseId='..'");
  assert.equal(
    existsSync(join(tempDir, "worktrees", "active-peer", "live.txt")),
    true,
    "sibling active worktree must remain intact",
  );

  const traversalTransfer = await runtime.handlers["worker-pool.bundleChunk"](
    {
      transferId: "..",
      repoKey: "a".repeat(64),
      candidateSha: "b".repeat(40),
      bundleRef: "HEAD",
      seq: 0,
      dataBase64: "",
      eof: true,
      totalSha256: sha256Hex(""),
    },
    hostCtx as never,
  );
  assert.equal(traversalTransfer.ok, false);
  assert.equal(traversalTransfer.errorCode, "invalid-transfer-id");

  // Missing totalSha256 on eof: true fails closed (both Zod schema and runtime handler)
  assert.equal(
    workerPoolHostContract["worker-pool.bundleChunk"].input.safeParse({
      transferId: "tr-no-sha",
      repoKey: "a".repeat(64),
      candidateSha: "b".repeat(40),
      bundleRef: "HEAD",
      seq: 0,
      dataBase64: "",
      eof: true,
    }).success,
    false,
    "Zod bundleChunk must require totalSha256 when eof=true",
  );
  const missingShaRes = await runtime.handlers["worker-pool.bundleChunk"](
    {
      transferId: "tr-no-sha",
      repoKey: "a".repeat(64),
      candidateSha: "b".repeat(40),
      bundleRef: "HEAD",
      seq: 0,
      dataBase64: "",
      eof: true,
    },
    hostCtx as never,
  );
  assert.equal(missingShaRes.ok, false);
  assert.equal(missingShaRes.errorCode, "bundle-sha256-missing");

  // Strict SAFE_BRANCH_RE validation
  for (const badBranch of [
    "-bad",
    "/main",
    "main/",
    "a//b",
    "main..dev",
    "main@{0}",
    "main.lock",
    "refs/a.lock/b",
    ".hidden",
    "a/.hidden",
    "main.",
    "",
  ]) {
    assert.equal(isSafeBranchName(badBranch), false, `must reject branch ${JSON.stringify(badBranch)}`);
  }
  for (const okBranch of ["main", "dev", "release/v1.2", "feat_ok-1"]) {
    assert.equal(isSafeBranchName(okBranch), true, `must accept branch ${okBranch}`);
  }

  await runtime.dispose();
});

test("PLUG-485 (settings) repeated revertCriticalSetting with same value does not leave revertIntents stuck", async () => {
  const host = await createOrchestratorHost({ language: "ru" });
  const val1 = JSON.stringify({ enabled: false, nodes: [] });
  const val2 = JSON.stringify({
    enabled: true,
    nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
  });
  // First normal menu save sets accepted copy to val1
  await host.harness.callRpc("setSettingIntent", { setting: "workerPool" });
  await host.harness.setSettings({ workerPool: val1 });
  const readAcceptedPool = () =>
    (
      host.db
        .prepare("SELECT value FROM plugin_meta WHERE key = 'workerpool_accepted:workerPool'")
        .get() as { value: string } | undefined
    )?.value;
  await waitUntil(() => readAcceptedPool() === val1, "workerPool accepted updated to val1");

  // Call revertCriticalSetting twice with the SAME value val1 (second call is a no-op -> onChange does not fire)
  await host.harness.callRpc("revertCriticalSetting", { setting: "workerPool", oldValue: val1 });
  await host.harness.callRpc("revertCriticalSetting", { setting: "workerPool", oldValue: val1 });

  // Next normal menu save MUST update the accepted copy (revertIntents must NOT be stuck!)
  await host.harness.callRpc("setSettingIntent", { setting: "workerPool" });
  await host.harness.setSettings({ workerPool: val2 });
  await waitUntil(() => readAcceptedPool() === val2, "workerPool accepted updated to val2");

  const row = host.db
    .prepare("SELECT value FROM plugin_meta WHERE key = 'workerpool_accepted:workerPool'")
    .get() as { value: string } | undefined;
  assert.equal(row?.value, val2, "menu save after no-op revert must update accepted copy");
});

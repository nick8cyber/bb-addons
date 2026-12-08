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
} from "../src/worker-pool-contract.js";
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

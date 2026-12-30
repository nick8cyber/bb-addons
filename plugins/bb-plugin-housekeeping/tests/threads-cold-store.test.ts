import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  COLD_STORE_CLI_TIMEOUT_MS,
  runThreadsColdStore,
  type ColdStoreCliResult,
  type ColdStoreCliRunner,
} from "../src/modules/threads-cold-store.js";
import type { SdkThreadsApi } from "../src/modules/threads-delete-archived.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  createRpcThreadProtectionProvider,
  emptyProtectionSnapshot,
  type ThreadProtectionSnapshot,
} from "../src/protection.js";
import { runThreadsDeleteArchived } from "../src/modules/threads-delete-archived.js";
import { runThreadsArchiveIdle } from "../src/modules/threads-archive-idle.js";
import type { HousekeepingConfig } from "../src/types.js";
import { BLOCKED_BY_RETAINED_DEPENDENT } from "../src/thread-graph.js";

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

function makeJournal() {
  const journal = new JournalStore(createTestDb());
  journal.init();
  return journal;
}

function makeConfig(
  coldOverrides: Partial<HousekeepingConfig["modules"]["threads.coldStore"]> = {},
  protectOverrides: Partial<HousekeepingConfig["protect"]> = {},
): HousekeepingConfig {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    protect: {
      ...DEFAULT_CONFIG.protect,
      ...protectOverrides,
    },
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.coldStore": {
        ...DEFAULT_CONFIG.modules["threads.coldStore"],
        enabled: true,
        ...coldOverrides,
      },
    },
  };
}

function makeSdk(rows: Array<Record<string, unknown>>): SdkThreadsApi {
  return {
    list: async (args) => {
      let out = rows;
      if (args?.threadIds) {
        out = out.filter((r) => args.threadIds!.includes(String(r.id ?? r.threadId)));
      }
      if (args?.archived !== undefined) {
        out = out.filter((r) => Boolean(r.archivedAt) === args.archived);
      }
      const offset = args?.offset ?? 0;
      const limit = args?.limit ?? 500;
      return out.slice(offset, offset + limit);
    },
    get: async ({ threadId }) => {
      const found = rows.find((r) => String(r.id ?? r.threadId) === threadId);
      if (!found) throw new Error(`thread ${threadId} not found`);
      return found;
    },
    delete: async () => {
      assert.fail("threads.coldStore must never call sdk.threads.delete");
    },
  };
}

interface ColdRpcStubOptions {
  stateResponse?: unknown;
  stateError?: Error;
  movingCount?: number | (() => number);
  coldThreadsError?: Error;
  coldPages?: Array<{
    threads: Array<{
      threadId: string;
      projectId?: string | null;
      state: "moving" | "stored";
      storedAt: number | null;
    }>;
    hasMore: boolean;
    movingCount?: number;
  }>;
  coldPageErrorAtIndex?: number;
  deleteColdErrorIds?: Set<string>;
  onCall?: (method: string, input: unknown) => void;
}

function makeRetentionRpc(opts: ColdRpcStubOptions = {}) {
  const deletedColdIds: string[] = [];
  const calls: Array<{ method: string; input: unknown }> = [];
  let pageCallIdx = 0;

  const defaultState = {
    policy: {
      archiveAfterDays: null,
      coldStoreAfterDays: null,
      deleteAfterDays: null,
      deleteStorageOnArchive: true,
      deleteDevDataOnCheckoutRemoval: false,
    },
    lastRun: null,
  };

  const api = {
    callRpc: async (args: {
      pluginId: string;
      method: string;
      input?: unknown;
      outputSchema: { parse(v: unknown): unknown };
    }) => {
      assert.equal(args.pluginId, "bb--storage-retention");
      calls.push({ method: args.method, input: args.input });
      opts.onCall?.(args.method, args.input);

      if (args.method === "state") {
        if (opts.stateError) throw opts.stateError;
        return args.outputSchema.parse(
          opts.stateResponse !== undefined ? opts.stateResponse : defaultState,
        );
      }

      if (args.method === "coldThreads") {
        if (opts.coldThreadsError) throw opts.coldThreadsError;
        const input = args.input as { limit: number; after: unknown };
        const currentMoving =
          typeof opts.movingCount === "function" ? opts.movingCount() : (opts.movingCount ?? 0);
        if (input.limit === 1 && !opts.coldPages) {
          return args.outputSchema.parse({
            threads: [],
            hasMore: false,
            movingCount: currentMoving,
          });
        }
        if (input.limit === 1) {
          return args.outputSchema.parse({
            threads: [],
            hasMore: false,
            movingCount: currentMoving,
          });
        }
        const idx = pageCallIdx++;
        if (opts.coldPageErrorAtIndex === idx) {
          throw new Error(`coldThreads page ${idx} failed`);
        }
        const page = opts.coldPages?.[idx] ?? { threads: [], hasMore: false, movingCount: currentMoving };
        return args.outputSchema.parse({
          threads: page.threads,
          hasMore: page.hasMore,
          movingCount: page.movingCount ?? currentMoving,
        });
      }

      if (args.method === "deleteColdThread") {
        const { threadId } = args.input as { threadId: string };
        if (opts.deleteColdErrorIds?.has(threadId)) {
          throw new Error(`deleteColdThread failed for ${threadId}`);
        }
        deletedColdIds.push(threadId);
        return args.outputSchema.parse({ ok: true });
      }

      throw new Error(`unexpected RPC method ${args.method}`);
    },
  };

  return { api, calls, deletedColdIds };
}

function okCliRunner(
  launched: Array<{ bin: string; args: string[]; timeout: number }>,
  override?: (threadId: string) => ColdStoreCliResult,
): ColdStoreCliRunner {
  return async (bin, args, options) => {
    launched.push({ bin, args, timeout: options.timeout });
    const threadIdx = args.indexOf("--thread");
    const threadId = threadIdx >= 0 ? args[threadIdx + 1] : "";
    if (override) return override(threadId);
    return {
      exitCode: 0,
      stdout: JSON.stringify({ threadId, state: "moving" }),
      stderr: "",
      timedOut: false,
    };
  };
}

const emptyProtection = async () => emptyProtectionSnapshot();
const okBackup = () => ({ ok: true, reasons: [] });

test("B1: clean chain t-root <- t-mid <- t-leaf-1 transfers strictly bottom-up", async () => {
  const rows = [
    { id: "t-root", archivedAt: NOW - 10 * DAY, status: "idle" },
    { id: "t-mid", parentThreadId: "t-root", archivedAt: NOW - 9 * DAY, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-mid", archivedAt: NOW - 8 * DAY, status: "idle" },
  ];
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
  const { api } = makeRetentionRpc();

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply" }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launched),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 3);
  assert.equal(res.itemsActioned, 3);
  assert.deepEqual(
    launched.map((c) => c.args[3]),
    ["t-leaf-1", "t-mid", "t-root"],
  );
});

test("B2: CLI invocation passes exact args, timeout 30_000, uses BB_CLI when set and 'bb' otherwise; no sync calls in src", async () => {
  const prevBbCli = process.env.BB_CLI;
  const rows = [{ id: "t-leaf-1", archivedAt: NOW - 10 * DAY, status: "idle" }];

  try {
    process.env.BB_CLI = "custom-bb-bin";
    const callsWithEnv: Array<{ bin: string; args: string[]; timeout: number }> = [];
    await runThreadsColdStore(
      makeConfig({ mode: "apply" }),
      {
        sdkThreads: makeSdk(rows),
        pluginsApi: makeRetentionRpc().api,
        journal: makeJournal(),
        nowMs: () => NOW,
        protectionProvider: emptyProtection,
        mockBackupCheck: okBackup,
        cliRunner: okCliRunner(callsWithEnv),
      },
      "apply",
    );
    assert.deepEqual(callsWithEnv, [
      {
        bin: "custom-bb-bin",
        args: ["storage", "cold-store", "--thread", "t-leaf-1", "--yes"],
        timeout: COLD_STORE_CLI_TIMEOUT_MS,
      },
    ]);
    assert.equal(COLD_STORE_CLI_TIMEOUT_MS, 30_000);

    delete process.env.BB_CLI;
    const callsWithoutEnv: Array<{ bin: string; args: string[]; timeout: number }> = [];
    await runThreadsColdStore(
      makeConfig({ mode: "apply" }),
      {
        sdkThreads: makeSdk(rows),
        pluginsApi: makeRetentionRpc().api,
        journal: makeJournal(),
        nowMs: () => NOW,
        protectionProvider: emptyProtection,
        mockBackupCheck: okBackup,
        cliRunner: okCliRunner(callsWithoutEnv),
      },
      "apply",
    );
    assert.equal(callsWithoutEnv[0].bin, "bb");
  } finally {
    if (prevBbCli === undefined) delete process.env.BB_CLI;
    else process.env.BB_CLI = prevBbCli;
  }

  // Static check: no synchronous execFileSync/spawnSync for cold-store in src/modules/threads-cold-store.ts
  const srcPath = join(
    fileURLToPath(new URL("..", import.meta.url)),
    "src/modules/threads-cold-store.ts",
  );
  const src = readFileSync(srcPath, "utf8");
  assert.equal(src.includes("execFileSync"), false);
  assert.equal(src.includes("spawnSync"), false);
});

for (const failureMode of [
  { name: "exit code 1", result: { exitCode: 1, stdout: "", stderr: "refused", timedOut: false } },
  {
    name: "exit 0 with foreign threadId",
    result: { exitCode: 0, stdout: JSON.stringify({ threadId: "t-other", state: "moving" }), stderr: "", timedOut: false },
  },
  { name: "exit 0 with non-JSON stdout", result: { exitCode: 0, stdout: "not json", stderr: "", timedOut: false } },
]) {
  test(`B3: CLI failure (${failureMode.name}) journals failed, blocks ancestor t-root, transfers sibling t-leaf-2`, async () => {
    const rows = [
      { id: "t-root", archivedAt: NOW - 12 * DAY, status: "idle" },
      { id: "t-leaf-1", parentThreadId: "t-root", archivedAt: NOW - 11 * DAY, status: "idle" },
      { id: "t-leaf-2", archivedAt: NOW - 10 * DAY, status: "idle" },
    ];
    const journal = makeJournal();
    const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];

    const res = await runThreadsColdStore(
      makeConfig({ mode: "apply" }),
      {
        sdkThreads: makeSdk(rows),
        pluginsApi: makeRetentionRpc().api,
        journal,
        nowMs: () => NOW,
        protectionProvider: emptyProtection,
        mockBackupCheck: okBackup,
        cliRunner: okCliRunner(launched, (id) =>
          id === "t-leaf-1"
            ? failureMode.result
            : { exitCode: 0, stdout: JSON.stringify({ threadId: id, state: "moving" }), stderr: "", timedOut: false },
        ),
      },
      "apply",
    );

    assert.equal(res.status, "ok");
    assert.equal(res.itemsActioned, 1);
    assert.deepEqual(
      launched.map((c) => c.args[3]),
      ["t-leaf-1", "t-leaf-2"],
    );
    assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);

    const entries = journal.list({ module: "threads.coldStore" });
    const leaf1Entry = entries.find((e) => e.targetId === "t-leaf-1");
    assert.equal(leaf1Entry?.action, "cold-store");
    assert.equal(leaf1Entry?.status, "failed");
    assert.equal(entries.some((e) => e.targetId === "t-root"), false);
  });
}

test("B4: CLI timeout on first node stops immediately with status error and 0 deleteColdThread calls", async () => {
  const rows = [
    { id: "t-leaf-1", archivedAt: NOW - 11 * DAY, status: "idle" },
    { id: "t-leaf-2", archivedAt: NOW - 10 * DAY, status: "idle" },
  ];
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
  const rpc = makeRetentionRpc({
    coldPages: [
      {
        threads: [{ threadId: "t-old-cold", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY }],
        hasMore: false,
      },
    ],
  });

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launched, () => ({
        exitCode: 1,
        stdout: "",
        stderr: "timeout",
        timedOut: true,
      })),
    },
    "apply",
  );

  assert.equal(res.status, "error");
  assert.equal(launched.length, 1);
  assert.deepEqual(rpc.deletedColdIds, []);
});

test("B5: every startup precondition failure skips the pass with 0 CLI launches and a reason", async () => {
  const rows = [{ id: "t-leaf-1", archivedAt: NOW - 10 * DAY, status: "idle" }];

  const scenarios: Array<{
    name: string;
    rpc: ColdRpcStubOptions;
    backup?: () => { ok: boolean; reasons: string[] };
    protection?: () => Promise<ThreadProtectionSnapshot>;
  }> = [
    { name: "state fails", rpc: { stateError: new Error("plugin disabled") } },
    { name: "state missing policy", rpc: { stateResponse: { lastRun: null } } },
    {
      name: "archiveAfterDays = 30",
      rpc: { stateResponse: { policy: { archiveAfterDays: 30, coldStoreAfterDays: null, deleteAfterDays: null } } },
    },
    {
      name: "coldStoreAfterDays = 30",
      rpc: { stateResponse: { policy: { archiveAfterDays: null, coldStoreAfterDays: 30, deleteAfterDays: null } } },
    },
    {
      name: "deleteAfterDays = 30",
      rpc: { stateResponse: { policy: { archiveAfterDays: null, coldStoreAfterDays: null, deleteAfterDays: 30 } } },
    },
    { name: "coldThreads fails", rpc: { coldThreadsError: new Error("rpc failure") } },
    { name: "movingCount = 30", rpc: { movingCount: 30 } },
    { name: "backupCheck fails", rpc: {}, backup: () => ({ ok: false, reasons: ["backup too old"] }) },
    {
      name: "protection unavailable",
      rpc: {},
      protection: async () => {
        const snap = emptyProtectionSnapshot();
        snap.unavailable.push("orchestrator down");
        return snap;
      },
    },
  ];

  for (const s of scenarios) {
    const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
    const res = await runThreadsColdStore(
      makeConfig({ mode: "apply" }),
      {
        sdkThreads: makeSdk(rows),
        pluginsApi: makeRetentionRpc(s.rpc).api,
        journal: makeJournal(),
        nowMs: () => NOW,
        protectionProvider: s.protection ?? emptyProtection,
        mockBackupCheck: s.backup ?? okBackup,
        cliRunner: okCliRunner(launched),
      },
      "apply",
    );
    assert.equal(res.status, "skipped", s.name);
    assert.equal(launched.length, 0, s.name);
    assert.ok(res.error && res.error.length > 0, `expected error reason for ${s.name}`);
  }
});

test("B5a: empty archive still calls protectionProvider with threadIds: [] in report and apply", async () => {
  for (const mode of ["report", "apply"] as const) {
    const protCalls: string[][] = [];
    const resOk = await runThreadsColdStore(
      makeConfig({ mode }),
      {
        sdkThreads: makeSdk([]),
        pluginsApi: makeRetentionRpc().api,
        journal: makeJournal(),
        nowMs: () => NOW,
        mockBackupCheck: okBackup,
        protectionProvider: async (ids) => {
          protCalls.push(ids);
          return emptyProtectionSnapshot();
        },
        cliRunner: okCliRunner([]),
      },
      mode,
    );
    assert.equal(resOk.status, "ok", mode);
    assert.deepEqual(protCalls, [[]], mode);

    const protCallsFail: string[][] = [];
    const resFail = await runThreadsColdStore(
      makeConfig({ mode }),
      {
        sdkThreads: makeSdk([]),
        pluginsApi: makeRetentionRpc().api,
        journal: makeJournal(),
        nowMs: () => NOW,
        mockBackupCheck: okBackup,
        protectionProvider: async (ids) => {
          protCallsFail.push(ids);
          const snap = emptyProtectionSnapshot();
          snap.unavailable.push("automations unreachable");
          return snap;
        },
        cliRunner: okCliRunner([]),
      },
      mode,
    );
    assert.equal(resFail.status, "skipped", mode);
    assert.deepEqual(protCallsFail, [[]], mode);
    assert.match(resFail.error ?? "", /automations unreachable/);
  }
});

test("B6: movingCount reaching 30 mid-pass after 2 transfers stops cleanly with exactly 2 launches", async () => {
  const rows = [
    { id: "t-leaf-1", archivedAt: NOW - 13 * DAY, status: "idle" },
    { id: "t-leaf-2", archivedAt: NOW - 12 * DAY, status: "idle" },
    { id: "t-leaf-3", archivedAt: NOW - 11 * DAY, status: "idle" },
    { id: "t-leaf-4", archivedAt: NOW - 10 * DAY, status: "idle" },
  ];
  let moving = 28;
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
  const rpc = makeRetentionRpc({
    movingCount: () => moving,
    coldPages: [
      {
        threads: [{ threadId: "t-old", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY }],
        hasMore: false,
      },
    ],
  });

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", maxMoving: 30, coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: async (bin, args, options) => {
        launched.push({ bin, args, timeout: options.timeout });
        moving++;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ threadId: args[3], state: "moving" }),
          stderr: "",
          timedOut: false,
        };
      },
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(launched.length, 2);
  assert.equal(res.itemsActioned, 2);
  // Early stop suppresses Phase 2 cold deletion (§6.8).
  assert.deepEqual(rpc.deletedColdIds, []);
});

for (const scenario of ["pinned", "unarchived", "get-error"] as const) {
  test(`B7: pre-cold-store re-check (${scenario}) skips CLI launch and retains ancestor`, async () => {
    const leaf: Record<string, unknown> = {
      id: "t-leaf-1",
      parentThreadId: "t-root",
      archivedAt: NOW - 11 * DAY,
      status: "idle",
      pinnedAt: null,
    };
    const root: Record<string, unknown> = {
      id: "t-root",
      archivedAt: NOW - 12 * DAY,
      status: "idle",
      pinnedAt: null,
    };
    const sdk = makeSdk([root, leaf]);
    sdk.get = async ({ threadId }) => {
      if (threadId === "t-leaf-1") {
        if (scenario === "pinned") return { ...leaf, pinnedAt: NOW };
        if (scenario === "unarchived") return { ...leaf, archivedAt: null };
        throw new Error("storage read failure");
      }
      return root;
    };

    const journal = makeJournal();
    const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
    const res = await runThreadsColdStore(
      makeConfig({ mode: "apply" }),
      {
        sdkThreads: sdk,
        pluginsApi: makeRetentionRpc().api,
        journal,
        nowMs: () => NOW,
        protectionProvider: emptyProtection,
        mockBackupCheck: okBackup,
        cliRunner: okCliRunner(launched),
      },
      "apply",
    );

    assert.equal(res.status, "ok");
    assert.equal(launched.length, 0);
    assert.equal(res.itemsActioned, 0);
    assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
    const entries = journal.list({ module: "threads.coldStore" });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, "skip");
    assert.equal(entries[0].targetId, "t-leaf-1");
  });
}

test("B8: maxPerRun=2 with 4 leaves where first fails makes exactly 2 CLI launches", async () => {
  const rows = [
    { id: "t-leaf-1", archivedAt: NOW - 14 * DAY, status: "idle" },
    { id: "t-leaf-2", archivedAt: NOW - 13 * DAY, status: "idle" },
    { id: "t-leaf-3", archivedAt: NOW - 12 * DAY, status: "idle" },
    { id: "t-leaf-4", archivedAt: NOW - 11 * DAY, status: "idle" },
  ];
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", maxPerRun: 2 }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: makeRetentionRpc().api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launched, (id) =>
        id === "t-leaf-1"
          ? { exitCode: 1, stdout: "", stderr: "fail", timedOut: false }
          : { exitCode: 0, stdout: JSON.stringify({ threadId: id, state: "moving" }), stderr: "", timedOut: false },
      ),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(launched.length, 2);
  assert.equal(res.itemsActioned, 1);
  assert.equal(res.skippedReasons?.["maxPerRun cap reached (2)"], 2);
});

test("B9: report mode on chain from B1 runs 0 CLI, 0 deleteColdThread, itemsActioned=3, backupCheck not called", async () => {
  const rows = [
    { id: "t-root", archivedAt: NOW - 10 * DAY, status: "idle" },
    { id: "t-mid", parentThreadId: "t-root", archivedAt: NOW - 9 * DAY, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-mid", archivedAt: NOW - 8 * DAY, status: "idle" },
  ];
  let backupCalled = false;
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
  const rpc = makeRetentionRpc();
  const journal = makeJournal();

  const res = await runThreadsColdStore(
    makeConfig({ mode: "report" }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: rpc.api,
      journal,
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => {
        backupCalled = true;
        return okBackup();
      },
      cliRunner: okCliRunner(launched),
    },
    "report",
  );

  assert.equal(res.status, "ok");
  assert.equal(backupCalled, false);
  assert.equal(launched.length, 0);
  assert.deepEqual(rpc.deletedColdIds, []);
  assert.equal(res.itemsActioned, 3);
  const entries = journal.list({ module: "threads.coldStore" });
  assert.equal(entries.length, 3);
  assert.ok(entries.every((e) => e.action === "cold-store" && e.mode === "report" && e.targetType === "thread"));
});

test("B10: coldDeleteAfterDays: null performs 0 deleteColdThread calls", async () => {
  const rpc = makeRetentionRpc({
    coldPages: [
      {
        threads: [{ threadId: "t-ancient", projectId: "proj_demo", state: "stored", storedAt: NOW - 500 * DAY }],
        hasMore: false,
      },
    ],
  });

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: null }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(rpc.deletedColdIds, []);
});

test("B11: coldDeleteAfterDays=90 across 2 pages enforces full deletion VETO and deletes earliest first", async () => {
  const page1Last = {
    threadId: "t-veto-rescue",
    projectId: "proj_demo",
    state: "stored" as const,
    storedAt: NOW - 110 * DAY,
  };
  const rpc = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-moving", projectId: "proj_demo", state: "moving", storedAt: NOW - 120 * DAY },
          { threadId: "t-fresh", projectId: "proj_demo", state: "stored", storedAt: NOW - 10 * DAY },
          { threadId: "t-old-p1", projectId: "proj_demo", state: "stored", storedAt: NOW - 100 * DAY },
          { threadId: "t-veto-thread", projectId: "proj_demo", state: "stored", storedAt: NOW - 102 * DAY },
          { threadId: "t-veto-proj", projectId: "proj_keep", state: "stored", storedAt: NOW - 104 * DAY },
          { threadId: "t-veto-auto", projectId: "proj_demo", state: "stored", storedAt: NOW - 106 * DAY },
          { threadId: "t-veto-duty", projectId: "proj_demo", state: "stored", storedAt: NOW - 108 * DAY },
          page1Last,
        ],
        hasMore: true,
      },
      {
        threads: [
          { threadId: "t-old-p2", projectId: "proj_demo", state: "stored", storedAt: NOW - 150 * DAY },
        ],
        hasMore: false,
      },
    ],
  });

  const protReceivedIds: string[][] = [];
  const protectionProvider = async (ids: string[]) => {
    protReceivedIds.push(ids);
    const snap = emptyProtectionSnapshot();
    snap.automationTargets.add("t-veto-auto");
    snap.dutyThreads.add("t-veto-duty");
    snap.orchestratorRescues.add("t-veto-rescue");
    return snap;
  };

  const res = await runThreadsColdStore(
    makeConfig(
      { mode: "apply", coldDeleteAfterDays: 90 },
      { threads: ["t-veto-thread"], projects: ["proj_keep"] },
    ),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(rpc.deletedColdIds, ["t-old-p2", "t-old-p1"]);
  assert.equal(res.itemsActioned, 2);

  // Verify second pagination request carried `after` of page 1's last row.
  const pageCalls = rpc.calls.filter(
    (c) => c.method === "coldThreads" && (c.input as { limit: number }).limit === 200,
  );
  assert.equal(pageCalls.length, 2);
  assert.equal((pageCalls[0].input as { after: unknown }).after, null);
  assert.deepEqual((pageCalls[1].input as { after: unknown }).after, {
    storedAt: page1Last.storedAt,
    threadId: page1Last.threadId,
  });

  // Protection provider received all old stored thread IDs (call 0 = empty archive, call 1 = old stored rows).
  assert.deepEqual(protReceivedIds[1].sort(), [
    "t-old-p1",
    "t-old-p2",
    "t-veto-auto",
    "t-veto-duty",
    "t-veto-proj",
    "t-veto-rescue",
    "t-veto-thread",
  ]);
});

test("B12: all coldThreads pages are read before first deleteColdThread; sorted by storedAt asc, threadId asc", async () => {
  const trace: string[] = [];
  const sameTs = NOW - 120 * DAY;
  const rpc = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-newest", projectId: "proj_demo", state: "stored", storedAt: NOW - 95 * DAY },
          { threadId: "t-tie-b", projectId: "proj_demo", state: "stored", storedAt: sameTs },
        ],
        hasMore: true,
      },
      {
        threads: [
          { threadId: "t-tie-a", projectId: "proj_demo", state: "stored", storedAt: sameTs },
          { threadId: "t-oldest", projectId: "proj_demo", state: "stored", storedAt: NOW - 200 * DAY },
        ],
        hasMore: false,
      },
    ],
    onCall: (method, input) => {
      if (method === "coldThreads" && (input as { limit: number }).limit === 200) {
        trace.push("page");
      } else if (method === "deleteColdThread") {
        trace.push(`delete:${(input as { threadId: string }).threadId}`);
      }
    },
  });

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(trace, [
    "page",
    "page",
    "delete:t-oldest",
    "delete:t-tie-a",
    "delete:t-tie-b",
    "delete:t-newest",
  ]);
});

test("B13: orchestrator rescue past grace period allows cold-store CLI, but still blocks deleteColdThread", async () => {
  const rows = [{ id: "t-rescued-arch", archivedAt: NOW - 10 * DAY, status: "idle" }];
  const rpc = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-rescued-cold", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY },
        ],
        hasMore: false,
      },
    ],
  });
  const launched: Array<{ bin: string; args: string[]; timeout: number }> = [];
  const protectionProvider = async () => {
    const snap = emptyProtectionSnapshot();
    snap.orchestratorRescues.add("t-rescued-arch");
    snap.orchestratorRescues.add("t-rescued-cold");
    snap.orchestratorRescueRecordedAt!.set("t-rescued-arch", NOW - 30 * DAY);
    snap.orchestratorRescueRecordedAt!.set("t-rescued-cold", NOW - 120 * DAY);
    return snap;
  };

  const res = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }, { orchestratorRescueColdStoreGraceDays: 7 }),
    {
      sdkThreads: makeSdk(rows),
      pluginsApi: rpc.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launched),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(
    launched.map((c) => c.args[3]),
    ["t-rescued-arch"],
  );
  assert.deepEqual(rpc.deletedColdIds, []);
});

test("B14: cold-delete failure handling (page error, empty hasMore, protection unavailable, late VETO, deleteColdThread error)", async () => {
  // 1) Second page fails -> 0 deletions, status error
  const rpc1 = makeRetentionRpc({
    coldPages: [
      {
        threads: [{ threadId: "t-1", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY }],
        hasMore: true,
      },
    ],
    coldPageErrorAtIndex: 1,
  });
  const r1 = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc1.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(r1.status, "error");
  assert.deepEqual(rpc1.deletedColdIds, []);

  // 2) Empty page with hasMore: true -> 0 deletions, status error
  const rpc2 = makeRetentionRpc({
    coldPages: [{ threads: [], hasMore: true }],
  });
  const r2 = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc2.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(r2.status, "error");
  assert.deepEqual(rpc2.deletedColdIds, []);

  // 3) Protection unavailable for cold candidates -> 0 deletions, status error
  let protCallNum = 0;
  const rpc3 = makeRetentionRpc({
    coldPages: [
      {
        threads: [{ threadId: "t-1", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY }],
        hasMore: false,
      },
    ],
  });
  const r3 = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc3.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: async () => {
        protCallNum++;
        if (protCallNum === 1) return emptyProtectionSnapshot();
        const snap = emptyProtectionSnapshot();
        snap.unavailable.push("protection lost");
        return snap;
      },
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(r3.status, "error");
  assert.deepEqual(rpc3.deletedColdIds, []);

  // 4) VETO appears right before deleteColdThread -> only that file skipped, other deleted
  let protCall4 = 0;
  const rpc4 = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-late-veto", projectId: "proj_demo", state: "stored", storedAt: NOW - 150 * DAY },
          { threadId: "t-ok", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY },
        ],
        hasMore: false,
      },
    ],
  });
  const j4 = makeJournal();
  const r4 = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc4.api,
      journal: j4,
      nowMs: () => NOW,
      protectionProvider: async (ids) => {
        protCall4++;
        const snap = emptyProtectionSnapshot();
        if (protCall4 >= 3 && ids.includes("t-late-veto")) {
          snap.automationTargets.add("t-late-veto");
        }
        return snap;
      },
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(r4.status, "ok");
  assert.deepEqual(rpc4.deletedColdIds, ["t-ok"]);
  assert.ok(j4.list({ module: "threads.coldStore" }).some((e) => e.targetId === "t-late-veto" && e.action === "skip"));

  // 5) One deleteColdThread throws -> other files still deleted
  const rpc5 = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-fail", projectId: "proj_demo", state: "stored", storedAt: NOW - 150 * DAY },
          { threadId: "t-ok-2", projectId: "proj_demo", state: "stored", storedAt: NOW - 120 * DAY },
        ],
        hasMore: false,
      },
    ],
    deleteColdErrorIds: new Set(["t-fail"]),
  });
  const j5 = makeJournal();
  const r5 = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpc5.api,
      journal: j5,
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(r5.status, "ok");
  assert.deepEqual(rpc5.deletedColdIds, ["t-ok-2"]);
  assert.ok(
    j5.list({ module: "threads.coldStore" }).some((e) => e.targetId === "t-fail" && e.status === "failed"),
  );
});

test("B15: disabled protection flags do not block cold deletion; maxPerRun=1 picks same earliest file in report and apply", async () => {
  const rpcOff = makeRetentionRpc({
    coldPages: [
      {
        threads: [
          { threadId: "t-auto", projectId: "proj_demo", state: "stored", storedAt: NOW - 150 * DAY },
          { threadId: "t-duty", projectId: "proj_demo", state: "stored", storedAt: NOW - 140 * DAY },
          { threadId: "t-rescue", projectId: "proj_demo", state: "stored", storedAt: NOW - 130 * DAY },
        ],
        hasMore: false,
      },
    ],
  });
  let protCalled = 0;
  const rOff = await runThreadsColdStore(
    makeConfig(
      { mode: "apply", coldDeleteAfterDays: 90 },
      { automationTargets: false, orchestratorRescue: false },
    ),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpcOff.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: async () => {
        protCalled++;
        const snap = emptyProtectionSnapshot();
        snap.automationTargets.add("t-auto");
        snap.dutyThreads.add("t-duty");
        snap.orchestratorRescues.add("t-rescue");
        return snap;
      },
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(rOff.status, "ok");
  assert.equal(protCalled, 0);
  assert.deepEqual(rpcOff.deletedColdIds, ["t-auto", "t-duty", "t-rescue"]);

  // maxPerRun: 1 chooses the exact same earliest file in both report and apply.
  const twoOld = [
    { threadId: "t-newer", projectId: "proj_demo", state: "stored" as const, storedAt: NOW - 100 * DAY },
    { threadId: "t-earliest", projectId: "proj_demo", state: "stored" as const, storedAt: NOW - 180 * DAY },
  ];
  const jRep = makeJournal();
  const rRep = await runThreadsColdStore(
    makeConfig({ mode: "report", coldDeleteAfterDays: 90, maxPerRun: 1 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: makeRetentionRpc({ coldPages: [{ threads: twoOld, hasMore: false }] }).api,
      journal: jRep,
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      cliRunner: okCliRunner([]),
    },
    "report",
  );
  assert.equal(rRep.itemsActioned, 1);
  assert.deepEqual(
    jRep.list({ module: "threads.coldStore" }).map((e) => e.targetId),
    ["t-earliest"],
  );

  const rpcApp = makeRetentionRpc({ coldPages: [{ threads: twoOld, hasMore: false }] });
  const rApp = await runThreadsColdStore(
    makeConfig({ mode: "apply", coldDeleteAfterDays: 90, maxPerRun: 1 }),
    {
      sdkThreads: makeSdk([]),
      pluginsApi: rpcApp.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner([]),
    },
    "apply",
  );
  assert.equal(rApp.itemsActioned, 1);
  assert.deepEqual(rpcApp.deletedColdIds, ["t-earliest"]);
});

test("R8: end-to-end runThreadsColdStore/deleteArchived/archiveIdle with real createRpcThreadProtectionProvider", async () => {
  const makeProtection = (recordedAtMs: number) =>
    createRpcThreadProtectionProvider({
      checkAutomationTargets: false,
      pluginsApi: {
        callRpc: async (args) => {
          assert.equal(args.pluginId, "orchestrator");
          assert.equal(args.method, "housekeepingProtection");
          return args.outputSchema.parse({
            undeliveredRescueThreadIds: ["t-1"],
            undeliveredRescueRecordedAtMs: { "t-1": recordedAtMs },
          });
        },
      },
    });

  const archivedRows = [{ id: "t-1", archivedAt: NOW - 30 * DAY, status: "idle" }];
  const coldPageWithOldFile = [
    {
      threads: [{ threadId: "t-1", projectId: "proj_demo", state: "stored" as const, storedAt: NOW - 120 * DAY }],
      hasMore: false,
    },
  ];

  // 1) Age = 7d - 1ms -> held in Phase 1 (0 CLI launches) and Phase 2 (0 deleteColdThread)
  const launchedUnder = new Array<{ bin: string; args: string[]; timeout: number }>();
  const rpcUnder = makeRetentionRpc({ coldPages: coldPageWithOldFile });
  const resUnder = await runThreadsColdStore(
    makeConfig(
      { mode: "apply", coldDeleteAfterDays: 90 },
      { orchestratorRescueColdStoreGraceDays: 7, automationTargets: false, orchestratorRescue: true },
    ),
    {
      sdkThreads: makeSdk(archivedRows),
      pluginsApi: rpcUnder.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: makeProtection(NOW - (7 * DAY - 1)),
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launchedUnder),
    },
    "apply",
  );
  assert.equal(resUnder.status, "ok");
  assert.equal(launchedUnder.length, 0);
  assert.deepEqual(rpcUnder.deletedColdIds, []);

  // 2) Age = exactly 7d -> transferred in Phase 1, NOT deleted in Phase 2
  const launchedExact = new Array<{ bin: string; args: string[]; timeout: number }>();
  const rpcExact = makeRetentionRpc({ coldPages: coldPageWithOldFile });
  const resExact = await runThreadsColdStore(
    makeConfig(
      { mode: "apply", coldDeleteAfterDays: 90 },
      { orchestratorRescueColdStoreGraceDays: 7, automationTargets: false, orchestratorRescue: true },
    ),
    {
      sdkThreads: makeSdk(archivedRows),
      pluginsApi: rpcExact.api,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: makeProtection(NOW - 7 * DAY),
      mockBackupCheck: okBackup,
      cliRunner: okCliRunner(launchedExact),
    },
    "apply",
  );
  assert.equal(resExact.status, "ok");
  assert.deepEqual(
    launchedExact.map((c) => c.args[3]),
    ["t-1"],
  );
  assert.deepEqual(rpcExact.deletedColdIds, []);

  // 3) Age = 100d -> runThreadsDeleteArchived still vetoes deletion
  let deleteCalled = false;
  const deleteConfig: HousekeepingConfig = {
    ...DEFAULT_CONFIG,
    enabled: true,
    protect: {
      ...DEFAULT_CONFIG.protect,
      automationTargets: false,
      orchestratorRescue: true,
      orchestratorRescueColdStoreGraceDays: 7,
    },
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.coldStore": {
        ...DEFAULT_CONFIG.modules["threads.coldStore"],
        enabled: false,
        mode: "report",
      },
      "threads.deleteArchived": {
        ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
        enabled: true,
        mode: "apply",
        afterDays: 30,
      },
    },
  };
  const delSdk: SdkThreadsApi = {
    ...makeSdk([{ id: "t-1", archivedAt: NOW - 100 * DAY, status: "idle" }]),
    delete: async () => {
      deleteCalled = true;
    },
  };
  const resDel = await runThreadsDeleteArchived(
    deleteConfig,
    {
      sdkThreads: delSdk,
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: makeProtection(NOW - 100 * DAY),
      mockBackupCheck: okBackup,
    },
    "apply",
  );
  assert.equal(resDel.status, "ok");
  assert.equal(resDel.itemsActioned, 0);
  assert.equal(deleteCalled, false);
  assert.equal(resDel.skippedReasons?.["Thread has undelivered orchestrator rescue work"], 1);

  // 4) Age = 100d (non-archived hidden thread) -> runThreadsArchiveIdle still vetoes archiving
  let archiveCalled = false;
  const archiveConfig: HousekeepingConfig = {
    ...DEFAULT_CONFIG,
    enabled: true,
    protect: {
      ...DEFAULT_CONFIG.protect,
      automationTargets: false,
      orchestratorRescue: true,
      orchestratorRescueColdStoreGraceDays: 7,
    },
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        enabled: true,
        mode: "apply",
        idleDays: 30,
        archiveRootThreads: true,
      },
    },
  };
  const archRes = await runThreadsArchiveIdle(
    archiveConfig,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.archived === true) return [];
          return [
            {
              id: "t-1",
              archivedAt: null,
              visibility: "hidden",
              status: "idle",
              updatedAt: NOW - 100 * DAY,
            },
          ].slice(args?.offset ?? 0, (args?.offset ?? 0) + (args?.limit ?? 500));
        },
        get: async () => ({
          id: "t-1",
          archivedAt: null,
          visibility: "hidden",
          status: "idle",
          updatedAt: NOW - 100 * DAY,
        }),
        archive: async () => {
          archiveCalled = true;
        },
        experimental_listDescendants: async () => ({}),
      },
      journal: makeJournal(),
      nowMs: () => NOW,
      protectionProvider: makeProtection(NOW - 100 * DAY),
      eventReader: {
        getEventCount: async () => 0,
        getEventCounts: async (ids) => new Map(ids.map((id) => [id, 0])),
      },
    },
    "apply",
  );
  assert.equal(archRes.status, "ok");
  assert.equal(archRes.itemsActioned, 0);
  assert.equal(archiveCalled, false);
  assert.equal(archRes.skippedReasons?.["Thread has undelivered orchestrator rescue work"], 1);
});

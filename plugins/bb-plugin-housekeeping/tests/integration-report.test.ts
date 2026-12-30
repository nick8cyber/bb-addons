import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { VISIBLE_THREAD_PROTECTED } from "../src/modules/threads-archive-idle.js";
import { SCRIPT_THREAD_DUTY } from "./fixtures/leak-samples.js";

type RpcArgs = { pluginId: string; method: string; input?: unknown; outputSchema?: { parse(value: unknown): unknown } };

const DAY = 86400000;

const daysSchema = z.number().int().min(1).max(3650).nullable();
const policyV052Schema = z
  .object({
    archiveAfterDays: daysSchema,
    coldStoreAfterDays: daysSchema.default(null),
    deleteAfterDays: daysSchema,
    deleteStorageOnArchive: z.boolean().default(false),
    deleteDevDataOnCheckoutRemoval: z.boolean().default(false),
  })
  .strict();
const policyLegacySchema = z
  .object({
    archiveAfterDays: daysSchema,
    deleteAfterDays: daysSchema,
    deleteStorageOnArchive: z.boolean().default(false),
    deleteDevDataOnCheckoutRemoval: z.boolean().default(false),
  })
  .strict();

/** Read-only `bb--storage-retention` methods with strict schema validation (0.52.0 or legacy). */
function storageRetentionResponse(args: RpcArgs, schemaMode: "0.52.0" | "legacy" = "0.52.0"): unknown {
  if (args.input !== null && args.method !== "preview" && args.method !== "configure") {
    throw new Error("BbHttpError: HTTP 400: rpc input validation failed");
  }
  const policySchema = schemaMode === "0.52.0" ? policyV052Schema : policyLegacySchema;
  switch (args.method) {
    case "state":
      return {
        policy:
          schemaMode === "0.52.0"
            ? {
                archiveAfterDays: null,
                coldStoreAfterDays: null,
                deleteAfterDays: null,
                deleteStorageOnArchive: true,
                deleteDevDataOnCheckoutRemoval: false,
              }
            : {
                archiveAfterDays: null,
                deleteAfterDays: null,
                deleteStorageOnArchive: true,
                deleteDevDataOnCheckoutRemoval: false,
              },
        lastRun: null,
      };
    case "hosts":
    case "scanAll":
      return { hosts: [{ hostId: "host-a", report: null }], entryCleanups: [] };
    case "preview":
      if (!policySchema.safeParse(args.input).success) {
        throw new Error("BbHttpError: HTTP 400: rpc input validation failed (preview)");
      }
      return { archiveCount: 0, deleteCount: 0 };
    default:
      throw new Error(`unexpected storage-retention call ${args.method}`);
  }
}

/**
 * End-to-end `bb housekeeping report` against the real server wiring. The
 * `plugins.callRpc` stub behaves like `@get-bb/plugin-sdk`: it always calls
 * `args.outputSchema.parse(...)` and rejects `automations_list` without
 * `projectId`/`targetThreadId` the way the automations plugin does (HTTP 400).
 */
test("integration: report has 0 unavailable protection data and 0 visible threads among archiveIdle candidates", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "hk-int-"));
  const previousDataDir = process.env.BB_DATA_DIR;
  process.env.BB_DATA_DIR = dataDir;

  const now = Date.now();
  const live = [
    { id: "thr-visible-root", visibility: "visible", status: "idle", updatedAt: now - 400 * DAY },
    {
      id: "thr-visible-child",
      parentThreadId: "thr-visible-root",
      visibility: "visible",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 400 * DAY,
    },
    {
      id: "thr-hidden-sub",
      parentThreadId: "thr-visible-root",
      visibility: "hidden",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 5 * DAY,
    },
  ];
  const archived = [
    {
      id: "thr-archived",
      visibility: "visible",
      status: "idle",
      archivedAt: now - 30 * DAY,
      updatedAt: now - 30 * DAY,
    },
  ];

  const calls: RpcArgs[] = [];
  const callRpc = async (args: RpcArgs) => {
    calls.push(args);
    let raw: unknown;
    if (args.pluginId === "automations" && args.method === "automations_list") {
      const input = args.input as Record<string, unknown> | null;
      if (!input || (!input.projectId && !input.targetThreadId)) {
        throw new Error("BbHttpError: HTTP 400: rpc input validation failed");
      }
      raw = [];
    } else if (args.pluginId === "automations" && args.method === "automations_overview") {
      raw = {
        automations: [
          {
            automation: {
              id: "auto-script",
              projectId: "proj-1",
              name: "duty script",
              enabled: true,
              trigger: { triggerType: "schedule", cron: "*/5 * * * *", timezone: "UTC" },
              execution: { mode: "script", script: `bb thread tell ${SCRIPT_THREAD_DUTY} ping`, timeoutMs: 1000 },
            },
            project: { id: "proj-1", name: "Project" },
          },
        ],
      };
    } else if (args.pluginId === "orchestrator" && args.method === "housekeepingProtection") {
      raw = {
        undeliveredRescueThreadIds: [],
        janitorConfigured: false,
        janitorEnabled: false,
        janitorExcludedProjectIds: [],
      };
    } else if (args.pluginId === "bb--storage-retention") {
      raw = storageRetentionResponse(args);
    } else {
      throw new Error(`plugin ${args.pluginId} is not installed`);
    }
    // Same as the SDK: a missing outputSchema is a TypeError here.
    return args.outputSchema!.parse(raw);
  };

  const listThreads = async (args?: { archived?: boolean; threadIds?: string[]; offset?: number }) => {
    if (args?.offset) return [];
    const pool = args?.archived ? archived : live;
    return args?.threadIds ? pool.filter((t) => args.threadIds!.includes(t.id)) : pool;
  };

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.deleteArchived": { ...DEFAULT_CONFIG.modules["threads.deleteArchived"], enabled: true },
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        enabled: true,
        archiveHiddenSubagents: {
          enabled: true,
          afterDays: 2,
          origins: ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
        },
      },
    },
  };

  const eventsListCalls: Array<{ threadId: string; order?: string; limit?: string }> = [];

  try {
    const host = createFakePluginHost({
      pluginId: "housekeeping",
      settings: { configJson: JSON.stringify(config) },
      sdk: {
        threads: {
          list: listThreads,
          get: async ({ threadId }: { threadId: string }) => [...live, ...archived].find((t) => t.id === threadId),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
          }),
          events: {
            list: async (args: { threadId: string; order?: string; limit?: string }) => {
              eventsListCalls.push({ threadId: args.threadId, order: args.order, limit: args.limit });
              return [{ seq: 12 }];
            },
          },
        },
        environments: { list: async () => [] },
        projects: { get: async () => ({ sources: [{ isDefault: true, path: "/tmp/repo" }] }) },
        plugins: { callRpc },
      },
    } as never);
    await plugin(host.bb);

    for (const module of ["threads.archiveIdle", "threads.deleteArchived", "report.health"]) {
      const res = await host.harness.runCli(["report", "--module", module, "--json"]);
      assert.equal(res.exitCode, 0, res.stderr);
      const [result] = JSON.parse(res.stdout) as Array<{
        module: string;
        status: string;
        error?: string;
        skippedReasons?: Record<string, number>;
      }>;
      const text = JSON.stringify(result);
      assert.equal(result.status, "ok", text);
      assert.ok(!result.error, text);
      assert.doesNotMatch(text, /Cannot read properties of undefined/, text);
      assert.doesNotMatch(text, /HTTP 400/, text);
    }

    // §10 live criterion, field by field.
    const [criterion, ...extra] = JSON.parse(
      (await host.harness.runCli(["report", "--module", "threads.archiveIdle", "--json"])).stdout,
    ) as Array<Record<string, any>>;
    assert.equal(extra.length, 0);
    assert.equal(criterion.module, "threads.archiveIdle");
    assert.equal(criterion.status, "ok");
    assert.equal(criterion.itemsExamined, live.length);
    assert.deepEqual(criterion.protection.checked, { automations: true, orchestrator: true });
    assert.deepEqual(criterion.protection.unavailable, []);
    assert.equal(criterion.candidateReport.byVisibility.visible, 0);
    assert.equal(criterion.candidateReport.byVisibility.unknown, 0);
    assert.equal(criterion.candidateReport.nonHidden, 0);
    assert.equal(criterion.candidateReport.total, 1);
    assert.deepEqual(criterion.candidateReport.preview, [
      { threadId: "thr-hidden-sub", visibility: "hidden", archivedAt: null, kind: "subagent" },
    ]);

    const storage = JSON.parse(
      (await host.harness.runCli(["report", "--module", "storage.native", "--json"])).stdout,
    ) as Array<Record<string, any>>;
    assert.equal(storage.length, 1);
    assert.equal(storage[0].status, "ok", JSON.stringify(storage[0]));
    assert.ok(!storage[0].error, JSON.stringify(storage[0]));

    const journal = await host.harness.runCli(["journal", "--module", "threads.archiveIdle", "--json"]);
    assert.equal(journal.exitCode, 0, journal.stderr);
    const archiveIdleCandidates = (JSON.parse(journal.stdout) as Array<{ targetId: string }>).map((e) => e.targetId);
    // Every report journals its candidates; only the hidden subagent ever appears.
    assert.deepEqual([...new Set(archiveIdleCandidates)], ["thr-hidden-sub"]);

    const archiveIdle = JSON.parse(
      (await host.harness.runCli(["report", "--module", "threads.archiveIdle", "--json"])).stdout,
    )[0] as { skippedReasons?: Record<string, number> };
    assert.equal(archiveIdle.skippedReasons?.[VISIBLE_THREAD_PROTECTED], 2);

    // Every RPC carried an outputSchema; the 400-prone automations_list was never used.
    assert.ok(calls.length > 0);
    assert.ok(calls.every((c) => typeof c.outputSchema?.parse === "function"));
    assert.equal(calls.filter((c) => c.method === "automations_list").length, 0);
    assert.ok(calls.some((c) => c.method === "automations_overview"));

    // Thread event counts came from sdk.threads.events.list without any bb.db file.
    assert.ok(eventsListCalls.length > 0);
    assert.ok(eventsListCalls.every((c) => c.order === "desc" && c.limit === "1"));

    // Verify preview call carried exact 0.52.0 policy input.
    const previewCall = calls.find((c) => c.pluginId === "bb--storage-retention" && c.method === "preview");
    assert.deepEqual(previewCall?.input, {
      archiveAfterDays: 30,
      coldStoreAfterDays: null,
      deleteAfterDays: 90,
    });
  } finally {
    if (previousDataDir === undefined) delete process.env.BB_DATA_DIR;
    else process.env.BB_DATA_DIR = previousDataDir;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("integration: storage.native report passes against legacy bb--storage-retention schema without coldStoreAfterDays", async () => {
  const calls: RpcArgs[] = [];
  const host = createFakePluginHost({
    pluginId: "housekeeping",
    settings: { configJson: JSON.stringify({ ...DEFAULT_CONFIG, enabled: true }) },
    sdk: {
      threads: { list: async () => [] },
      environments: { list: async () => [] },
      projects: { get: async () => ({ sources: [{ isDefault: true, path: "/tmp/repo" }] }) },
      plugins: {
        callRpc: async (args: RpcArgs) => {
          calls.push(args);
          return args.outputSchema!.parse(storageRetentionResponse(args, "legacy"));
        },
      },
    },
  } as never);
  await plugin(host.bb);

  const res = await host.harness.runCli(["report", "--module", "storage.native", "--json"]);
  assert.equal(res.exitCode, 0, res.stderr);
  const [storage] = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
  assert.equal(storage.status, "ok", JSON.stringify(storage));
  assert.equal(storage.error, undefined);
  const previewCall = calls.find((c) => c.method === "preview");
  assert.deepEqual(previewCall?.input, { archiveAfterDays: 30, deleteAfterDays: 90 });
});

import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { runStorageNative } from "../src/modules/storage-native.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

type RpcArgs = { pluginId: string; method: string; input?: unknown; outputSchema: { parse(value: unknown): unknown } };

/**
 * Two strict input/policy contracts matching real `bb--storage-retention` 0.1.0:
 * - "0.52.0": includes `coldStoreAfterDays` (`.default(null)`)
 * - "legacy": omits `coldStoreAfterDays` (passing it throws HTTP 400)
 */
const days = z.number().int().min(1).max(3650).nullable();
const policyV052 = z
  .object({
    archiveAfterDays: days,
    coldStoreAfterDays: days.default(null),
    deleteAfterDays: days,
    deleteStorageOnArchive: z.boolean().default(false),
    deleteDevDataOnCheckoutRemoval: z.boolean().default(false),
  })
  .strict();

const policyLegacy = z
  .object({
    archiveAfterDays: days,
    deleteAfterDays: days,
    deleteStorageOnArchive: z.boolean().default(false),
    deleteDevDataOnCheckoutRemoval: z.boolean().default(false),
  })
  .strict();

const host = z.object({ hostId: z.string().min(1) }).strict();

function makeInputs(schemaMode: "0.52.0" | "legacy"): Record<string, z.ZodType<unknown>> {
  const policy = schemaMode === "0.52.0" ? policyV052 : policyLegacy;
  return {
    state: z.null(),
    hosts: z.null(),
    scanAll: z.null(),
    preview: policy,
    configure: policy,
    removeOrphans: host,
    clearLargeFiles: z.object({ hostId: z.string().min(1).nullable() }).strict(),
    retryWorktreeCleanup: z.object({ hostId: z.string().min(1), includeUncommitted: z.boolean() }).strict(),
    startCleanup: z.discriminatedUnion("kind", [
      z.object({ hostId: z.string().min(1), kind: z.literal("orphans") }).strict(),
      z.object({ hostId: z.string().min(1), kind: z.literal("worktrees"), includeUncommitted: z.boolean() }).strict(),
    ]),
  };
}

function hostsPayload(ids: string[]) {
  return { hosts: ids.map((hostId) => ({ hostId, report: null, scan: {} })), entryCleanups: [] };
}

function contractStub(
  calls: RpcArgs[],
  options?: {
    schemaMode?: "0.52.0" | "legacy";
    hostIds?: string[];
    policyState?: Record<string, unknown>;
    configureResponsePolicy?: Record<string, unknown>;
    configureError?: Error;
    previewError?: Error;
  },
) {
  const schemaMode = options?.schemaMode ?? "0.52.0";
  const hostIds = options?.hostIds ?? ["host-a"];
  const inputs = makeInputs(schemaMode);
  const basePolicy: Record<string, unknown> =
    schemaMode === "0.52.0"
      ? {
          archiveAfterDays: null,
          coldStoreAfterDays: null,
          deleteAfterDays: null,
          deleteStorageOnArchive: false,
          deleteDevDataOnCheckoutRemoval: true,
          ...options?.policyState,
        }
      : {
          archiveAfterDays: null,
          deleteAfterDays: null,
          deleteStorageOnArchive: false,
          deleteDevDataOnCheckoutRemoval: true,
          ...options?.policyState,
        };

  return {
    callRpc: async (args: RpcArgs) => {
      calls.push(args);
      assert.equal(args.pluginId, "bb--storage-retention");
      const inputSchema = inputs[args.method];
      if (!inputSchema) throw new Error(`unknown method ${args.method}`);
      if (!inputSchema.safeParse(args.input).success) {
        throw new Error(`BbHttpError: HTTP 400: rpc input validation failed (${args.method})`);
      }
      let raw: unknown = null;
      if (args.method === "state") {
        raw = { policy: basePolicy, lastRun: null };
      } else if (args.method === "configure") {
        if (options?.configureError) throw options.configureError;
        const parsedInput = inputSchema.parse(args.input) as Record<string, unknown>;
        raw = { policy: options?.configureResponsePolicy ?? parsedInput, lastRun: null };
      } else if (args.method === "hosts" || args.method === "scanAll") {
        raw = hostsPayload(hostIds);
      } else if (args.method === "preview") {
        if (options?.previewError) throw options.previewError;
        raw = { archiveCount: 0, deleteCount: 0 };
      }
      return args.outputSchema.parse(raw);
    },
  };
}

function makeJournal() {
  const journal = new JournalStore(createTestDb());
  journal.init();
  return journal;
}

test("D1: BB 0.52.0 apply always zeroes all 3 auto-rules regardless of deleteStorageOnArchive and sends exact preview", async () => {
  for (const deleteStorageOnArchive of [true, false]) {
    const calls: RpcArgs[] = [];
    const cfg = {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "storage.native": {
          ...DEFAULT_CONFIG.modules["storage.native"],
          deleteStorageOnArchive,
        },
      },
    };
    const stub = contractStub(calls, {
      schemaMode: "0.52.0",
      policyState: {
        archiveAfterDays: 30,
        coldStoreAfterDays: 7,
        deleteAfterDays: 90,
        deleteStorageOnArchive: true,
        deleteDevDataOnCheckoutRemoval: true,
      },
    });

    const res = await runStorageNative(cfg, { journal: makeJournal(), pluginsApi: stub }, "apply");
    assert.equal(res.status, "ok", JSON.stringify(res));
    assert.equal(res.error, undefined);

    const configure = calls.find((c) => c.method === "configure");
    assert.ok(configure, `configure must be called when deleteStorageOnArchive=${deleteStorageOnArchive}`);
    assert.deepEqual(configure.input, {
      archiveAfterDays: null,
      coldStoreAfterDays: null,
      deleteAfterDays: null,
      deleteStorageOnArchive: true,
      deleteDevDataOnCheckoutRemoval: true,
    });

    const preview = calls.find((c) => c.method === "preview");
    assert.deepEqual(preview?.input, {
      archiveAfterDays: 30,
      coldStoreAfterDays: null,
      deleteAfterDays: 90,
    });
  }

  // Also verify deleteStorageOnArchive=false preserves false from state.policy
  const callsFalse: RpcArgs[] = [];
  const cfgFalse = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "storage.native": {
        ...DEFAULT_CONFIG.modules["storage.native"],
        deleteStorageOnArchive: false,
      },
    },
  };
  const resFalse = await runStorageNative(
    cfgFalse,
    {
      journal: makeJournal(),
      pluginsApi: contractStub(callsFalse, {
        schemaMode: "0.52.0",
        policyState: {
          archiveAfterDays: 14,
          coldStoreAfterDays: 7,
          deleteAfterDays: 60,
          deleteStorageOnArchive: false,
          deleteDevDataOnCheckoutRemoval: false,
        },
      }),
    },
    "apply",
  );
  assert.equal(resFalse.status, "ok");
  assert.deepEqual(callsFalse.find((c) => c.method === "configure")?.input, {
    archiveAfterDays: null,
    coldStoreAfterDays: null,
    deleteAfterDays: null,
    deleteStorageOnArchive: false,
    deleteDevDataOnCheckoutRemoval: false,
  });
});

test("D2: legacy build without coldStoreAfterDays omits key from both configure and preview in report and apply", async () => {
  for (const mode of ["report", "apply"] as const) {
    const calls: RpcArgs[] = [];
    const res = await runStorageNative(
      { ...DEFAULT_CONFIG, enabled: true },
      {
        journal: makeJournal(),
        pluginsApi: contractStub(calls, {
          schemaMode: "legacy",
          policyState: {
            archiveAfterDays: 30,
            deleteAfterDays: 90,
            deleteStorageOnArchive: false,
            deleteDevDataOnCheckoutRemoval: true,
          },
        }),
      },
      mode,
    );

    assert.equal(res.status, "ok", `${mode}: ${JSON.stringify(res)}`);
    assert.equal(res.error, undefined);

    const preview = calls.find((c) => c.method === "preview");
    assert.deepEqual(preview?.input, {
      archiveAfterDays: 30,
      deleteAfterDays: 90,
    });
    assert.equal("coldStoreAfterDays" in (preview?.input as Record<string, unknown>), false);

    if (mode === "apply") {
      const configure = calls.find((c) => c.method === "configure");
      assert.deepEqual(configure?.input, {
        archiveAfterDays: null,
        deleteAfterDays: null,
        deleteStorageOnArchive: true,
        deleteDevDataOnCheckoutRemoval: true,
      });
      assert.equal("coldStoreAfterDays" in (configure?.input as Record<string, unknown>), false);
    }
  }
});

test("D3: configure error or non-null rule in configure response produces status error", async () => {
  // 1) configure throws
  const resErr = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal: makeJournal(),
      pluginsApi: contractStub([], {
        schemaMode: "0.52.0",
        configureError: new Error("HTTP 500 configure failed"),
      }),
    },
    "apply",
  );
  assert.equal(resErr.status, "error");
  assert.match(resErr.error ?? "", /configure/);

  // 2) configure responds with non-null coldStoreAfterDays
  const resNonNull = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal: makeJournal(),
      pluginsApi: contractStub([], {
        schemaMode: "0.52.0",
        configureResponsePolicy: {
          archiveAfterDays: null,
          coldStoreAfterDays: 14,
          deleteAfterDays: null,
          deleteStorageOnArchive: true,
          deleteDevDataOnCheckoutRemoval: true,
        },
      }),
    },
    "apply",
  );
  assert.equal(resNonNull.status, "error");
  assert.match(resNonNull.error ?? "", /coldStoreAfterDays=14/);
});

test("D4: report mode skips configure on both schemas, matches preview contract, and surfaces HTTP 400 on preview failure", async () => {
  for (const schemaMode of ["0.52.0", "legacy"] as const) {
    const calls: RpcArgs[] = [];
    const res = await runStorageNative(
      { ...DEFAULT_CONFIG, enabled: true },
      { journal: makeJournal(), pluginsApi: contractStub(calls, { schemaMode }) },
      "report",
    );
    assert.equal(res.status, "ok", JSON.stringify(res));
    assert.equal(res.error, undefined);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["state", "hosts", "scanAll", "preview"],
    );
    assert.equal(calls.some((c) => c.method === "configure"), false);
    assert.deepEqual(
      calls.find((c) => c.method === "preview")?.input,
      schemaMode === "0.52.0"
        ? { archiveAfterDays: 30, coldStoreAfterDays: null, deleteAfterDays: 90 }
        : { archiveAfterDays: 30, deleteAfterDays: 90 },
    );
    assert.ok(calls.every((c) => typeof c.outputSchema?.parse === "function"));
  }

  // preview HTTP 400 -> status error
  const res400 = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal: makeJournal(),
      pluginsApi: contractStub([], {
        schemaMode: "0.52.0",
        previewError: new Error("BbHttpError: HTTP 400: rpc input validation failed (preview)"),
      }),
    },
    "report",
  );
  assert.equal(res400.status, "error");
  assert.match(res400.error ?? "", /preview: .*HTTP 400/);
});

test("storage.native apply: per-host cleanup uses hostId and never includes uncommitted worktrees", async () => {
  const calls: RpcArgs[] = [];
  const res = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    { journal: makeJournal(), pluginsApi: contractStub(calls, { schemaMode: "0.52.0", hostIds: ["host-a", "host-b"] }) },
    "apply",
  );

  assert.equal(res.status, "ok", JSON.stringify(res));
  assert.equal(res.skippedReasons, undefined, JSON.stringify(res.skippedReasons));
  for (const hostId of ["host-a", "host-b"]) {
    for (const method of ["removeOrphans", "clearLargeFiles", "retryWorktreeCleanup", "startCleanup"]) {
      assert.ok(
        calls.some((c) => c.method === method && (c.input as { hostId?: string }).hostId === hostId),
        `${method} for ${hostId}`,
      );
    }
  }
  for (const c of calls) {
    const input = c.input as { includeUncommitted?: boolean } | null;
    if (input && "includeUncommitted" in input) assert.equal(input.includeUncommitted, false);
  }
  assert.ok(calls.every((c) => typeof c.outputSchema?.parse === "function"));
});

test("storage.native: a rejected read-only call is surfaced in error (live criterion sees callRpc regressions)", async () => {
  const calls: RpcArgs[] = [];
  const stub = contractStub(calls);
  const res = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal: makeJournal(),
      pluginsApi: {
        callRpc: async (args) => {
          if (args.method === "scanAll") throw new Error("BbHttpError: HTTP 400: rpc input validation failed");
          return stub.callRpc(args);
        },
      },
    },
    "report",
  );
  assert.equal(res.status, "error");
  assert.match(res.error ?? "", /scanAll: .*HTTP 400/);
});

test("storage.native: unavailable plugin is skipped with error", async () => {
  const res = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal: makeJournal(),
      pluginsApi: {
        callRpc: async () => {
          throw new Error("plugin bb--storage-retention is not installed");
        },
      },
    },
    "report",
  );
  assert.equal(res.status, "skipped");
  assert.match(res.error ?? "", /unavailable or disabled/);
});

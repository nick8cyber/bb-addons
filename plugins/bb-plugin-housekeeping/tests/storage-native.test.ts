import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { runStorageNative } from "../src/modules/storage-native.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

type RpcArgs = { pluginId: string; method: string; input?: unknown; outputSchema: { parse(value: unknown): unknown } };

/**
 * Input contracts of the public `bb--storage-retention` RPC methods used by
 * the adapter (built-in plugin). The stub rejects anything else the way the
 * real plugin does ("rpc input validation failed").
 */
const days = z.number().int().min(1).max(3650).nullable();
const policy = z
  .object({
    archiveAfterDays: days,
    deleteAfterDays: days,
    deleteStorageOnArchive: z.boolean().default(false),
    deleteDevDataOnCheckoutRemoval: z.boolean().default(false),
  })
  .strict();
const host = z.object({ hostId: z.string().min(1) }).strict();
const INPUTS: Record<string, z.ZodType<unknown>> = {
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

function hostsPayload(ids: string[]) {
  return { hosts: ids.map((hostId) => ({ hostId, report: null, scan: {} })), entryCleanups: [] };
}

function contractStub(calls: RpcArgs[], hostIds = ["host-a"], policyState = { deleteDevDataOnCheckoutRemoval: true }) {
  return {
    // Like the SDK: input validated by the producer, response through outputSchema.parse.
    callRpc: async (args: RpcArgs) => {
      calls.push(args);
      assert.equal(args.pluginId, "bb--storage-retention");
      const inputSchema = INPUTS[args.method];
      if (!inputSchema) throw new Error(`unknown method ${args.method}`);
      if (!inputSchema.safeParse(args.input).success) {
        throw new Error(`BbHttpError: HTTP 400: rpc input validation failed (${args.method})`);
      }
      let raw: unknown = null;
      if (args.method === "state" || args.method === "configure") {
        raw = { policy: { archiveAfterDays: null, deleteAfterDays: null, deleteStorageOnArchive: false, ...policyState }, lastRun: null };
      } else if (args.method === "hosts" || args.method === "scanAll") {
        raw = hostsPayload(hostIds);
      } else if (args.method === "preview") {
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

test("storage.native report: read-only calls match the public contract (input null) and carry outputSchema", async () => {
  const calls: RpcArgs[] = [];
  const res = await runStorageNative({ ...DEFAULT_CONFIG, enabled: true }, { journal: makeJournal(), pluginsApi: contractStub(calls) }, "report");

  assert.equal(res.status, "ok", JSON.stringify(res));
  assert.equal(res.error, undefined);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["state", "hosts", "scanAll", "preview"],
  );
  assert.equal(calls.find((c) => c.method === "hosts")!.input, null);
  assert.equal(calls.find((c) => c.method === "scanAll")!.input, null);
  assert.ok(calls.every((c) => typeof c.outputSchema?.parse === "function"));
});

test("storage.native apply: per-host cleanup uses hostId and never includes uncommitted worktrees", async () => {
  const calls: RpcArgs[] = [];
  const res = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    { journal: makeJournal(), pluginsApi: contractStub(calls, ["host-a", "host-b"]) },
    "apply",
  );

  assert.equal(res.status, "ok", JSON.stringify(res));
  assert.equal(res.skippedReasons, undefined, JSON.stringify(res.skippedReasons));
  const configure = calls.find((c) => c.method === "configure")!;
  // Native retention rules stay "never"; the other policy flag is preserved.
  assert.deepEqual(configure.input, {
    archiveAfterDays: null,
    deleteAfterDays: null,
    deleteStorageOnArchive: true,
    deleteDevDataOnCheckoutRemoval: true,
  });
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

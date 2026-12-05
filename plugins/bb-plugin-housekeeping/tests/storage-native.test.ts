import assert from "node:assert/strict";
import test from "node:test";
import { runStorageNative } from "../src/modules/storage-native.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";

test("storage.native: every bb--storage-retention RPC call carries a Zod outputSchema", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();
  const calls: Array<{ method: string; outputSchema?: { parse(value: unknown): unknown } }> = [];

  const res = await runStorageNative(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      journal,
      pluginsApi: {
        // Like the SDK: the response always goes through outputSchema.parse.
        callRpc: async (args) => {
          calls.push(args);
          const raw = args.method === "state" ? { policy: {}, lastRun: null } : args.method === "hosts" ? [] : null;
          return args.outputSchema.parse(raw);
        },
      },
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.ok(calls.length >= 4);
  assert.ok(calls.every((c) => typeof c.outputSchema?.parse === "function"));
});

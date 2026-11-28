import type { SqliteDb } from "../src/db.js";

export function createTestDb(): SqliteDb {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(":memory:");
  } catch {
    // Pure fallback if node:sqlite is not loaded
    const journal: Array<Record<string, unknown>> = [];
    return {
      exec: () => {},
      prepare: (sql: string) => {
        if (sql.includes("INSERT INTO housekeeping_journal")) {
          return {
            run: (...params: unknown[]) => {
              journal.push({
                id: journal.length + 1,
                timestamp: params[0],
                module: params[1],
                mode: params[2],
                action: params[3],
                target_id: params[4],
                target_type: params[5],
                size_bytes: params[6],
                details: params[7],
                status: params[8],
                reason: params[9],
              });
              return { changes: 1, lastInsertRowid: journal.length };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (sql.includes("COUNT(*)")) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => ({ cnt: journal.length }),
            all: () => [{ cnt: journal.length }],
          };
        }
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [...journal].reverse(),
        };
      },
    };
  }
}

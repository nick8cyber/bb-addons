import type { JournalEntry } from "./types.js";

export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS housekeeping_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    module TEXT NOT NULL,
    mode TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    size_bytes INTEGER,
    details TEXT,
    status TEXT NOT NULL,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_journal_timestamp ON housekeeping_journal(timestamp);
  CREATE INDEX IF NOT EXISTS idx_journal_module ON housekeeping_journal(module);`,

  `CREATE TABLE IF NOT EXISTS housekeeping_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
];

export interface SqliteDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export class JournalStore {
  private db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  public init(): void {
    for (const sql of MIGRATIONS) {
      this.db.exec(sql);
    }
  }

  public record(entry: Omit<JournalEntry, "id">): void {
    const stmt = this.db.prepare(`
      INSERT INTO housekeeping_journal (
        timestamp, module, mode, action, target_id, target_type, size_bytes, details, status, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      entry.timestamp,
      entry.module,
      entry.mode,
      entry.action,
      entry.targetId,
      entry.targetType,
      entry.sizeBytes ?? null,
      entry.details ?? null,
      entry.status,
      entry.reason ?? null,
    );
  }

  public list(options?: { since?: string; module?: string; limit?: number }): JournalEntry[] {
    const limit = options?.limit ?? 100;
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (options?.since) {
      conditions.push("timestamp >= ?");
      params.push(options.since);
    }
    if (options?.module) {
      conditions.push("module = ?");
      params.push(options.module);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM housekeeping_journal ${where} ORDER BY id DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as Array<{
      id: number;
      timestamp: string;
      module: string;
      mode: string;
      action: string;
      target_id: string;
      target_type: string;
      size_bytes: number | null;
      details: string | null;
      status: string;
      reason: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      module: r.module,
      mode: r.mode as JournalEntry["mode"],
      action: r.action as JournalEntry["action"],
      targetId: r.target_id,
      targetType: r.target_type as JournalEntry["targetType"],
      sizeBytes: r.size_bytes,
      details: r.details,
      status: r.status as JournalEntry["status"],
      reason: r.reason,
    }));
  }

  public count(): number {
    const row = this.db.prepare("SELECT COUNT(*) as cnt FROM housekeeping_journal").get() as { cnt: number };
    return row?.cnt ?? 0;
  }
}

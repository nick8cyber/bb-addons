import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";

export interface ThreadEventReader {
  getEventCount(threadId: string, options?: { bypassCache?: boolean }): Promise<number>;
  getEventCounts(threadIds: string[]): Promise<Map<string, number>>;
  clearCache?(): void;
  close?(): void;
}

export class SqliteThreadEventReader implements ThreadEventReader {
  private dbPath: string;
  private db: DatabaseSync | null = null;
  private stmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private cache = new Map<string, number>();

  constructor(dbPath?: string) {
    const dataDir = process.env.BB_DATA_DIR || join(homedir(), ".bb");
    this.dbPath = dbPath || join(dataDir, "bb.db");
  }

  private ensureDb(): { db: DatabaseSync; stmt: ReturnType<DatabaseSync["prepare"]> } {
    if (!this.db || !this.stmt) {
      // Must open in read-only mode. Never write or copy bb.db (§12.2).
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.stmt = this.db.prepare(
        "SELECT MAX(sequence) as max_seq FROM events WHERE thread_id = ?",
      );
    }
    return { db: this.db, stmt: this.stmt };
  }

  public async getEventCount(threadId: string, options?: { bypassCache?: boolean }): Promise<number> {
    if (!options?.bypassCache && this.cache.has(threadId)) {
      return this.cache.get(threadId)!;
    }
    const { stmt } = this.ensureDb();
    const row = stmt.get(threadId) as { max_seq: number | null } | undefined;
    const count = row?.max_seq != null ? Number(row.max_seq) : 0;
    this.cache.set(threadId, count);
    return count;
  }

  public async getEventCounts(threadIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    let countSoFar = 0;
    for (const id of threadIds) {
      const count = await this.getEventCount(id);
      result.set(id, count);
      countSoFar++;
      if (countSoFar % 150 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return result;
  }

  public clearCache(): void {
    this.cache.clear();
  }

  public close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
      this.db = null;
      this.stmt = null;
    }
  }
}

export class MockThreadEventReader implements ThreadEventReader {
  private counts: Map<string, number>;
  public shouldFail = false;
  public queryLog: string[] = [];

  constructor(counts: Record<string, number> = {}) {
    this.counts = new Map(Object.entries(counts));
  }

  public async getEventCount(threadId: string, options?: { bypassCache?: boolean }): Promise<number> {
    this.queryLog.push(threadId);
    if (this.shouldFail) {
      throw new Error("Mock SQLite query failed (fail-closed test)");
    }
    return this.counts.get(threadId) ?? 0;
  }

  public async getEventCounts(threadIds: string[]): Promise<Map<string, number>> {
    if (this.shouldFail) {
      throw new Error("Mock SQLite query failed (fail-closed test)");
    }
    const result = new Map<string, number>();
    for (const id of threadIds) {
      result.set(id, await this.getEventCount(id));
    }
    return result;
  }

  public setEventCount(threadId: string, count: number): void {
    this.counts.set(threadId, count);
  }

  public clearCache(): void {
    // mock cache clear
  }
}

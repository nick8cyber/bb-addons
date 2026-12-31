import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { homedir } from "node:os";

// Namespace by bb instance. Never write into bb's own data directory.
export function poolFor(instance?: string) {
  if (!instance) return new Pool(undefined);
  const namespace = createHash("sha256").update(instance).digest("hex").slice(0, 24);
  return new Pool(join(homedir(), ".local", "share", "bb-voice-pools", namespace), Date.now, join(homedir(), ".config", "bb-voice-pools", namespace, "master.key"));
}

type Provider = "gemini" | "groq";
export type Outcome = "ok" | "quota" | "auth" | "network" | "error";
export function classify(code: unknown): Outcome {
  const text = String(code);
  if (/429|quota|exhaust|rate.limit|resource.limit/i.test(text)) return "quota";
  if (/401|403|unauth|auth|invalid.key|key.invalid|api.key|permission.denied/i.test(text)) return "auth";
  if (/5\d\d|timeout|network|unreachable|unavailable|connect|fetch failed/i.test(text)) return "network";
  return "error";
}

type Row = { id: string; provider: Provider; sealed: string; until: number; streak: number; };
export class Pool {
  private root: string | undefined;
  private now: () => number;
  private keyPath: string;
  private master!: Buffer;
  private lookupKey!: Buffer;
  constructor(root: string | undefined, now = Date.now, keyPath = join(root ?? ".", "master.key")) {
    this.keyPath = keyPath;
    this.root = root;
    this.now = now;
  }
  private fingerprint(secret: string) {
    return createHmac("sha256", this.lookupKey).update(secret).digest("hex");
  }
  private seal(id: string, provider: string, secret: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.master, nonce);
    cipher.setAAD(Buffer.from(id + ":" + provider));
    return Buffer.concat([nonce, cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }
  private open(row: Record<string, unknown>) {
    const bytes = Buffer.from(String(row.sealed), "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.master, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(row.id + ":" + row.provider));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
  }
  // Serialize initialization across plugin workers. Never replace a missing vault key.
  private initialize(db: DatabaseSync) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version > 2) throw Error("Unsupported key store version");
      if (version < 2 && !existsSync(this.keyPath)) {
        mkdirSync(dirname(this.keyPath), { recursive: true, mode: 0o700 });
        writeFileSync(this.keyPath, randomBytes(32), { flag: "wx", mode: 0o600, flush: true });
      }
      this.master = readFileSync(this.keyPath);
      if (this.master.length !== 32) throw Error("Invalid vault key");
      this.lookupKey = createHmac("sha256", this.master).update("voice-keys/lookup").digest();
      this.master = createHmac("sha256", this.master).update("voice-keys/encryption").digest();
      if (version === 0) {
        db.exec(`ALTER TABLE keys ADD COLUMN label TEXT NOT NULL DEFAULT '';
          ALTER TABLE keys ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE keys ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
          UPDATE keys SET priority=rowid;
          CREATE TABLE imports(source TEXT PRIMARY KEY);`);
      }
      if (version < 2) {
        db.exec(`ALTER TABLE keys RENAME COLUMN secret TO fingerprint;
          ALTER TABLE keys ADD COLUMN sealed TEXT NOT NULL DEFAULT '';
          CREATE TABLE vault (verifier TEXT NOT NULL);`);
        const update = db.prepare("UPDATE keys SET fingerprint=?,sealed=? WHERE id=?");
        for (const row of db.prepare("SELECT id,provider,fingerprint FROM keys").all()) {
          const value = String(row.fingerprint);
          update.run(this.fingerprint(value), this.seal(String(row.id), String(row.provider), value), row.id);
        }
        db.prepare("INSERT INTO vault VALUES(?)").run(this.fingerprint("vault-check"));
        // Preserve one-time imports when upgrading from a renamed local plugin.
        db.exec(`INSERT OR IGNORE INTO imports(source)
          SELECT replace(source, '-pool/', '/') FROM imports WHERE source LIKE '%-pool/%';
          PRAGMA user_version=2;`);
      }
      if (db.prepare("SELECT verifier FROM vault").get()?.verifier !== this.fingerprint("vault-check"))
        throw Error("Vault key mismatch");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  private run<T>(fn: (db: DatabaseSync) => T): T {
    if (!this.root) throw Error("Missing bb storage directory");
    const dir = join(this.root, "shared-voice-keys");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, "pool.sqlite");
    const db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS keys(
        id TEXT PRIMARY KEY,provider TEXT NOT NULL,secret TEXT NOT NULL UNIQUE,
        added INTEGER NOT NULL, until INTEGER DEFAULT 0, streak INTEGER DEFAULT 0,
        successes INTEGER DEFAULT 0, failures INTEGER DEFAULT 0,
        last TEXT DEFAULT '', checked INTEGER DEFAULT 0, probe TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS model_pauses(
        id TEXT REFERENCES keys(id) ON DELETE CASCADE,
        model TEXT NOT NULL, until INTEGER NOT NULL,
        PRIMARY KEY(id,model)
      )`);
      if (!this.master || Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 2) {
        this.initialize(db);
      } else if (db.prepare("SELECT verifier FROM vault").get()?.verifier !== this.fingerprint("vault-check")) {
        throw Error("Vault key mismatch");
      }
      return fn(db);
    } finally { db.close(); }
  }
  private exists() {
    return !!this.root && existsSync(join(this.root, "shared-voice-keys", "pool.sqlite"));
  }
  list() {
    return this.run(db => {
      const pauses = db.prepare("SELECT model,until FROM model_pauses WHERE id=? AND until>?");
      return db.prepare("SELECT id,provider,label,enabled,priority,added,until,successes,failures,last,checked,probe FROM keys ORDER BY priority,rowid")
        .all().map(row => ({ ...row, pauses: pauses.all(row.id, this.now()) }));
    });
  }
  keys(provider: Provider, model = "") {
    if (!this.exists()) return [];
    return this.run(db => {
      const rows = db.prepare("SELECT k.id,k.provider,k.sealed,enabled,max(k.until,coalesce(m.until,0)) AS until FROM keys k LEFT JOIN model_pauses m ON m.id=k.id AND m.model=? WHERE provider=? ORDER BY priority,k.rowid").all(model, provider);
      return rows.filter(r => r.enabled === 1 && Number(r.until) <= this.now()).map(r => this.open(r));
    });
  }
  remove(id: string) {
    this.run(db => db.prepare("DELETE FROM keys WHERE id=?").run(id));
  }
  migrate(source: string, provider: Provider, read: () => string) {
    if (!this.root) return;
    this.run(db => {
      db.exec("BEGIN IMMEDIATE");
      if (!db.prepare("SELECT 1 FROM imports WHERE source=?").get(source)) {
        for (const key of read().split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
          this.insert(db, provider, key, "");
        }
        db.prepare("INSERT INTO imports VALUES(?)").run(source);
      }
      db.exec("COMMIT");
    });
  }
  private insert(db: DatabaseSync, provider: Provider, secret: string, label: string) {
    const id = randomUUID();
    db.prepare(`INSERT INTO keys(id,provider,fingerprint,sealed,added,label,priority)
      SELECT ?,?,?,?,?,?,COALESCE(MAX(priority),0)+1 FROM keys WHERE true ON CONFLICT(fingerprint) DO NOTHING`).run(id, provider, this.fingerprint(secret), this.seal(id, provider, secret), this.now(), label);
    const row = db.prepare("SELECT id FROM keys WHERE fingerprint=? AND provider=?").get(this.fingerprint(secret), provider);
    if (!row) throw Error("Key already belongs to another provider");
    return { id: String(row.id), created: row.id === id };
  }
  update(id: string, change: { label: string; } | { enabled: boolean; } | { move: -1 | 1; }) {
    this.run(db => {
      db.exec("BEGIN IMMEDIATE");
      if ("label" in change) {
        db.prepare("UPDATE keys SET label=? WHERE id=?").run(change.label.trim(), id);
      } else if ("enabled" in change) {
        db.prepare("UPDATE keys SET enabled=? WHERE id=?").run(Number(change.enabled), id);
      } else {
        const rows = db.prepare("SELECT id,priority FROM keys WHERE provider=(SELECT provider FROM keys WHERE id=?) ORDER BY priority").all(id);
        const i = rows.findIndex(r => r.id === id);
        const next = rows[i + change.move];
        if (i >= 0 && next) {
          const update = db.prepare("UPDATE keys SET priority=? WHERE id=?");
          update.run(next.priority, id);
          update.run(rows[i].priority, next.id);
        }
      }
      db.exec("COMMIT");
    });
  }
  add(provider: Provider, value: string, label = "") {
    return this.save(provider, value, label).id;
  }
  save(provider: Provider, value: string, label = "") {
    const secret = value.trim();
    if (label.includes(secret) || !/^[\w.-]{16,512}$/.test(secret) || (provider === "groq") !== secret.startsWith("gsk_"))
      throw Error("Invalid service or key format");
    return this.run(db => this.insert(db, provider, secret, label.trim()));
  }
  async check(id: string, request: typeof fetch = fetch) {
    const row = this.run(db => db.prepare("SELECT * FROM keys WHERE id=? AND enabled=1").get(id)) as Row | undefined;
    if (!row) return;
    const secret = this.open(row);
    let result: Outcome = "network";
    try {
      const google = row.provider === "gemini";
      const r = await request(google ? "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1" : "https://api.groq.com/openai/v1/models", {
        headers: google ? { "x-goog-api-key": secret } : { Authorization: "Bearer " + secret },
        signal: AbortSignal.timeout(6000), redirect: "error"
      });
      result = r.ok ? "ok" : google && r.status === 400 ? "auth" : classify(r.status);
      await r.body?.cancel();
    } catch { /* Do not log request data. */ }
    this.record(secret, result, 0, id);
  }
  record(secret: string, outcome: Outcome, retryMs = 0, probeId?: string, model?: string) {
    if (!this.exists()) return;
    this.run(db => {
      db.exec("BEGIN IMMEDIATE");
      const row = db.prepare("SELECT id,streak,until,last FROM keys WHERE fingerprint=?").get(this.fingerprint(secret));
      if (row && (!probeId || probeId === row.id)) {
        const ok = outcome === "ok";
        const delay = outcome === "quota" ? 60000 : outcome === "auth" ? 900000 : outcome === "network" ? 15000 : 0;
        const wait = Math.min(86400000, Math.max(retryMs, Math.min(3600000, delay * 2 ** Math.min(8, Number(row.streak)))));
        if (model && outcome === "quota") {
          db.prepare(`INSERT INTO model_pauses VALUES(?,?,?) ON CONFLICT(id,model)
            DO UPDATE SET until=max(until,excluded.until)`).run(row.id, model, this.now() + wait);
          db.prepare("UPDATE keys SET failures=failures+1,last='quota' WHERE id=?").run(row.id);
          db.exec("COMMIT");
          return;
        }
        // A models probe does not establish that a model-specific quota was restored.
        const preserve = Number(row.until) > this.now() && (ok ? row.last === "quota" || !probeId : Number(row.until) > this.now() + wait);
        const until = preserve ? Number(row.until) : wait ? this.now() + wait : 0;
        const last = preserve ? row.last : outcome;
        db.prepare(`UPDATE keys SET until=?,streak=?,last=?,
          successes=successes+?,failures=failures+?,
          checked=coalesce(?,checked),probe=coalesce(?,probe) WHERE id=?`).run(
          until, preserve ? Number(row.streak) : ok ? 0 : Number(row.streak) + 1, last,
          !probeId && ok ? 1 : 0, !probeId && !ok ? 1 : 0, probeId ? this.now() : null, probeId ? outcome : null, row.id);
      }
      db.exec("COMMIT");
    });
  }
}


// One-time migration of this plugin’s own bb secret. An empty list stays empty after deletion.
export function migrateFile(pool: Pool, dir: string | undefined, plugin: string, field: string, provider: Provider) {
  if (!dir) return;
  pool.migrate(plugin + "/" + field, provider, () => {
    try { return readFileSync(join(dir, "plugins", plugin, "secrets", field), "utf8"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""; throw e; }
  });
}

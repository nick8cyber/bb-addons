import { it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool, classify } from "../../../shared/voice-keys.js";
const a = "synthetic-key-for-unit-test-a", b = a + "b", groq = "gsk_" + a;
const dirs: string[] = [];
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pool-")); dirs.push(dir);
  let t = 1000;
  const pool = new Pool(dir, () => t), other = new Pool(dir, () => t);
  return { pool, other, dir, advance: (ms: number) => t += ms };
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
it("persists across plugins, redacts, deduplicates, separates providers and respects deletion", () => {
  const { pool, other, dir } = setup();
  expect(pool.keys("gemini")).toEqual([]);
  const id = pool.add("gemini", a);
  expect(pool.add("gemini", a)).toBe(id);
  pool.add("groq", groq);
  expect(other.keys("gemini")).toEqual([a]);
  expect(other.keys("groq")).toEqual([groq]);
  expect(JSON.stringify(other.list())).not.toContain(a);
  expect(statSync(join(dir, "shared-voice-keys", "pool.sqlite")).mode & 0o777).toBe(0o600);
  pool.remove(id);
  expect(other.keys("gemini")).toEqual([]);
  expect(() => pool.add("groq", a)).toThrow();
});
it("quarantines across plugins, respects retry delay, ignores stale success, recovers", async () => {
  const { pool, other, advance } = setup();
  const id = pool.add("gemini", a); pool.add("gemini", b);
  pool.record(a, classify(429), 90000);
  pool.record(a, "ok");
  await other.check(id, async () => new Response("{}"));
  expect(other.keys("gemini")).toEqual([b]);
  other.record(b, classify("auth_required"));
  expect(pool.keys("gemini")).toEqual([]);
  advance(90001);
  expect(other.keys("gemini")).toEqual([a]);
  expect(pool.list()[0]).toMatchObject({ successes: 1, failures: 1, probe: "ok" });
  advance(900000);
  expect(other.keys("gemini")).toEqual([a, b]);
});
it("checks provider without leaking keys in URLs and handles failures", async () => {
  const { pool } = setup();
  for (const [provider, key] of [["gemini", a], ["groq", groq]] as const) {
    const id = pool.add(provider, key);
    let url = "";
    await pool.check(id, async (input) => { url = String(input); return new Response("", { status: 401 }); });
    expect(url).not.toContain(key);
    expect(pool.keys(provider)).toEqual([]);
    await pool.check(id, async () => new Response("{}"));
    expect(pool.keys(provider)).toEqual([key]);
  }
});
it("keeps insertion order beyond two keys", () => {
  const { pool } = setup(); for (let i = 0; i < 15; i++) pool.add("gemini", a + i);
  pool.record(a + "0", "quota"); pool.record(a + "1", "network");
  expect(pool.keys("gemini")[0]).toBe(a + "2");
});

it("imports once, preserves existing statistics and does not resurrect a deleted key", () => {
  const { pool, other } = setup();
  const id = pool.add("gemini", a, "Работа");
  pool.record(a, "ok");
  pool.migrate("voice", "gemini", () => [a, b, b].join("\n"));
  expect(pool.keys("gemini")).toEqual([a, b]);
  expect(pool.list()[0]).toMatchObject({ label: "Работа", successes: 1 });
  pool.remove(id);
  other.migrate("voice", "gemini", () => { throw Error("must not read again"); });
  expect(other.keys("gemini")).toEqual([b]);
});
it("moves within a provider, disables for all clients and renames without changing priorities", () => {
  const { pool, other } = setup();
  const first = pool.add("gemini", a);
  pool.add("groq", groq);
  const second = pool.add("gemini", b);
  pool.update(second, { move: -1 });
  pool.update(first, { label: "Работа" });
  expect(other.keys("gemini")).toEqual([b, a]);
  expect(other.keys("groq")).toEqual([groq]);
  pool.update(second, { enabled: false });
  expect(other.keys("gemini")).toEqual([a]);
  pool.update(first, { enabled: false });
  expect(other.keys("gemini")).toEqual([]);
  pool.update(second, { enabled: true });
  expect(other.keys("gemini")).toEqual([b]);
  expect(other.list().find(row => "id" in row && row.id === first)).toMatchObject({ label: "Работа", enabled: 0 });
});
it("upgrades the previous database in place without dropping existing pauses", async () => {
  const { dir, pool } = setup();
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const base = join(dir, "shared-voice-keys");
  mkdirSync(base);
  const db = new DatabaseSync(join(base, "pool.sqlite"));
  db.exec("CREATE TABLE keys(id TEXT PRIMARY KEY,provider TEXT,secret TEXT UNIQUE,added INTEGER,until INTEGER,streak INTEGER,successes INTEGER,failures INTEGER,last TEXT,checked INTEGER,probe TEXT)");
  db.prepare("INSERT INTO keys VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("unique", "gemini", a, 5, 5000, 2, 34, 3, "quota", 1, "ok");
  db.close();
  expect(pool.keys("gemini")).toEqual([]);
  expect(pool.list()[0]).toMatchObject({ label: "", enabled: 1, successes: 34, failures: 3, priority: 1, until: 5000 });
});
it("migrates only private server files once, without returning the credentials", async () => {
  const { pool, dir } = setup();
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { migrateFile } = await import("../../../shared/voice-keys.js");
  const secrets = join(dir, "plugins/voice-stt/secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "geminiKeys"), a + "\n" + b);
  writeFileSync(join(secrets, "groqApiKey"), groq);
  for (const [field, provider] of [["geminiKeys", "gemini"], ["groqApiKey", "groq"]] as const) {
    migrateFile(pool, dir, "voice-stt", field, provider);
  }
  expect(pool.keys("gemini")).toEqual([a, b]);
  expect(pool.keys("groq")).toEqual([groq]);
  expect(JSON.stringify(pool.list())).not.toContain(a);
  for (const r of pool.list()) if ("id" in r) pool.remove(String(r.id));
  migrateFile(pool, dir, "voice-stt", "geminiKeys", "gemini");
  expect(pool.keys("gemini")).toEqual([]);
});

it("encrypts migrated records, preserves order and rejects missing or substituted vault keys", async () => {
  const { dir, pool, other } = setup();
  const { mkdirSync, readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const base = join(dir, "shared-voice-keys");
  mkdirSync(base);
  const file = join(base, "pool.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE keys(id TEXT PRIMARY KEY,provider TEXT,secret TEXT UNIQUE,added INTEGER,
 until INTEGER,streak INTEGER,successes INTEGER,failures INTEGER,last TEXT,checked INTEGER,
 probe TEXT,label TEXT,enabled INTEGER,priority INTEGER);
 CREATE TABLE imports(source TEXT PRIMARY KEY);
 INSERT INTO imports VALUES('voice-stt-pool/geminiKeys');
 PRAGMA user_version=1;`);
  const insert = db.prepare("INSERT INTO keys VALUES(?,?,?,1,0,0,7,0,'ok',1,'ok',?,?,?)");
  insert.run("one", "gemini", a, "First", 1, 2);
  insert.run("two", "gemini", b, "Second", 0, 1);
  db.close();
  expect(pool.keys("gemini")).toEqual([a]);
  expect(other.list()[0]).toMatchObject({ label: "Second", enabled: 0, successes: 7 });
  other.migrate("voice-stt/geminiKeys", "gemini", () => { throw Error("already migrated"); });
  expect(pool.save("gemini", a)).toEqual({ id: "one", created: false });
  expect(readFileSync(file).includes(Buffer.from(a))).toBe(false);
  const path = join(dir, "master.key");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const key = readFileSync(path);
  unlinkSync(path);
  expect(() => new Pool(dir).keys("gemini")).toThrow();
  writeFileSync(path, Buffer.alloc(32));
  expect(() => new Pool(dir).keys("gemini")).toThrow(/mismatch/);
  writeFileSync(path, key);
  const tamper = new DatabaseSync(file);
  tamper.exec("UPDATE keys SET sealed=(SELECT sealed FROM keys WHERE id='two') WHERE id='one'");
  tamper.close();
  expect(() => new Pool(dir).keys("gemini")).toThrow();
});

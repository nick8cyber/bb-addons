import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { MIGRATIONS } from "./migrations.ts";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type Phase = "creating" | "working" | "waiting" | "closed" | "unlinked" | "orphaned";
export type Eligibility = "eligible" | "ineligible" | "unknown";

export interface Mirror {
  thread_id: string;
  project_id: string;
  team_id: string;
  issue_id: string;
  link_id: string;
  identifier: string | null;
  issue_url: string | null;
  link_origin: "auto" | "manual";
  phase: Phase;
  phase_seq: number;
  write_seq: number;
  eligibility: Eligibility;
  last_confirmed_eligibility: number;
  state_managed: number;
  last_written_state_id: string | null;
  waiting_label_on: number;
  waiting_episode: number;
  waiting_reason: "idle" | "interaction" | "failed" | null;
  last_idle_at: number | null;
  idle_turn_seq: number | null;
  failed_at: number | null;
  failed_turn_seq: number | null;
  synced_title: string | null;
  first_brief: string | null;
  inbound_since: number;
  inbound_scanned_through: number;
  bind_status: string | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  closed_reason: "archived" | "deleted" | null;
}

export type Operation = "issue.create" | "issue.update" | "comment.create" | "reaction.create" | "label.ensure";
export interface OutboxRow {
  id: number;
  thread_id: string;
  project_id: string;
  team_id: string;
  issue_id: string;
  link_id: string;
  op: Operation;
  payload_json: string;
  dedupe_key: string;
  terminal_cleanup: number;
  status: string;
  attempts: number;
}

const tables = ["mirrors", "bridge_comments", "inbound_comments", "inbound_pauses", "comment_scan",
  "outbox", "team_cache", "transitions", "kv"] as const;

export class Store {
  readonly db: Database;

  constructor(db: Database, simulation = false) {
    this.db = db;
    if (simulation) {
      this.atomic(() => {
        for (const table of tables) db.exec(`DROP TABLE IF EXISTS temp.${table}`);
        db.exec(MIGRATIONS[0].replaceAll("CREATE TABLE ", "CREATE TEMP TABLE "));
        for (const table of tables) db.exec(`INSERT INTO temp.${table} SELECT * FROM main.${table}`);
      });
    }
  }

  atomic<T>(fn: () => T): T { return this.db.transaction(fn)(); }
  one<T>(sql: string, ...args: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: unknown[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: unknown[]) { return this.db.prepare(sql).run(...args); }
  get<T>(key: string, durable = false): T | undefined {
    const row = this.one<{ value: string }>(`SELECT value FROM ${durable ? "main.kv" : "kv"} WHERE key=?`, key);
    return row && JSON.parse(row.value) as T;
  }
  set(key: string, value: unknown, durable = false) {
    this.run(`INSERT INTO ${durable ? "main.kv" : "kv"} VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, JSON.stringify(value));
  }

  mirror(id: string) { return this.one<Mirror>("SELECT * FROM mirrors WHERE thread_id=?", id); }
  mirrors() { return this.all<Mirror>("SELECT * FROM mirrors ORDER BY thread_id"); }
  waitingLabels(linkId: string) { return this.get<string[]>(`waiting_labels:${linkId}`) ?? []; }
  rememberWaitingLabel(linkId: string, labelId: string) {
    const labels = this.waitingLabels(linkId);
    if (!labels.includes(labelId)) this.set(`waiting_labels:${linkId}`, [...labels, labelId]);
  }
  clearWaitingLabels(linkId: string) {
    this.run("DELETE FROM kv WHERE key=?", `waiting_labels:${linkId}`);
  }
  save(mirror: Mirror) {
    const columns = Object.keys(mirror);
    this.run(`INSERT INTO mirrors (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
      ON CONFLICT(thread_id) DO UPDATE SET ${columns.map(key => `${key}=excluded.${key}`).join(",")}`,
    ...Object.values(mirror));
  }
  enqueue(mirror: Mirror, op: Operation, payload: object, key: string, now: number, terminal = false) {
    return this.run(`INSERT INTO outbox (thread_id,project_id,team_id,issue_id,link_id,op,payload_json,dedupe_key,
      terminal_cleanup,status,created_at,next_attempt_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
    mirror.thread_id, mirror.project_id, mirror.team_id, mirror.issue_id, mirror.link_id,
    op, JSON.stringify(payload), key, Number(terminal), now, now).changes;
  }
  supersede(link: string, condition = "1") {
    this.run(`UPDATE outbox SET status='superseded' WHERE link_id=? AND status='pending' AND (${condition})`, link);
  }
  journal(id: string, now: number, rule: string, from: Phase | null, to: Phase, actions: string[]) {
    this.run("INSERT INTO transitions(thread_id,at,rule,from_phase,to_phase,actions) VALUES(?,?,?,?,?,?)",
      id, now, rule, from, to, JSON.stringify(actions));
  }
}

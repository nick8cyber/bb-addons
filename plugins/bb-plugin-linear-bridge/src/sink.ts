import { randomUUID } from "node:crypto";
import { descriptionBlock } from "./format.ts";
import type { Issue, Team } from "./linear-client.ts";
import type { Action, StateType } from "./rules.ts";
import type { Mirror, Store } from "./store.ts";

export interface TeamResources {
  team: Team;
  waiting: string | null;
  mirror: string | null;
}
export function workflowState(team: Team, type: StateType) {
  return team.states.nodes.filter(state => state.type === type).sort((a, b) => a.position - b.position)[0]?.id;
}

export interface IssueSink {
  field(mirror: Mirror, field: Field, target: string | boolean, observed: unknown, now: number): void;
  comment(mirror: Mirror, kind: string, key: string, body: string, now: number, parentId?: string): void;
}

export type Field = "title" | "description" | "waiting" | "mirror";
export type Update =
  | { field: Field; target: string | boolean; labelName?: string }
  | { field: "state"; target: string; phaseSeq: number };

export class MirrorIssueSink implements IssueSink {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }

  field(mirror: Mirror, field: Field, target: string | boolean, observed: unknown, now: number) {
    const pending = this.store.all<{ id: number; payload_json: string; attempts: number }>(
      `SELECT id,payload_json,attempts FROM outbox WHERE link_id=? AND status='pending' AND terminal_cleanup=0
        AND op='issue.update' AND json_extract(payload_json,'$.field')=?`, mirror.link_id, field);
    if (pending.some(row => (JSON.parse(row.payload_json) as Update).target === target)) return;
    for (const row of pending) this.store.run("UPDATE outbox SET status='superseded' WHERE id=?", row.id);
    const rejected = this.store.one<{ id: number; status: string; last_error: string; payload_json: string }>(
      `SELECT id,status,last_error,payload_json FROM outbox WHERE link_id=? AND terminal_cleanup=0
        AND op='issue.update' AND json_extract(payload_json,'$.field')=? ORDER BY id DESC LIMIT 1`, mirror.link_id, field);
    if (rejected?.status === "failed" && rejected.last_error === "invalid") {
      if ((JSON.parse(rejected.payload_json) as Update).target === target) return;
      this.store.run("UPDATE outbox SET status='superseded' WHERE id=?", rejected.id);
    }
    // Inspect the current value again before applying a compensating write.
    const oldWaitingLabels = field === "waiting" && target === false && this.store.waitingLabels(mirror.link_id).length > 0;
    if (observed === target && !oldWaitingLabels && pending.every(row => !row.attempts)) return;
    this.store.enqueue(mirror, "issue.update", { field, target }, `field:${mirror.link_id}:${field}:${++mirror.write_seq}`, now);
  }

  state(mirror: Mirror, type: StateType, team: Team, now: number) {
    if (!mirror.state_managed) return false;
    const target = workflowState(team, type);
    this.store.supersede(mirror.link_id, "op='issue.update' AND json_extract(payload_json,'$.field')='state'");
    if (target) {
      this.store.enqueue(mirror, "issue.update", { field: "state", target, phaseSeq: mirror.phase_seq },
        `state:${mirror.link_id}:${type}:${mirror.phase_seq}`, now);
    }
    return !!target;
  }

  comment(mirror: Mirror, kind: string, key: string, body: string, now: number, parentId?: string) {
    const id = randomUUID();
    const insert = this.store.run(`INSERT INTO bridge_comments (comment_id,thread_id,issue_id,kind,dedupe_key,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`, id, mirror.thread_id, mirror.issue_id, kind, key, now);
    if (insert.changes) this.store.enqueue(mirror, "comment.create",
      { id, issueId: mirror.issue_id, body, parentId }, key, now);
  }

  label(mirror: Mirror, name: string, color: string, now: number, ensure = true) {
    this.store.run(`UPDATE outbox SET status='superseded' WHERE link_id=? AND op='label.ensure' AND status='pending'
      AND json_extract(payload_json,'$.color')=? AND json_extract(payload_json,'$.name')<>?`, mirror.link_id, color, name);
    if (!ensure) return;
    const latest = this.store.one<{ status: string; last_error: string }>(`SELECT status,last_error FROM outbox
      WHERE link_id=? AND op='label.ensure' AND json_extract(payload_json,'$.name')=? ORDER BY id DESC LIMIT 1`,
    mirror.link_id, name);
    if (latest?.status === "pending" || latest?.status === "failed" && latest.last_error === "invalid") return;
    this.store.enqueue(mirror, "label.ensure", { name, color }, `label:${mirror.link_id}:${JSON.stringify(name)}:${++mirror.write_seq}`, now);
  }

  unlink(mirror: Mirror, confirmed: boolean, labelName: string, now: number) {
    this.store.supersede(mirror.link_id);
    this.store.run(`UPDATE inbound_comments SET status='superseded', message_text=NULL
      WHERE link_id=? AND status='pending'`, mirror.link_id);
    if (confirmed) this.store.enqueue(mirror, "issue.update", { field: "waiting", target: false, labelName },
      `unlink-label:${mirror.link_id}:${++mirror.write_seq}`, now, true);
  }

  project(mirror: Mirror, issue: Issue, title: string, block: string | undefined, team: TeamResources, now: number) {
    this.field(mirror, "title", title, issue.title, now);
    if (block && issue.description !== undefined) this.field(mirror, "description", block, descriptionBlock(issue.description ?? ""), now);
    if (issue.labels) {
      const wantsWaiting = mirror.phase === "waiting";
      const hasWaiting = team.waiting !== null && issue.labels.nodes.some(label => label.id === team.waiting);
      if (wantsWaiting && hasWaiting) this.store.rememberWaitingLabel(mirror.link_id, team.waiting!);
      this.field(mirror, "waiting", wantsWaiting, hasWaiting, now);
      this.field(mirror, "mirror", true,
        team.mirror !== null && issue.labels.nodes.some(label => label.id === team.mirror), now);
    }
  }
}

export function lifecycleCommentKey(mirror: Mirror, action: Extract<Action, { kind: "PostComment" }>, now: number) {
  const prefix = `comment:${mirror.link_id}`;
  if (action.interaction) return `${prefix}:interaction:${action.interaction.id}`;
  if (action.type === "closed") return `${prefix}:closed:${mirror.closed_reason}:${mirror.closed_at}`;
  if (action.type === "reopened") return `${prefix}:reopened:${now}`;
  return `${prefix}:${action.type}:${mirror.waiting_episode}` + (action.type === "waiting" ? ":idle" : "");
}

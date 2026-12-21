import { randomUUID } from "node:crypto";
import { cleanStoredComment, cleanStoredDescription, cleanStoredTitle, mergeDescription } from "./format.ts";
import { LinearError } from "./linear-client.ts";
import type { Issue, LinearClient } from "./linear-client.ts";
import type { Settings } from "./settings.ts";
import type { Update } from "./sink.ts";
import type { Mirror, OutboxRow, Store } from "./store.ts";

export interface OutboxHost {
  store: Store;
  config: Settings;
  linear: LinearClient;
  now(): number;
  stopped(): boolean;
  lock<T>(id: string, run: () => Promise<T>): Promise<T>;
  admitted(row: OutboxRow, mirror: Mirror | undefined): Promise<boolean>;
  created(mirror: Mirror, issue: Issue, initialState: string, row: OutboxRow): Promise<void>;
  observe(mirror: Mirror, issue: Issue | null): void;
  label(teamId: string, name: string, priority?: boolean, refresh?: boolean): Promise<string | null>;
  rememberLabel(teamId: string, name: string, id: string): void;
  info(code: string): void;
}

export class Outbox {
  readonly host: OutboxHost;
  private running?: Promise<void>;
  private projections = new Map<string, Partial<Issue>>();
  private simulatedIssues = new Set<string>();
  constructor(host: OutboxHost) {
    this.host = host;
  }

  isSimulated(id: string) { return this.host.config.mode === "dry-run" && this.simulatedIssues.has(id); }

  async issue(id: string, priority = false): Promise<Issue | null> {
    const projected = this.projections.get(id);
    if (projected && this.isSimulated(id)) return projected as Issue;
    const remote = await this.read(() => this.host.linear.issue(id, priority));
    return remote ? { ...remote, ...projected } : null;
  }

  private async read<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (error instanceof LinearError && (error.code === "invalid" || error.code === "not-found")) {
        throw new LinearError("transient");
      }
      throw error;
    }
  }

  private finish(row: OutboxRow, status?: string) {
    const { store, now, config } = this.host;
    store.run("UPDATE outbox SET status=?, sent_at=?, last_error=NULL WHERE id=?",
      status ?? (config.mode === "dry-run" ? "dry_run" : "sent"), now(), row.id);
    if (config.mode === "dry-run" && !status) this.host.info(`[dry-run] ${row.op} ${row.issue_id}`);
  }

  drain() {
    this.running ??= this.run().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run() {
    const { store, now, linear } = this.host;
    const deferred = new Set<string>();
    for (let pass = 0; pass < 100 && !this.host.stopped(); pass++) {
      if (linear.authFailed || linear.budget.status().mode === "blocked") break;
      // A legacy queue can place creation of a required label behind the operation that uses it.
      const rows = store.all<OutboxRow>(`WITH heads AS (
        SELECT o.* FROM outbox o WHERE o.status='pending' AND o.next_attempt_at<=?
          AND NOT EXISTS (SELECT 1 FROM outbox p WHERE p.issue_id=o.issue_id AND p.status='pending' AND p.id<o.id)
      ), ready AS (
        SELECT COALESCE((SELECT p.id FROM outbox p WHERE p.issue_id=h.issue_id AND p.link_id=h.link_id
          AND p.id>h.id AND p.status='pending' AND p.op='label.ensure'
          AND json_extract(p.payload_json,'$.name')=CASE
            WHEN h.op='issue.create' AND (h.attempts=0 OR json_extract(h.payload_json,'$.resolveMirrorLabel')=1) THEN ?
            WHEN h.op='issue.update' AND json_extract(h.payload_json,'$.target')=1
              THEN CASE json_extract(h.payload_json,'$.field') WHEN 'waiting' THEN ? WHEN 'mirror' THEN ? END
          END ORDER BY p.id LIMIT 1), h.id) AS operation_id FROM heads h
      )
      SELECT o.* FROM ready JOIN outbox o ON o.id=ready.operation_id WHERE o.next_attempt_at<=? ORDER BY o.id`,
      now(), this.host.config.mirrorLabelName, this.host.config.waitingLabelName,
      this.host.config.mirrorLabelName, now()).filter(row => !deferred.has(row.issue_id));
      if (!rows.length) break;
      const first = rows[0];
      const second = rows.find(row => row.thread_id !== first.thread_id &&
        !(row.op === "label.ensure" && first.op === "label.ensure"));
      await Promise.all((second ? [first, second] : [first]).map(row => this.host.lock(row.thread_id, async () => {
        if (this.host.stopped()) return;
        const latest = store.one<OutboxRow>("SELECT * FROM outbox WHERE id=? AND status='pending'", row.id);
        if (!latest) return;
        if (!await this.attempt(latest)) deferred.add(row.issue_id);
      })));
    }
  }

  private async attempt(row: OutboxRow): Promise<boolean> {
    const { store, linear, config, now } = this.host;
    const dry = config.mode === "dry-run";
    const payload = JSON.parse(row.payload_json);
    const mirror = store.mirror(row.thread_id);
    const priority = row.op === "issue.create" || row.op === "issue.update" && payload.field === "waiting";
    if (linear.budget.status().mode === "critical" && !priority && !dry) {
      // Preserve same-issue order. Critical operations on other issues can still run.
      return false;
    }
    let mutationStarted = false;
    try {
      if (row.terminal_cleanup) {
        const newer = store.one("SELECT 1 FROM mirrors WHERE issue_id=? AND link_id<>? AND phase<>'unlinked'", row.issue_id, row.link_id);
        if (newer) { this.finish(row, "superseded"); return true; }
      } else if (!mirror || mirror.link_id !== row.link_id || ["unlinked", "orphaned"].includes(mirror.phase)) {
        this.finish(row, "superseded");
        return true;
      }
      if (!await this.host.admitted(row, mirror)) return false;
      if (!store.one("SELECT 1 FROM outbox WHERE id=? AND status='pending'", row.id)) return true;

      const creating = !row.terminal_cleanup && mirror?.phase === "creating";
      const mayNotExist = creating && (row.op === "issue.create" || row.op === "label.ensure");
      const checkTarget = !mayNotExist || !!store.one(
        "SELECT 1 FROM outbox WHERE link_id=? AND op='issue.create' AND attempts>0", row.link_id);
      let issue = checkTarget ? await this.issue(row.issue_id, priority) : null;
      if (issue && issue.id !== row.issue_id) throw new LinearError("transient");
      if (issue && issue.team.id !== row.team_id) {
        if (!row.terminal_cleanup && mirror) this.host.observe(mirror, issue);
        return false;
      }
      if (issue?.trashed || checkTarget && !mayNotExist && !issue) {
        if (!row.terminal_cleanup && mirror) this.host.observe(mirror, issue);
        this.finish(row, "superseded");
        return true;
      }

      if (row.op === "issue.create") {
        payload.title = cleanStoredTitle(payload.title, config);
        if (payload.description) payload.description = cleanStoredDescription(payload.description, config);
      } else if (row.op === "issue.update" && typeof payload.target === "string") {
        if (payload.field === "title") payload.target = cleanStoredTitle(payload.target, config);
        if (payload.field === "description") payload.target = cleanStoredDescription(payload.target, config);
      } else if (row.op === "comment.create") {
        payload.body = cleanStoredComment(payload.body, config);
      }

      switch (row.op) {
        case "issue.create": {
          if (!mirror || mirror.phase !== "creating") { this.finish(row, "superseded"); break; }
          if (!issue && (row.attempts === 0 || payload.resolveMirrorLabel)) {
            const id = await this.read(() => this.host.label(row.team_id, config.mirrorLabelName, true));
            if (!id) return false;
            payload.labelIds = [id];
            delete payload.resolveMirrorLabel;
          }
          if (dry) {
            issue = { id: row.issue_id, identifier: `DRY-${row.id}`, url: "", title: payload.title,
              description: payload.description, team: { id: row.team_id }, state: { id: payload.stateId },
              labels: { nodes: (payload.labelIds as string[]).map(id => ({ id })) } };
            this.projections.set(issue.id, issue);
            this.simulatedIssues.add(issue.id);
          } else {
            if (!issue) {
              store.run("UPDATE outbox SET attempts=attempts+1,payload_json=? WHERE id=?", JSON.stringify(payload), row.id);
              mutationStarted = true;
              try { issue = await linear.createIssue(payload); }
              catch (error) {
                if (!(error instanceof LinearError) || error.code !== "exists") throw error;
                issue = await this.issue(row.issue_id, true);
              }
            }
          }
          if (!issue || issue.id !== row.issue_id || issue.team.id !== row.team_id) throw new LinearError("transient");
          await this.host.created(mirror, issue, payload.stateId, row);
          break;
        }
        case "issue.update": {
          const success = await this.update(row, mirror, issue!, payload as Update, priority);
          if (!success) return false;
          break;
        }
        case "comment.create":
          if (!dry) {
            try { await linear.createComment(payload); }
            catch (error) {
              if (!(error instanceof LinearError) || error.code !== "exists") throw error;
            }
          }
          this.finish(row);
          break;
        case "reaction.create":
          // The remote operation has no client ID. A lost answer must not trigger a replay.
          if (row.attempts) { this.finish(row, "failed"); break; }
          if (!dry) {
            store.run("UPDATE outbox SET attempts=attempts+1 WHERE id=?", row.id);
            mutationStarted = true;
            await linear.reaction(payload.commentId);
          }
          this.finish(row);
          break;
        case "label.ensure": {
          if (![config.waitingLabelName, config.mirrorLabelName].includes(payload.name)) {
            this.finish(row, "superseded");
            break;
          }
          const labelKey = `label_uuid:${payload.name}`;
          let id = await this.read(() => this.host.label(row.team_id, payload.name, false, true));
          if (!id) {
            if (dry) id = `dry-label:${payload.color}`;
            else {
              const tentative = store.get<string>(labelKey) ?? randomUUID();
              store.set(labelKey, tentative);
              try { id = await linear.createLabel(payload.name, payload.color, tentative); }
              catch (error) {
                if (!(error instanceof LinearError) || error.code !== "exists") throw error;
                id = await this.read(() => this.host.label(row.team_id, payload.name, false, true));
              }
            }
            if (!id) throw new LinearError("transient");
            this.host.rememberLabel(row.team_id, payload.name, id);
          }
          store.atomic(() => {
            if (!dry) store.run("DELETE FROM kv WHERE key=?", labelKey);
            this.finish(row);
          });
          break;
        }
      }
      return true;
    } catch (error) {
      const code = error instanceof LinearError ? error.code : "transient";
      if (code === "auth" || code === "ratelimited" || code === "budget") {
        if (row.op === "reaction.create" && mutationStarted) store.run("UPDATE outbox SET attempts=0 WHERE id=?", row.id);
        return false;
      }
      if (code === "not-found" && mirror && row.link_id === mirror.link_id && row.op === "issue.update") {
        this.host.observe(mirror, null);
        this.finish(row, "superseded");
        return true;
      }
      const attempts = row.attempts + 1;
      const reactionAttempted = row.op === "reaction.create" && (mutationStarted || row.attempts > 0);
      const failed = code === "invalid" || code === "not-found" || reactionAttempted;
      // These counters also indicate whether a mutation may already have reached Linear.
      const beforeFirstMutation = !mutationStarted && row.attempts === 0 &&
        (row.op === "reaction.create" || row.op === "issue.create");
      store.run("UPDATE outbox SET status=?, attempts=?, next_attempt_at=?, last_error=? WHERE id=?",
        failed ? "failed" : "pending", beforeFirstMutation ? 0 : attempts,
        now() + Math.min(1800000, 30000 * 2 ** (attempts - 1)), code, row.id);
      return failed;
    }
  }

  private async update(row: OutboxRow, mirror: Mirror | undefined, issue: Issue, change: Update, priority: boolean) {
    const { store, linear, config } = this.host;
    // Lifecycle changes replace the queued state target. Open waiting transitions keep it.
    if (!row.terminal_cleanup && (!mirror || change.field === "state" &&
      (!mirror.state_managed || mirror.phase === "closed" && mirror.phase_seq !== change.phaseSeq) || change.field === "waiting" &&
      change.target !== (mirror.phase === "waiting") || mirror.phase === "closed" &&
      (change.field === "title" || change.field === "description" || change.field === "mirror"))) {
      this.finish(row, "superseded");
      return true;
    }
    const patch: Record<string, unknown> = {};
    let projection: Partial<Issue> = {};
    switch (change.field) {
      case "title":
        if (typeof change.target !== "string") throw new LinearError("invalid");
        if (issue.title !== change.target) patch.title = change.target;
        projection = { title: change.target };
        break;
      case "description": {
        if (issue.description === undefined) throw new LinearError("transient");
        if (typeof change.target !== "string") throw new LinearError("invalid");
        const description = mergeDescription(issue.description ?? "", change.target);
        if (issue.description !== description) patch.description = description;
        projection = { description };
        break;
      }
      case "state":
        if (!issue.state?.id || !mirror) throw new LinearError("transient");
        if (issue.state.id !== mirror.last_written_state_id) {
          this.host.observe(mirror, issue);
          this.finish(row, "superseded");
          return true;
        }
        if (issue.state.id !== change.target) patch.stateId = change.target;
        projection = { state: { id: change.target } };
        break;
      case "waiting":
      case "mirror": {
        const labelName = change.field === "waiting" ? config.waitingLabelName : config.mirrorLabelName;
        const label = await this.read(() => this.host.label(row.team_id, change.labelName ?? labelName, priority));
        if (!issue.labels) throw new LinearError("transient");
        if (!label && change.target) return false;
        if (change.target && label) {
          // Save before sending so a lost response followed by a rename can still be cleaned up.
          if (change.field === "waiting") store.rememberWaitingLabel(row.link_id, label);
          if (!issue.labels.nodes.some(item => item.id === label)) {
            patch.addedLabelIds = [label];
            projection = { labels: { nodes: [...issue.labels.nodes, { id: label }] } };
          }
        } else {
          const managed = change.field === "waiting" ? store.waitingLabels(row.link_id) : [];
          const removed = issue.labels.nodes.filter(item => item.id === label || managed.includes(item.id));
          if (removed.length) {
            patch.removedLabelIds = removed.map(item => item.id);
            projection = { labels: { nodes: issue.labels.nodes.filter(item => !removed.includes(item)) } };
          }
        }
        break;
      }
    }
    if (Object.keys(patch).length) {
      if (config.mode === "dry-run") this.projections.set(issue.id, { ...this.projections.get(issue.id), ...projection });
      else {
        store.run("UPDATE outbox SET attempts=attempts+1 WHERE id=?", row.id);
        await linear.updateIssue(issue.id, patch, priority);
      }
    }
    store.atomic(() => {
      if (change.field === "waiting" && !change.target) store.clearWaitingLabels(row.link_id);
      if (mirror && !row.terminal_cleanup) {
        if (change.field === "state") mirror.last_written_state_id = change.target;
        if (change.field === "waiting") mirror.waiting_label_on = Number(change.target);
        if (change.field === "title") mirror.synced_title = change.target as string;
        store.save(mirror);
      }
      this.finish(row);
    });
    return true;
  }
}

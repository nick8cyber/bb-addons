import { randomUUID } from "node:crypto";
import { cleanExcerpt, cleanStoredBrief, cleanStoredTitle, clip, descriptionBlock, formatComment, formatDescription, redactSecrets, threadLink } from "./format.ts";
import { confirmsDeletion, hasCoordinatorRole, isMirrorCandidate } from "./eligibility.ts";
import { LinearError } from "./linear-client.ts";
import type { Issue, LinearClient } from "./linear-client.ts";
import type { BbPort, Thread } from "./bb-port.ts";
import type { LinearPluginPort } from "./linear-plugin-port.ts";
import type { OrchestratorPort } from "./orchestrator-port.ts";
import { Outbox } from "./outbox.ts";
import { decide } from "./rules.ts";
import type { Action, Facts, Interaction, Rule } from "./rules.ts";
import type { Settings } from "./settings.ts";
import { lifecycleCommentKey, MirrorIssueSink, workflowState } from "./sink.ts";
import type { TeamResources } from "./sink.ts";
import type { Mirror, OutboxRow, Store } from "./store.ts";

export interface Event {
  type: "created" | "dispatched" | "active" | "idle" | "failed" | "archived" | "deleted" | "unarchived" | "parent" | "interaction";
  interaction?: Interaction;
  assistant?: string | null;
  error?: string | null;
  deletedThread?: Pick<Thread, "parentThreadId" | "projectId">;
}
export class CommandError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

const DAY = 86400000;
const ISSUE_TEAM_TTL = 5 * 60000;
export const open = (m: Mirror) => m.phase === "working" || m.phase === "waiting";
export const serviceable = (m: Mirror) => open(m) || m.phase === "closed";

interface Context {
  team?: TeamResources;
  issue?: Issue | null;
  title?: string;
  block?: string;
  assistant?: string;
  error?: string;
  link?: string;
  owner?: string;
}
interface Dependencies {
  store: Store;
  config: Settings;
  bb: BbPort;
  linear: LinearClient;
  orchestrator: OrchestratorPort;
  plugin: LinearPluginPort;
  appUrl?: string | null;
  now: () => number;
  logger: { info(message: string): void; warn(message: string): void };
  schedule?: (id: string, at: number) => void;
}

export class Bridge {
  readonly store: Store;
  readonly config: Settings;
  readonly bb: BbPort;
  readonly linear: LinearClient;
  readonly orchestrator: OrchestratorPort;
  readonly plugin: LinearPluginPort;
  readonly now: () => number;
  readonly appUrl: string;
  readonly sink: MirrorIssueSink;
  readonly outbox: Outbox;
  private deps: Dependencies;
  private queues = new Map<string, Promise<unknown>>();
  private labels = new Map<string, { id: string | null; expires: number }>();
  private idleOutput = new Map<string, { startedAt: number; text: string }>();
  private startup = new Set<string>();
  private offset = 0;
  private scanPage: Thread[] = [];
  private scanIndex = 0;
  private lastFull?: number;
  private paused = false;
  private ownerCache?: { id: string; expires: number };

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.store = deps.store;
    this.config = deps.config;
    this.bb = deps.bb;
    this.linear = deps.linear;
    this.orchestrator = deps.orchestrator;
    this.plugin = deps.plugin;
    this.now = deps.now;
    this.appUrl = deps.appUrl ?? "";
    this.sink = new MirrorIssueSink(this.store);
    this.outbox = new Outbox(this);
    if (this.config.mode !== "off") {
      if (this.store.get("mirror_since") === undefined) this.store.set("mirror_since", this.now());
      for (const mirror of this.store.mirrors()) {
        this.startup.add(mirror.thread_id);
        if (mirror.waiting_label_on && !this.store.waitingLabels(mirror.link_id).length) {
          // Older mirrors may still have the applied label ID in the workspace cache.
          const cached = this.store.one<{ waiting_label_id: string }>(
            "SELECT waiting_label_id FROM team_cache WHERE team_id=? AND waiting_label_id IS NOT NULL ORDER BY fetched_at DESC LIMIT 1",
            mirror.team_id);
          if (cached) this.store.rememberWaitingLabel(mirror.link_id, cached.waiting_label_id);
        }
      }
      this.store.run("UPDATE inbound_comments SET status='uncertain',message_text=NULL WHERE status='delivering'");
    }
  }

  stopped() { return this.paused || this.config.mode === "off"; }
  quiesce() { this.paused = true; }
  async stop() { this.quiesce(); await Promise.allSettled(this.queues.values()); }
  info(message: string) { this.deps.logger.info("linear-bridge: " + this.clean(message)); }
  warn(code: string) {
    const key = "warned:" + this.clean(code);
    const previous = this.store.get<number>(key);
    if (previous !== undefined && this.now() - previous < 3600000) return;
    this.store.set(key, this.now());
    this.deps.logger.warn("linear-bridge: " + this.clean(code));
  }
  clean(value: string) { return redactSecrets(value, this.config.apiKey); }
  cleanExcerpt(value: string) { return cleanExcerpt(value, this.config); }
  lock<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.queues.set(id, next);
    const remove = () => { if (this.queues.get(id) === next) this.queues.delete(id); };
    void next.then(remove, remove);
    return next;
  }

  async owner() {
    if (this.config.ownerUserId) return this.config.ownerUserId;
    if (this.linear.authFailed) this.ownerCache = undefined;
    if (this.ownerCache && this.ownerCache.expires > this.now()) return this.ownerCache.id;
    try {
      const viewer = await this.linear.viewer();
      this.ownerCache = { id: viewer.id, expires: this.now() + DAY };
      return viewer.id;
    } catch { this.warn("owner-unresolved"); return undefined; }
  }

  async label(teamId: string, name: string, priority = false, refresh = false) {
    const cached = this.labels.get(`${teamId}:${name}`);
    if (cached && (cached.id?.startsWith("dry-label:") || !refresh && cached.expires > this.now())) return cached.id;
    const labels = await this.linear.labels(name, priority);
    const result = labels.find(label => label.name === name && label.team?.id === teamId)
      ?? labels.find(label => label.name === name && label.team === null);
    if (result) this.rememberLabel(teamId, name, result.id);
    else this.labels.set(`${teamId}:${name}`, { id: null, expires: this.now() + 30000 });
    return result?.id ?? null;
  }

  rememberLabel(teamId: string, name: string, id: string) { this.labels.set(`${teamId}:${name}`, { id, expires: this.now() + 3600000 }); }
  clearTeamCache() {
    for (const [key, value] of this.labels) {
      if (!value.id?.startsWith("dry-label:")) this.labels.delete(key);
    }
    this.store.run("DELETE FROM team_cache");
  }
  private readTeam(key: string) {
    return this.store.one<{ states_json: string; team_id: string; fetched_at: number }>(
      "SELECT states_json,team_id,fetched_at FROM team_cache WHERE team_key=?", key);
  }
  async teamFor(projectId: string, refresh = false, priority = false): Promise<TeamResources | undefined> {
    const key = this.config.teamFor(projectId);
    if (!key) return undefined;
    const cached = this.readTeam(key);
    if (!refresh && cached && this.now() - cached.fetched_at < 3600000) {
      const team = JSON.parse(cached.states_json) as TeamResources["team"];
      return { team, waiting: await this.label(team.id, this.config.waitingLabelName, priority),
        mirror: await this.label(team.id, this.config.mirrorLabelName, priority) };
    }
    const team = await this.linear.team(key);
    if (!team) return undefined;
    const waiting = await this.label(team.id, this.config.waitingLabelName);
    const mirror = await this.label(team.id, this.config.mirrorLabelName);
    this.store.run(`INSERT INTO team_cache VALUES (?,?,?,?,?,?) ON CONFLICT(team_key) DO UPDATE SET
      team_id=excluded.team_id,states_json=excluded.states_json,waiting_label_id=excluded.waiting_label_id,
      mirror_label_id=excluded.mirror_label_id,fetched_at=excluded.fetched_at`,
    key, team.id, JSON.stringify(team), waiting, mirror, this.now());
    return { team, waiting, mirror };
  }
  async inScope(projectId: string, teamId: string, priority = false) {
    const key = this.config.teamFor(projectId);
    if (!key) return false;
    const cached = this.readTeam(key);
    if (cached && this.now() - cached.fetched_at < 3600000) return cached.team_id === teamId;
    try {
      const team = await this.linear.team(key, priority);
      if (!team) return false;
      this.store.run(`INSERT INTO team_cache VALUES (?,?,?,NULL,NULL,?)
        ON CONFLICT(team_key) DO UPDATE SET team_id=excluded.team_id,states_json=excluded.states_json,
        waiting_label_id=NULL,mirror_label_id=NULL,fetched_at=excluded.fetched_at`,
      key, team.id, JSON.stringify(team), this.now());
      return team.id === teamId;
    }
    catch { return false; }
  }

  private facts(patch?: Partial<Facts>): Facts {
    return { now: this.now(), debounce: this.config.waitingDebounceSec * 1000,
      archivedStateType: this.config.archivedStateType, ...patch };
  }

  private actionComment(mirror: Mirror, action: Extract<Action, { kind: "PostComment" }>, context: Context, now: number) {
    let title: string;
    let text = "";
    let link = "";
    if (action.interaction) {
      title = `❓ **Нужен ответ в BB**: ${this.cleanExcerpt(action.interaction.kind)}`;
      text = clip(this.cleanExcerpt(action.interaction.question), 1000);
    } else if (action.type === "closed") title = mirror.closed_reason === "deleted" ? "🗑️ Тред удалён." : "✅ Тред архивирован.";
    else if (action.type === "reopened") title = "↩️ Тред возвращён из архива.";
    else if (action.type === "failed") {
      title = "⚠️ **Тред упал**";
      text = clip(this.cleanExcerpt(context.error ?? ""), 1000);
    } else {
      title = "⏳ **Ждёт тебя**: координатор остановился без активных делегаций.";
      text = (context.assistant ?? "").split(/\r?\n/).map(line => `> ${line}`).join("\n");
      link = context.link ?? "";
    }
    this.sink.comment(mirror, action.type, lifecycleCommentKey(mirror, action, now),
      formatComment(title, text, link, this.config.commentMaxChars), now);
  }

  apply(mirror: Mirror, rule: Rule, patch: Partial<Facts> = {}, context: Context = {}): Mirror {
    const facts = this.facts(patch);
    const result = decide(mirror, rule, facts);
    const next = result.next!;
    this.store.atomic(() => {
      const before = this.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM outbox")?.count;
      if (rule === "R-10" || rule === "R-11") {
        this.store.supersede(next.link_id, `op='issue.update' AND
          (json_extract(payload_json,'$.field') IN ('title','description','mirror') OR
          json_extract(payload_json,'$.field')='waiting' AND json_extract(payload_json,'$.target')=1)`);
      }
      if (rule === "R-15" && !next.state_managed) {
        this.store.supersede(next.link_id, "op='issue.update' AND json_extract(payload_json,'$.field')='state'");
      }
      if (rule === "R-16") this.store.supersede(next.link_id);
      for (const action of result.actions) {
        switch (action.kind) {
          case "PostComment": this.actionComment(next, action, context, facts.now); break;
          case "Warn": this.warn(`${action.code}:${next.thread_id}`); break;
          case "RemoveWaitingLabel":
          case "AddWaitingLabel":
            if (rule === "R-17") break;
            if (action.kind === "AddWaitingLabel" && context.team && !context.team.waiting) {
              this.sink.label(next, this.config.waitingLabelName, "#F2994A", facts.now);
            }
            this.sink.field(next, "waiting", action.kind === "AddWaitingLabel",
              context.issue?.labels && context.team?.waiting
                ? context.issue.labels.nodes.some(label => label.id === context.team!.waiting) : undefined, facts.now);
            break;
          case "SetState": {
            if (context.team && !this.sink.state(next, action.type, context.team.team, facts.now)) {
              this.warn(`no-state:${action.type}`);
            }
            break;
          }
          case "SyncDescription":
            if (context.block) this.sink.field(next, "description", context.block, undefined, facts.now);
            break;
          case "SyncTitle":
            if (context.title) this.sink.field(next, "title", context.title, context.issue?.title, facts.now);
            break;
        }
      }
      const changed = Object.keys(next).some(key => next[key as keyof Mirror] !== mirror[key as keyof Mirror]);
      if (changed || before !== this.store.one<{ count: number }>("SELECT COUNT(*) AS count FROM outbox")?.count) {
        next.updated_at = facts.now;
        this.store.save(next);
        this.store.journal(next.thread_id, facts.now, rule, mirror.phase, next.phase, result.actions.map(action => action.kind));
      }
    });
    for (const action of result.actions) if (action.kind === "ScheduleCheck") this.deps.schedule?.(next.thread_id, action.at);
    return next;
  }

  recentIssue(mirror: Mirror) {
    const proof = this.store.get<{ linkId: string; issueId: string; teamId: string; at: number; inTeam: boolean;
      identifier?: string }>(`issue_team:${mirror.thread_id}`);
    const now = this.now();
    if (proof?.linkId === mirror.link_id && proof.issueId === mirror.issue_id &&
        proof.teamId === mirror.team_id && proof.at <= now && now - proof.at < ISSUE_TEAM_TTL) return proof;
  }

  recentIssueTeam(mirror: Mirror) { return this.recentIssue(mirror)?.inTeam; }

  rememberIssue(mirror: Mirror, issue: Pick<Issue, "id" | "team" | "identifier" | "trashed"> | null) {
    const inTeam = !!issue && !issue.trashed && issue.id === mirror.issue_id && issue.team.id === mirror.team_id;
    this.store.set(`issue_team:${mirror.thread_id}`, {
      linkId: mirror.link_id, issueId: mirror.issue_id, teamId: mirror.team_id, at: this.now(), inTeam,
      identifier: inTeam ? issue.identifier : undefined,
    });
  }

  observe(mirror: Mirror, issue: Issue | null) {
    this.rememberIssue(mirror, issue);
    if (!issue || issue.trashed) return this.apply(mirror, "R-16");
    if (issue.team.id !== mirror.team_id) return this.apply(mirror, "R-19", { role: "unknown" });
    if (issue.state?.id && mirror.last_written_state_id) return this.apply(mirror, "R-15", { stateId: issue.state.id });
    return mirror;
  }

  private async bind(mirror: Mirror, unlink = false) {
    const status = this.config.mode === "dry-run" || !this.config.bindLinearPlugin ? "skipped"
      : await this.plugin.bind(mirror.thread_id, unlink ? null : mirror.issue_id, unlink ? null : mirror.identifier);
    this.store.run("UPDATE mirrors SET bind_status=? WHERE thread_id=? AND link_id=?", status, mirror.thread_id, mirror.link_id);
    if (status.startsWith("failed:")) {
      const version = await this.plugin.version();
      const key = `warned:linear-rpc:${version}`;
      if (this.store.get(key) === undefined) {
        this.store.set(key, this.now());
        this.warn(`linear-rpc-bind:${version}`);
      }
    }
  }

  async created(mirror: Mirror, issue: Issue, initialState: string, row: OutboxRow) {
    this.store.atomic(() => {
      this.apply(mirror, "R-3", { identifier: issue.identifier, url: issue.url, stateId: initialState });
      this.store.run("UPDATE outbox SET status=?, sent_at=?, last_error=NULL WHERE id=?",
        this.config.mode === "dry-run" ? "dry_run" : "sent", this.now(), row.id);
    });
    await this.bind(this.store.mirror(mirror.thread_id)!);
    await this.inspect(mirror.thread_id).catch(() => this.warn("post-create-reconcile"));
  }

  private blank(thread: Thread, team: TeamResources, issueId: string, phase: Mirror["phase"], previous?: Mirror): Mirror {
    const now = this.now();
    return {
      thread_id: thread.id, project_id: thread.projectId, team_id: team.team.id, issue_id: issueId, link_id: randomUUID(),
      identifier: null, issue_url: null, link_origin: phase === "creating" ? "auto" : "manual", phase,
      phase_seq: (previous?.phase_seq ?? 0) + 1, write_seq: previous?.write_seq ?? 0, eligibility: "eligible",
      last_confirmed_eligibility: 1, state_managed: 1, last_written_state_id: null, waiting_label_on: 0,
      waiting_episode: previous?.waiting_episode ?? 0, waiting_reason: null, last_idle_at: null, idle_turn_seq: null,
      failed_at: null, failed_turn_seq: null, synced_title: null, first_brief: null,
      inbound_since: now, inbound_scanned_through: now, bind_status: null, created_at: now, updated_at: now,
      closed_at: null, closed_reason: null,
    };
  }

  private async brief(threadId: string) {
    const brief = await this.bb.firstBrief(threadId).catch(() => undefined);
    return typeof brief === "string" && brief.trim() ? cleanStoredBrief(brief, this.config) : brief;
  }

  private title(thread: Thread) {
    return cleanStoredTitle(thread.title || thread.titleFallback || `Тред-координатор ${thread.id.slice(0, 12)}`, this.config);
  }
  private linkText(thread: Thread) {
    return threadLink(this.clean(this.config.threadLinkBaseUrl || this.appUrl), thread.projectId, thread.id, this.title(thread));
  }
  private async block(thread: Thread, brief: string | null) {
    const [project, environment] = await Promise.all([
      this.bb.project(thread.projectId),
      thread.environmentId ? this.bb.environment(thread.environmentId) : "",
    ]);
    const safeText = (value: string) => this.clean(value).replace(/[\r\n]/g, " ");
    const excerpt = brief === null ? null : cleanStoredBrief(brief, this.config);
    return formatDescription(this.linkText(thread), this.cleanExcerpt(project).replace(/[\r\n]/g, " "), safeText(environment) || "—", excerpt,
      safeText(this.config.forwardSkipPrefix));
  }

  private async admit(thread: Pick<Thread, "id" | "projectId" | "parentThreadId">, mirror?: Mirror) {
    const role = thread.parentThreadId !== null || mirror && thread.projectId !== mirror.project_id
      ? null : await this.orchestrator.threadRole(thread.id);
    const result = role === undefined ? "unknown" : role && hasCoordinatorRole(role) ? "eligible" : "ineligible";
    if (result === "unknown" || result === "eligible" && mirror && mirror.eligibility !== "eligible") {
      this.store.set(`eligibility_retry:${thread.id}`, true);
    } else {
      this.store.run("DELETE FROM kv WHERE key=?", `eligibility_retry:${thread.id}`);
    }
    if (mirror && mirror.eligibility !== result && result !== "eligible") this.apply(mirror, "R-19", { role: result });
    return { result, role };
  }

  private restoreAdmission(id: string) {
    const mirror = this.store.mirror(id);
    if (mirror && mirror.eligibility !== "eligible") this.apply(mirror, "R-19", { role: "eligible" });
    this.store.run("DELETE FROM kv WHERE key=?", `eligibility_retry:${id}`);
  }

  private async auto(thread: Thread) {
    if (thread.archivedAt !== null || thread.deletedAt !== null || !this.config.teamFor(thread.projectId) ||
      !Number.isFinite(thread.createdAt) || thread.createdAt < this.store.get<number>("mirror_since")!) return;
    const { role } = await this.admit(thread);
    if (!role || !isMirrorCandidate(thread, role, this.config.teamFor(thread.projectId))) return;
    const brief = await this.brief(thread.id);
    const requested = this.store.get<boolean>(`dispatched:${thread.id}`);
    const status = thread.status;
    if (brief === undefined || !brief && (status !== "active" || brief === null && requested)) return;
    const team = await this.teamFor(thread.projectId);
    if (!team) return;
    const stateId = workflowState(team.team, "started");
    if (!stateId) { this.warn("no-state:started"); return; }
    const owner = this.config.assignToOwner ? await this.owner() : undefined;
    if (this.config.assignToOwner && !owner) return;
    const description = await this.block(thread, brief || null);
    const rule = status === "active" ? "R-2" : "R-1";
    const candidate = this.blank(thread, team, randomUUID(), "creating");
    const result = decide(undefined, rule, this.facts({ brief: brief || null, permitPlaceholder: status === "active", newMirror: candidate }));
    if (!result.next || this.store.mirror(thread.id)) return;
    this.store.atomic(() => {
      const mirror = result.next!;
      mirror.first_brief = brief || null;
      this.store.save(mirror);
      if (!team.mirror) this.sink.label(mirror, this.config.mirrorLabelName, "#5E6AD2", this.now());
      if (!team.waiting) this.sink.label(mirror, this.config.waitingLabelName, "#F2994A", this.now());
      this.store.enqueue(mirror, "issue.create", {
        id: mirror.issue_id, teamId: mirror.team_id, title: this.title(thread), description, stateId,
        labelIds: team.mirror ? [team.mirror] : [],
        ...(team.mirror ? {} : { resolveMirrorLabel: true }), ...(owner ? { assigneeId: owner } : {}),
      }, `create:${thread.id}`, this.now());
      this.store.journal(thread.id, this.now(), rule, null, mirror.phase, ["CreateIssue"]);
    });
  }

  async admitted(row: OutboxRow, mirror: Mirror | undefined) {
    const priority = row.op === "issue.create" || row.op === "issue.update" && JSON.parse(row.payload_json).field === "waiting";
    if (!await this.inScope(row.project_id, row.team_id, priority)) return false;
    if (row.terminal_cleanup) return true;
    return !!mirror && await this.canService(mirror, false);
  }

  private async getThread(id: string) {
    const key = `missing:${id}`;
    try {
      const thread = await this.bb.get(id);
      this.store.run("DELETE FROM kv WHERE key=?", key);
      return thread;
    } catch (error) {
      if (confirmsDeletion(error) && this.store.mirror(id)?.last_confirmed_eligibility) {
        const now = this.now();
        const previous = this.store.get<{ firstAt: number; count: number }>(key);
        this.store.set(key, { firstAt: previous?.firstAt ?? now, count: (previous?.count ?? 0) + 1 });
      } else {
        this.store.run("DELETE FROM kv WHERE key=?", key);
      }
      throw error;
    }
  }

  async canService(mirror: Mirror, refresh = true) {
    if (refresh && !await this.inScope(mirror.project_id, mirror.team_id)) return false;
    const deleted = mirror.closed_reason === "deleted" || !!this.store.get(`deleted:${mirror.link_id}`);
    let thread: Thread;
    try {
      thread = await this.getThread(mirror.thread_id);
    } catch {
      if (!deleted || !mirror.last_confirmed_eligibility) return false;
      if (mirror.eligibility === "eligible" &&
        (mirror.phase === "creating" || mirror.phase === "closed" && mirror.closed_reason === "deleted")) return true;
      await this.inspect(mirror.thread_id).catch(() => undefined);
      return false;
    }
    const { result } = await this.admit(thread, mirror);
    if (result !== "eligible") return false;
    const lifecycleChanged = !deleted && (thread.deletedAt !== null || mirror.phase !== "creating" &&
      (thread.archivedAt !== null) !== (mirror.phase === "closed"));
    if (mirror.eligibility !== "eligible" || lifecycleChanged) {
      // An unreadable snapshot keeps the queue paused without delaying the next check.
      await this.inspect(mirror.thread_id).catch(() => undefined);
      return false;
    }
    return true;
  }

  async inspect(id: string, event?: Event, refresh = false, batch?: ReadonlyMap<string, Issue>) {
    if (this.stopped()) return;
    if (event?.type === "dispatched") this.store.set(`dispatched:${id}`, true);
    let mirror = this.store.mirror(id);
    if (mirror && (["unlinked", "orphaned"].includes(mirror.phase) ||
      !await this.inScope(mirror.project_id, mirror.team_id))) return;
    const deletedKey = mirror && `deleted:${mirror.link_id}`;
    let thread: Thread | undefined;
    let deleted = event?.type === "deleted" || mirror?.closed_reason === "deleted" ||
      !!(deletedKey && this.store.get(deletedKey));
    const deletedThread = event?.deletedThread;
    if (!deletedThread) {
      try {
        thread = await this.getThread(id);
        deleted ||= thread.deletedAt !== null;
      } catch (error) {
        if (!deleted) {
          if (!mirror?.last_confirmed_eligibility || !confirmsDeletion(error)) {
            if (mirror?.eligibility === "eligible") this.apply(mirror, "R-19", { role: "unknown" });
            return;
          }
          const missing = this.store.get<{ firstAt: number; count: number }>(`missing:${id}`);
          deleted = !!missing && missing.count >= 2 && this.now() - missing.firstAt >= 60000;
          if (!deleted) return;
        }
      }
    }
    if (!mirror) {
      if (thread && !deleted) await this.auto(thread);
      return;
    }
    const available = deletedThread ? { id, ...deletedThread } : thread;
    if (available) {
      const { result } = await this.admit(available, mirror);
      if (result !== "eligible") return;
      mirror = this.store.mirror(id)!;
    } else if (!mirror.last_confirmed_eligibility) return;
    if (deleted) this.store.set(deletedKey!, true);

    const team = await this.teamFor(mirror.project_id);
    if (!team) return;
    let issue: Issue | null;
    if (mirror.phase === "creating") {
      const row = this.store.one<OutboxRow>("SELECT * FROM outbox WHERE link_id=? AND op='issue.create' AND attempts>0", mirror.link_id);
      if (row) {
        issue = await this.outbox.issue(mirror.issue_id, true);
        if (issue && !issue.trashed && issue.team.id === mirror.team_id) {
          this.restoreAdmission(id);
          await this.created(this.store.mirror(id)!, issue, JSON.parse(row.payload_json).stateId, row);
          return;
        }
        if (issue) {
          this.observe(mirror, issue);
          return;
        }
      }
      const turn = thread && thread.status === "idle" ? await this.bb.latestTurn(id).catch(() => undefined) : undefined;
      const next = deleted || thread?.archivedAt !== null ? mirror : this.apply(mirror, "R-4",
        { status: thread?.status, turn, newIdle: mirror.last_idle_at === null || !!turn && turn.seq !== mirror.idle_turn_seq });
      this.store.atomic(() => {
        this.sink.label(next, this.config.mirrorLabelName, "#5E6AD2", this.now(), !team.mirror);
        this.sink.label(next, this.config.waitingLabelName, "#F2994A", this.now(), !team.waiting);
        this.store.save(next);
      });
      this.restoreAdmission(id);
      return;
    }
    issue = batch?.get(mirror.issue_id) ?? await this.outbox.issue(mirror.issue_id);
    mirror = this.observe(mirror, issue);
    if (!issue || !serviceable(mirror) || issue.team.id !== mirror.team_id) return;
    const context: Context = { team, issue };
    if (deleted || thread?.archivedAt !== null) this.idleOutput.delete(id);
    if (deleted) {
      if (mirror.eligibility !== "eligible") mirror = this.apply(mirror, "R-19", { role: "eligible" });
      this.apply(mirror, "R-11", {}, context);
      this.store.run("DELETE FROM kv WHERE key=?", deletedKey);
      return;
    }
    if (!thread) return;
    if (thread.archivedAt !== null) {
      this.apply(mirror, "R-10", {}, context);
      this.restoreAdmission(id);
      return;
    }
    if (mirror.phase === "closed") mirror = this.apply(mirror, "R-12", {}, context);
    const restarting = this.startup.delete(id);
    const status = thread.status;
    const [pending, turn] = await Promise.all([
      this.bb.interactions(id).catch(() => undefined),
      status === "idle" || status === "error" ? this.bb.latestTurn(id).catch(() => undefined) : undefined,
    ]);
    const requests = pending?.length ? "open" : pending ? "empty" : "unknown";
    const priorIdleAt = mirror.last_idle_at;
    const newIdle = mirror.last_idle_at === null || !!turn && turn.seq !== mirror.idle_turn_seq ||
      restarting && mirror.phase === "working" && !turn;
    const patch = { requests, status, turn, newIdle } as const;

    if (status === "active") {
      this.idleOutput.delete(id);
      mirror = this.apply(mirror, "R-5a", patch);
    }
    if (pending?.length) {
      for (const question of pending) mirror = this.apply(mirror, "R-8", { ...patch, interaction: question }, context);
    } else if (requests === "unknown" && event?.interaction) {
      mirror = this.apply(mirror, "R-8", { ...patch, interaction: event.interaction }, context);
    } else if (requests === "empty" || mirror.waiting_reason !== "interaction") {
      if (mirror.waiting_reason === "interaction") mirror = this.apply(mirror, "R-8a", patch, context);
      if (status === "active" && mirror.phase === "waiting") mirror = this.apply(mirror, "R-5", patch, context);
      if (status === "error") mirror = this.apply(mirror, "R-9", { ...patch, failedAt: turn?.success === false ? turn.at : undefined },
        { ...context, error: event?.error ?? turn?.error });
      if (status === "idle") {
        const activeWork = await this.orchestrator.work(id);
        if (activeWork === undefined) this.warn("orchestrator-cli");
        if (mirror.phase === "waiting") mirror = this.apply(mirror, "R-7a", { ...patch, activeWork }, context);
        if (mirror.phase === "working") {
          if (mirror.last_idle_at === null || !!turn && turn.seq !== mirror.idle_turn_seq ||
            restarting && newIdle && mirror.last_idle_at === priorIdleAt) {
            mirror = this.apply(mirror, "R-6", { ...patch, newIdle: true });
          }
          if (event?.assistant && mirror.last_idle_at !== null) {
            this.idleOutput.set(id, { startedAt: mirror.last_idle_at, text: clip(this.cleanExcerpt(event.assistant), this.config.commentMaxChars) });
          }
          if (requests === "empty" && activeWork === 0 && mirror.last_idle_at !== null &&
            this.now() - mirror.last_idle_at >= this.config.waitingDebounceSec * 1000) {
            const cached = this.idleOutput.get(id);
            const assistant = cached && cached.startedAt === mirror.last_idle_at
              ? cached.text : this.cleanExcerpt(await this.bb.output(id).catch(() => ""));
            this.idleOutput.delete(id);
            mirror = this.apply(mirror, "R-7", { ...patch, activeWork }, { ...context, assistant, link: this.linkText(thread) });
          }
        }
      }
    }
    const title = this.title(thread);
    // A manually linked issue keeps its description until the operator explicitly opts in.
    const managedDescription = mirror.link_origin === "auto" || refresh || !!descriptionBlock(issue.description ?? "");
    const brief = managedDescription && mirror.first_brief === null ? await this.brief(id) : undefined;
    const block = managedDescription && (mirror.first_brief !== null || brief !== undefined)
      ? await this.block(thread, brief || mirror.first_brief).catch(() => undefined) : undefined;
    if (brief && block && mirror.first_brief === null) mirror = this.apply(mirror, "R-2a", { brief }, { ...context, block });
    if (issue.title !== title) mirror = this.apply(mirror, "R-13", { title }, { ...context, title });
    this.store.atomic(() => {
      if (!team.waiting && mirror.phase === "waiting") this.sink.label(mirror, this.config.waitingLabelName, "#F2994A", this.now());
      if (!team.mirror) this.sink.label(mirror, this.config.mirrorLabelName, "#5E6AD2", this.now());
      this.sink.project(mirror, issue!, title, block, team, this.now());
      this.store.save(mirror);
    });
    if (requests !== "unknown") this.restoreAdmission(id);
  }

  event(id: string, event: Event) { return this.lock(id, () => this.inspect(id, event)); }

  async reconcile(only?: string, refresh = false) {
    if (this.stopped()) return;
    if (only) { await this.lock(only, () => this.inspect(only, undefined, refresh)); return; }
    const mirrors = this.store.mirrors().filter(mirror => mirror.phase === "creating" || serviceable(mirror));
    for (let index = 0; index < mirrors.length; index += 50) {
      if (this.stopped()) return;
      const group = mirrors.slice(index, index + 50);
      const ids = group.filter(m => serviceable(m) && this.config.teamFor(m.project_id)).map(m => m.issue_id);
      let batch: Map<string, Issue> | undefined;
      if (ids.length > 1 && this.config.mode === "live") {
        try {
          const snapshots = await this.linear.issues(ids);
          batch = new Map(snapshots.map(issue => [issue.id, issue]));
        } catch { this.warn("reconcile-batch"); }
      }
      for (const mirror of group) {
        if (this.stopped()) return;
        await this.lock(mirror.thread_id, () => this.inspect(mirror.thread_id, undefined, refresh, batch))
          .catch(() => this.warn("reconcile-mirror"));
      }
    }
    const retries = this.store.all<{ key: string }>("SELECT key FROM kv WHERE key LIKE 'eligibility_retry:%' ORDER BY key LIMIT 20");
    for (const { key } of retries) {
      const id = key.slice("eligibility_retry:".length);
      if (!this.store.mirror(id)) await this.lock(id, () => this.inspect(id)).catch(() => this.warn("reconcile-eligibility"));
    }
    const full = this.lastFull === undefined || this.now() - this.lastFull >= 7 * DAY;
    let candidates = 0;
    for (let pages = 0; pages < 5 && candidates < 20 && !this.stopped(); pages++) {
      if (this.scanIndex === this.scanPage.length) {
        this.scanPage = await this.bb.list(this.offset, 50);
        this.scanIndex = 0;
        if (!this.scanPage.length) {
          this.offset = 0;
          if (full) this.lastFull = this.now();
          break;
        }
      }
      while (this.scanIndex < this.scanPage.length && candidates < 20 && !this.stopped()) {
        const thread = this.scanPage[this.scanIndex++];
        this.offset++;
        if (this.store.mirror(thread.id) || !this.config.teamFor(thread.projectId) ||
          thread.createdAt < this.store.get<number>("mirror_since")! ||
          !full && thread.updatedAt < this.now() - 7 * DAY) continue;
        candidates++;
        await this.lock(thread.id, () => this.inspect(thread.id)).catch(() => this.warn("reconcile-candidate"));
      }
    }
    if ((this.store.get<number>("last_prune") ?? 0) <= this.now() - DAY) {
      this.store.run("DELETE FROM transitions WHERE at<?", this.now() - 30 * DAY);
      this.store.run("DELETE FROM outbox WHERE status IN ('sent','superseded','dry_run') AND created_at<?", this.now() - 14 * DAY);
      this.store.set("last_prune", this.now());
    }
  }

  async link(threadId: string, identifier: string, force: boolean, takeState: boolean) {
    return this.lock(threadId, async () => {
      const thread = await this.getThread(threadId).catch(error => {
        throw new CommandError(confirmsDeletion(error) ? "not-found" : "eligibility-unknown");
      });
      const scope = this.config.teamFor(thread.projectId);
      if (!scope) throw new CommandError("project-out-of-scope");
      const prior = this.store.mirror(threadId);
      const { role } = await this.admit(thread, prior);
      if (role === undefined) throw new CommandError("eligibility-unknown");
      if (!role || !isMirrorCandidate(thread, role, scope)) throw new CommandError("not-coordinator");
      const team = await this.teamFor(thread.projectId);
      const issue = await this.outbox.issue(identifier);
      if (!issue || issue.trashed) throw new CommandError("not-found");
      if (!team || issue.team.id !== team.team.id) throw new CommandError("team-mismatch");
      if (!issue.state?.id) throw new CommandError("linear-incomplete");
      const taken = () => this.store.one("SELECT 1 FROM mirrors WHERE issue_id=? AND thread_id<>? AND phase<>'unlinked'", issue.id, threadId);
      if (taken()) throw new CommandError("issue-taken");
      if (prior?.issue_id === issue.id && !["unlinked", "orphaned"].includes(prior.phase)) {
        if (takeState) this.store.atomic(() => {
          this.store.supersede(prior.link_id, "op='issue.update' AND json_extract(payload_json,'$.field')='state'");
          this.store.run("UPDATE mirrors SET state_managed=1,last_written_state_id=? WHERE link_id=?", issue.state!.id, prior.link_id);
        });
        return this.store.mirror(threadId)!;
      }
      if (prior && !["unlinked", "orphaned"].includes(prior.phase) && !force) throw new CommandError("already-linked");
      const mirror = this.store.atomic(() => {
        if (taken()) throw new CommandError("issue-taken");
        if (prior && prior.phase !== "unlinked") this.unlinkLocal(prior);
        const previous = this.store.mirror(threadId);
        const next = this.blank(thread, team, issue.id, "working", previous);
        next.identifier = issue.identifier;
        next.issue_url = issue.url;
        next.synced_title = issue.title;
        next.last_written_state_id = issue.state!.id;
        const result = decide(previous, "R-18", this.facts({ newMirror: next }));
        this.store.save(result.next!);
        this.store.journal(threadId, this.now(), "R-18", previous?.phase ?? null, next.phase, ["Bind"]);
        return next;
      });
      await this.bind(mirror);
      await this.inspect(threadId).catch(() => this.warn("post-link-reconcile"));
      return this.store.mirror(threadId)!;
    });
  }

  private unlinkLocal(mirror: Mirror) {
    const next = decide(mirror, "R-17", this.facts()).next!;
    const sent = this.store.one("SELECT 1 FROM outbox WHERE link_id=? AND op='issue.create' AND attempts>0", mirror.link_id);
    this.sink.unlink(next, !!mirror.identifier || !!sent, this.config.waitingLabelName, this.now());
    this.store.save(next);
    this.store.journal(next.thread_id, this.now(), "R-17", mirror.phase, next.phase, ["SupersedePending", "RemoveWaitingLabel", "Unbind"]);
    return next;
  }

  unlink(id: string) {
    return this.lock(id, async () => {
      const mirror = this.store.mirror(id);
      if (!mirror) throw new CommandError("not-found");
      if (mirror.phase === "unlinked") return mirror;
      const next = this.store.atomic(() => this.unlinkLocal(mirror));
      await this.bind(next, true);
      return this.store.mirror(id)!;
    });
  }
}

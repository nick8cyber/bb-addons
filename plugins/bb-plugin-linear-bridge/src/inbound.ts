import { clip, formatComment } from "./format.ts";
import { LinearError } from "./linear-client.ts";
import type { Comment } from "./linear-client.ts";
import { open, serviceable } from "./reconcile.ts";
import type { Bridge } from "./reconcile.ts";
import { decide } from "./rules.ts";
import type { Mirror } from "./store.ts";

type Status = "pending" | "delivering" | "delivered" | "uncertain" | "dry_run" | "skipped_own" | "skipped_author" |
  "skipped_prefix" | "skipped_old" | "paused" | "rejected_closed" | "superseded" | "failed";
interface Pending {
  comment_id: string;
  issue_id: string;
  thread_id: string;
  link_id: string;
  author_id: string | null;
  message_text: string | null;
  created_at: number;
  attempts: number;
}
interface Member { threadId: string; linkId: string; issueId: string; lowerAt: number }
interface Scan { id: 1; members_json: string; lower_at: number; upper_at: number; after_cursor: string | null }

export interface InboundSource {
  poll(): Promise<void>;
}

export class CommentPoller implements InboundSource {
  readonly bridge: Bridge;
  constructor(bridge: Bridge) { this.bridge = bridge; }

  private eligible(mirror: Mirror) {
    return serviceable(mirror) && mirror.identifier && !this.bridge.outbox.isSimulated(mirror.issue_id) &&
      (open(mirror) || mirror.closed_at !== null && this.bridge.now() - mirror.closed_at < 72 * 3600000);
  }

  private async refreshIssueTeams(mirrors: Mirror[]) {
    const stale: Mirror[] = [];
    for (const candidate of mirrors) {
      if (this.bridge.recentIssueTeam(candidate) !== undefined) continue;
      await this.bridge.lock(candidate.thread_id, async () => {
        const current = this.bridge.store.mirror(candidate.thread_id);
        if (current?.link_id === candidate.link_id && this.eligible(current) &&
            await this.bridge.canService(current)) stale.push(current);
      });
    }
    if (!stale.length) return;
    const issues = new Map((await this.bridge.linear.issues(stale.map(mirror => mirror.issue_id)))
      .map(issue => [issue.id, issue]));
    for (const candidate of stale) await this.bridge.lock(candidate.thread_id, async () => {
      const current = this.bridge.store.mirror(candidate.thread_id);
      if (current?.link_id === candidate.link_id && this.eligible(current)) {
        this.bridge.observe(current, issues.get(current.issue_id) ?? null);
      }
    });
  }

  private async deliveryIdentifier(mirror: Mirror): Promise<string | false> {
    const { linear } = this.bridge;
    const recentIdentifier = () => {
      const proof = this.bridge.recentIssue(mirror);
      return proof?.inTeam ? proof.identifier || false : false;
    };
    const budget = linear.budget.status().mode;
    if (linear.authFailed) return false;
    if (budget === "critical" || budget === "blocked") return recentIdentifier();
    try {
      const issue = await this.bridge.outbox.issue(mirror.issue_id);
      this.bridge.observe(mirror, issue);
      return recentIdentifier();
    } catch (error) {
      if (error instanceof LinearError && (error.code === "budget" || error.code === "ratelimited")) {
        return recentIdentifier();
      }
      this.bridge.warn("linear-issue-poll");
    }
    return false;
  }

  private own(commentId: string) {
    return !!this.bridge.store.one("SELECT 1 FROM bridge_comments WHERE comment_id=?", commentId);
  }
  private paused(link: string, created: number) {
    const { store, now } = this.bridge;
    return !!store.one(`SELECT 1 FROM inbound_pauses WHERE link_id=? AND
      ((started_at<=? AND ended_at>?) OR (started_at<=? AND ended_at>?))`, link, now(), now(), created, created);
  }

  resume(threadId: string) {
    const { store, now } = this.bridge;
    const mirror = store.mirror(threadId);
    if (mirror) store.run("UPDATE inbound_pauses SET ended_at=? WHERE link_id=? AND started_at<=? AND ended_at>?",
      now(), mirror.link_id, now(), now());
  }

  async poll() {
    const { store, linear, now } = this.bridge;
    if (this.bridge.stopped()) return;
    const budget = linear.budget.status().mode;
    if (budget === "critical" || budget === "blocked") return;
    const owner = await this.bridge.owner();
    if (!owner) return;
    let scan = store.one<Scan>("SELECT * FROM comment_scan");
    const members: Member[] = scan ? JSON.parse(scan.members_json) : [];
    try {
      if (scan) {
        const current = members.flatMap(member => {
          const mirror = store.mirror(member.threadId);
          return mirror?.link_id === member.linkId && this.eligible(mirror) ? [mirror] : [];
        });
        await this.refreshIssueTeams(current);
      }
    } catch { this.bridge.warn("linear-issue-poll"); return; }
    if (!scan) {
      const mirrors = store.mirrors().filter(mirror => this.eligible(mirror))
        .sort((a, b) => a.inbound_scanned_through - b.inbound_scanned_through || a.thread_id.localeCompare(b.thread_id));
      for (let offset = 0; offset < mirrors.length && members.length < 50; offset += 50) {
        const group = mirrors.slice(offset, offset + 50);
        try { await this.refreshIssueTeams(group); }
        catch { this.bridge.warn("linear-issue-poll"); return; }
        for (const candidate of group) {
          const allowed = await this.bridge.lock(candidate.thread_id, async () => {
            const mirror = store.mirror(candidate.thread_id);
            return mirror?.link_id === candidate.link_id && this.eligible(mirror) &&
              this.bridge.recentIssueTeam(mirror) === true && await this.bridge.canService(mirror);
          });
          if (!allowed) continue;
          members.push({ threadId: candidate.thread_id, linkId: candidate.link_id, issueId: candidate.issue_id,
            lowerAt: Math.max(candidate.inbound_since, candidate.inbound_scanned_through - 120000) });
          if (members.length === 50) break;
        }
      }
      if (!members.length) return;
      scan = { id: 1, members_json: JSON.stringify(members), lower_at: Math.min(...members.map(member => member.lowerAt)),
        upper_at: now(), after_cursor: null };
      store.run("INSERT INTO comment_scan VALUES (?,?,?,?,?)",
        scan.id, scan.members_json, scan.lower_at, scan.upper_at, scan.after_cursor);
    }

    const admitted = async () => {
      for (const member of members) {
        const allowed = await this.bridge.lock(member.threadId, async () => {
          const mirror = store.mirror(member.threadId);
          if (!mirror || mirror.link_id !== member.linkId || !this.eligible(mirror) ||
            !await this.bridge.canService(mirror)) return false;
          return this.bridge.recentIssueTeam(mirror);
        });
        if (allowed !== true) {
          if (allowed === false) store.run("DELETE FROM comment_scan");
          return false;
        }
      }
      return true;
    };
    const ids = members.map(member => member.issueId);
    const byIssue = new Map(members.map(member => [member.issueId, member]));
    const currentScan = scan;
    for (let count = 0; count < 5 && !this.bridge.stopped(); count++) {
      if (!await admitted()) return;
      let page;
      try { page = await linear.comments(ids, currentScan.lower_at, currentScan.upper_at, currentScan.after_cursor); }
      catch (error) {
        if (currentScan.after_cursor && error instanceof LinearError && error.code === "invalid") {
          store.run("UPDATE comment_scan SET after_cursor=NULL WHERE id=1");
        }
        break;
      }
      if (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || page.pageInfo.endCursor === currentScan.after_cursor)) break;
      if (!await admitted()) return;
      const unavailable = store.atomic(() => {
        // The comment page can be newer than the batched issue check. Restart the scan
        // without moving its watermarks if Linear returns a changed team or a trashed issue.
        let invalidTeam = false;
        for (const comment of page.nodes) {
          const member = byIssue.get(comment.issue.id);
          const mirror = member && store.mirror(member.threadId);
          if (!member || mirror?.link_id !== member.linkId) continue;
          if (!comment.issue.trashed && comment.issue.team.id === mirror.team_id) continue;
          this.bridge.rememberIssue(mirror, comment.issue);
          invalidTeam = true;
        }
        if (invalidTeam) {
          store.run("DELETE FROM comment_scan");
          return true;
        }
        const observed = new Set<string>();
        for (const comment of page.nodes) {
          const member = byIssue.get(comment.issue.id);
          const mirror = member && store.mirror(member.threadId);
          if (!member || mirror?.link_id !== member.linkId) continue;
          if (!observed.has(comment.issue.id)) {
            this.bridge.rememberIssue(mirror, comment.issue);
            observed.add(comment.issue.id);
          }
          this.record(comment, mirror, owner, member, currentScan.upper_at);
        }
        if (page.pageInfo.hasNextPage) {
          currentScan.after_cursor = page.pageInfo.endCursor;
          store.run("UPDATE comment_scan SET after_cursor=? WHERE id=1", currentScan.after_cursor);
        } else {
          for (const member of members) {
            store.run("UPDATE mirrors SET inbound_scanned_through=MAX(inbound_scanned_through,?) WHERE link_id=?",
              currentScan.upper_at, member.linkId);
          }
          store.run("DELETE FROM comment_scan");
        }
        return false;
      });
      if (unavailable || !page.pageInfo.hasNextPage) break;
    }
  }

  private record(comment: Comment, mirror: Mirror, owner: string, member: Member, upper: number) {
    const { store, config, now } = this.bridge;
    const created = Date.parse(comment.createdAt);
    if (!Number.isFinite(created) || created > upper) return;
    let status: Status = "pending";
    if (this.own(comment.id)) status = "skipped_own";
    else if (comment.user?.id !== owner || comment.botActor !== null || comment.externalUser !== null) status = "skipped_author";
    else if (created <= member.lowerAt) status = "skipped_old";
    else if (config.forwardSkipPrefix && comment.body.trim().startsWith(config.forwardSkipPrefix)) status = "skipped_prefix";
    else if (this.paused(member.linkId, created)) status = "paused";
    const parent = comment.parent && this.own(comment.parent.id)
      ? `\n(ответ на: «${clip(this.bridge.clean(comment.parent.body), 200, "…", false)}»)` : "";
    const message = status === "pending"
      ? `[linear ${comment.issue.identifier}] Комментарий владельца в Linear:${parent}\n\n${comment.body}` : null;
    store.run(`INSERT INTO inbound_comments
      (comment_id,issue_id,thread_id,link_id,author_id,created_at,message_text,status,seen_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(comment_id) DO NOTHING`,
    comment.id, member.issueId, mirror.thread_id, member.linkId, comment.user?.id ?? null, created, message, status, now());
  }

  private finish(row: Pending, status: Status, error: string | null = null) {
    const { store, now } = this.bridge;
    store.run(`UPDATE inbound_comments SET status=?,message_text=NULL,last_error=?,delivered_at=? WHERE comment_id=?`,
      status, error, status === "delivered" || status === "dry_run" ? now() : null, row.comment_id);
  }

  private notice(mirror: Mirror, key: string, text: string, parentId?: string) {
    const { sink, config, now } = this.bridge;
    sink.comment(mirror, "notice", key, formatComment(text, "", "", config.commentMaxChars), now(), parentId);
  }

  async deliver() {
    const { store, now } = this.bridge;
    if (this.bridge.stopped()) return;
    const owner = await this.bridge.owner();
    if (!owner) return;
    const queue = store.all<Pending>(
      "SELECT * FROM inbound_comments WHERE status='pending' AND COALESCE(next_attempt_at,0)<=? ORDER BY created_at,comment_id", now());
    const identifiers = new Map<string, string | false>();
    for (const pending of queue) {
      if (this.bridge.stopped()) break;
      await this.bridge.lock(pending.thread_id, () => this.deliverOne(pending.comment_id, owner, identifiers));
    }
  }

  private async deliverOne(id: string, owner: string, identifiers: Map<string, string | false>) {
    const { store, config, bb, now } = this.bridge;
    const row = store.one<Pending>("SELECT * FROM inbound_comments WHERE comment_id=? AND status='pending'", id);
    if (!row) return;
    const original = store.mirror(row.thread_id);
    if (!original || original.link_id !== row.link_id || original.phase === "unlinked") return this.finish(row, "superseded");
    if (this.own(id)) return this.finish(row, "skipped_own");
    if (row.author_id !== owner) return this.finish(row, "skipped_author");
    if (!serviceable(original) || identifiers.get(original.link_id) === false || !await this.bridge.canService(original)) return;
    const mirror = store.mirror(row.thread_id)!;
    if (!serviceable(mirror) || mirror.link_id !== row.link_id || mirror.issue_id !== row.issue_id) return;
    const identifier = identifiers.get(mirror.link_id) ?? await this.deliveryIdentifier(mirror);
    identifiers.set(mirror.link_id, identifier);
    if (identifier === false) return;
    const resolution = decide(mirror, "R-14", { now: now(), archivedStateType: config.archivedStateType, debounce: 0 });
    if (resolution.actions[0]?.kind === "RejectClosed") {
      store.atomic(() => {
        this.finish(row, "rejected_closed");
        this.notice(mirror, `notice:${id}:rejected_closed`,
          "Тред закрыт, сообщение не доставлено. Верни тред из архива в BB.", id);
        store.journal(mirror.thread_id, now(), "R-14", mirror.phase, mirror.phase, ["RejectClosed"]);
      });
      return;
    }
    if (this.paused(mirror.link_id, row.created_at)) return this.finish(row, "paused");
    const count = store.one<{ count: number }>(`SELECT COUNT(*) AS count FROM inbound_comments
      WHERE link_id=? AND status IN ('delivered','dry_run') AND delivered_at>?`, mirror.link_id, now() - 600000)?.count ?? 0;
    if (count >= config.inboundMaxPerWindow) {
      store.atomic(() => {
        const at = now();
        this.finish(row, "paused");
        store.run("INSERT INTO inbound_pauses VALUES (?,?,?) ON CONFLICT DO NOTHING", mirror.link_id, at, at + 1800000);
        this.notice(mirror, `notice:${mirror.link_id}:paused:${at}`,
          "Доставка приостановлена на 30 минут. Слишком много комментариев подряд.", id);
      });
      return;
    }
    if (config.mode === "dry-run") {
      this.finish(row, "dry_run");
      this.bridge.info(`[dry-run] threads.send ${id}`);
      return;
    }
    if (!row.message_text || this.bridge.stopped() || await this.bridge.owner() !== owner) return;
    const claim = store.run(`UPDATE inbound_comments SET status='delivering',attempts=attempts+1
      WHERE comment_id=? AND status='pending'`, id);
    if (!claim.changes) return;
    const message = row.message_text.replace(/^\[linear [^\r\n\]]+\]/, () => `[linear ${identifier}]`);
    const response = await bb.send(row.thread_id, message).catch(() => "uncertain");
    store.atomic(() => {
      if (response === "sent" || response === "queued") {
        this.finish(row, "delivered");
        if (config.ackReaction) this.bridge.store.enqueue(mirror, "reaction.create", { commentId: id }, `reaction:${id}`, now());
        store.journal(mirror.thread_id, now(), "R-14", mirror.phase, mirror.phase, ["Forward"]);
      } else if (response === "rejected" && row.attempts < 4) {
        store.run("UPDATE inbound_comments SET status='pending',next_attempt_at=?,last_error='rejected' WHERE comment_id=?",
          now() + config.pollIntervalSec * 1000, id);
      } else if (response === "rejected") {
        this.finish(row, "failed", "rejected");
        this.notice(mirror, `notice:${id}:failed`, "Не удалось доставить в тред. Код rejected.", id);
      } else {
        this.finish(row, "uncertain", "unknown-delivery");
        this.bridge.warn("inbound-uncertain");
      }
    });
  }
}

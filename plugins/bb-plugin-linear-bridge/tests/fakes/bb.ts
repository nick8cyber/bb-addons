import { DatabaseSync } from "node:sqlite";
import type { BbPort, Thread } from "../../src/bb-port.ts";
import { cli } from "../../src/cli.ts";
import { CommentPoller } from "../../src/inbound.ts";
import { Budget, LinearClient } from "../../src/linear-client.ts";
import { LinearPluginPort } from "../../src/linear-plugin-port.ts";
import { MIGRATIONS } from "../../src/migrations.ts";
import { OrchestratorPort } from "../../src/orchestrator-port.ts";
import type { Rpc, RunCli } from "../../src/orchestrator-port.ts";
import { Bridge } from "../../src/reconcile.ts";
import type { Interaction, Turn } from "../../src/rules.ts";
import { settings } from "../../src/settings.ts";
import { Store } from "../../src/store.ts";
import type { Database } from "../../src/store.ts";
import { FakeLinear } from "./linear.ts";

export function memory() {
  const db = new DatabaseSync(":memory:");
  Object.assign(db, { transaction: <T>(run: () => T) => () => {
    db.exec("SAVEPOINT unit");
    try {
      const result = run();
      db.exec("RELEASE unit");
      return result;
    } catch (error) {
      db.exec("ROLLBACK TO unit");
      db.exec("RELEASE unit");
      throw error;
    }
  } });
  db.exec(MIGRATIONS[0]);
  return db as unknown as Database;
}

export class FakeBb implements BbPort {
  time = Date.UTC(2026, 0, 1);
  now = () => this.time;
  logs: string[] = [];
  threads = new Map<string, Thread>();
  briefs = new Map<string, string | null | undefined>();
  turns = new Map<string, Turn>();
  requests = new Map<string, Interaction[] | undefined>();
  roles = new Map<string, string | null>();
  getErrors = new Map<string, unknown>();
  sends: Array<{ id: string; text: string }> = [];
  binds: unknown[] = [];
  tried: string[] = [];
  failedSends: Array<"rejected" | "uncertain"> = [];
  work = 0;
  branch = "worktree, ветка `first`";
  values: Record<string, unknown> = { agentWrites: "off" };
  bindError = false;
  listFailure = false;
  listCalls: number[] = [];
  projectName = "BB project";

  add(id = "thread-a", extra: Partial<Thread> = {}) {
    const thread: Thread = {
      id, projectId: "project-a", parentThreadId: null, environmentId: "environment-a",
      title: "Coordinator", titleFallback: null, status: "active", archivedAt: null, deletedAt: null,
      createdAt: this.time, updatedAt: this.time, ...extra,
    };
    this.threads.set(id, thread);
    this.briefs.set(id, "first brief");
    return thread;
  }
  async get(id: string) {
    if (this.getErrors.has(id)) throw this.getErrors.get(id);
    const thread = this.threads.get(id);
    if (!thread) throw Object.assign(new Error("not found"), { status: 404, code: "thread_not_found" });
    return { ...thread };
  }
  async list(offset: number, limit: number) {
    this.listCalls.push(offset);
    if (this.listFailure) { this.listFailure = false; throw new Error("list unavailable"); }
    return [...this.threads.values()].slice(offset, offset + limit).map(thread => ({ ...thread }));
  }
  async firstBrief(id: string) { return this.briefs.get(id); }
  async latestTurn(id: string) { return this.turns.get(id); }
  async interactions(id: string) { return this.requests.has(id) ? this.requests.get(id) : []; }
  async output() { return "Last assistant output"; }
  async project() { return this.projectName; }
  async environment() { return this.branch; }
  async send(id: string, text: string): ReturnType<BbPort["send"]> {
    this.tried.push(id);
    const outcome = this.failedSends.shift();
    if (outcome === "rejected") return outcome;
    this.sends.push({ id, text });
    return outcome ?? "queued";
  }
  rpc: Rpc = async request => {
    if (request.pluginId === "linear") {
      this.binds.push(request.input);
      if (this.bindError) throw new Error("unknown plugin contract");
      return { ok: true, message: null };
    }
    const { threadId } = request.input as { threadId: string };
    const role = this.roles.has(threadId) ? this.roles.get(threadId) : "orchestrator";
    if (!role) throw new Error("rpc unavailable");
    return { role, source: "owner" };
  };
  cli: RunCli = async args => args[0] === "plugin" ? { values: this.values } : {
    ok: true, delegations: Array.from({ length: this.work }, () => ({ status: "running" })), helpers: [], releases: [],
  };
}

export function setup(options: Parameters<typeof settings>[0] = {}, bb = new FakeBb(), linear = new FakeLinear(bb.now), db = memory(),
  appUrl: string | null = "https://bb.example.test") {
  const config = settings({ mode: "live", apiKey: "test-placeholder-value", ...options });
  const store = new Store(db, config.mode === "dry-run");
  const client = new LinearClient(config.apiKey, new Budget(store, bb.now, config.maxRequestsPerHour), linear.fetch);
  const bridge = new Bridge({ bb, linear: client, store, config, now: bb.now,
    appUrl, logger: { info: line => bb.logs.push(line), warn: line => bb.logs.push(line) },
    orchestrator: new OrchestratorPort(bb.rpc, bb.cli, bb.now), plugin: new LinearPluginPort(bb.rpc, bb.cli),
  });
  const inbound = new CommentPoller(bridge);
  const command = cli(bridge, inbound, async run => run());
  return {
    bb, linear, store, bridge, inbound, command, db,
    restart: (next = options) => {
      for (const table of ["mirrors","bridge_comments","inbound_comments","inbound_pauses","comment_scan","outbox","team_cache","transitions","kv"]) {
        db.exec(`DROP TABLE IF EXISTS temp.${table}`);
      }
      return setup(next, bb, linear, db, appUrl);
    },
    async create(id = "thread-a", extra: Partial<Thread> = {}) {
      const thread = bb.add(id, extra);
      await bridge.event(id, { type: "created" });
      await bridge.outbox.drain();
      return { thread, mirror: store.mirror(id)!, issue: linear.issues.get(store.mirror(id)!.issue_id)! };
    },
  };
}

export type Fixture = ReturnType<typeof setup>;

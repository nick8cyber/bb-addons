// orchestrator §47.9 п.1 (one line for the owner and an agent) and п.13
// (marks never hang: dequeue, merge --mark-merged, cancel from the
// terminal, a returned role) — through the plugin's own CLI and tool.
import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { DelegationStore } from "../src/store.js";
import { runDequeue } from "../src/workgraph.js";
import { createCoordinatorRebinder, createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";

const MIN = 60_000;
const PROJECT = "proj_main";
const POLICY_TEXT = JSON.stringify({
  version: 1,
  limits: { maxActive: 5 },
  levels: { simple: { chain: ["simple"] } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});

// The owner's terminal calls carry no BB thread; this file may itself run
// inside a BB thread.
const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

const cli: BbCli = {
  run: async (args) => {
    const key = args.join(" ");
    if (key.startsWith("provider-retry status")) return ok(JSON.stringify({ retries: [] }));
    return ok();
  },
};

type Thread = {
  id: string;
  status: string;
  projectId: string | null;
  parentThreadId: string | null;
  title?: string | null;
  titleFallback?: string | null;
  originPluginId?: string | null;
  visibility?: string;
  sourceThreadId?: string | null;
};

async function harness() {
  const clock = { now: Date.now() };
  const threads = new Map<string, Thread>();
  const sends: string[] = [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-orphan-"),
    settings: { policy: POLICY_TEXT, language: "ru" },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const found = threads.get(threadId);
          if (!found) throw makeBbThreadGoneError("thread_not_found");
          return { ...found };
        },
        stop: async () => ({}),
        list: async () => [],
        update: async () => ({}),
        send: async ({ threadId }: { threadId: string }) => {
          sends.push(threadId);
          return {};
        },
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
        events: { list: async () => [] },
      },
    } as never,
  });
  await createPlugin(host.bb, { bbCli: cli, now: () => clock.now });
  const store = new DelegationStore(host.bb.storage.database());
  const getCalls: string[] = [];
  const rebinderSends: string[] = [];
  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: cli,
    threads: {
      get: async ({ threadId }) => {
        getCalls.push(threadId);
        const found = threads.get(threadId);
        if (!found) throw makeBbThreadGoneError("thread_not_found");
        return { ...found, visibility: found.visibility ?? "visible", sourceThreadId: null } as never;
      },
      send: async ({ threadId }) => {
        rebinderSends.push(threadId);
        return {};
      },
    },
    now: () => clock.now,
  });
  const orphanWork = async (threadId?: string) => {
    const res = await host.harness.runCli(["status", "--json"], threadId ? { threadId } : {});
    return (JSON.parse(res.stdout) as { orphanWork: Array<Record<string, unknown>> }).orphanWork;
  };
  return { host, store, clock, threads, sends, rebinder, getCalls, rebinderSends, orphanWork };
}

/** An orphan with its marks: no successor anywhere (no other orchestrator),
 * so the outcome is `no-coordinator` and nothing may be sent to anybody. */
async function orphanWithMarks(h: Awaited<ReturnType<typeof harness>>, id: string) {
  h.threads.set(id, { id, status: "idle", projectId: PROJECT, parentThreadId: null, title: "Old orphan chat" });
  h.store.setThreadRole(id, "none", "owner");
  h.store.metaSet(`role_removed:${id}`, String(h.clock.now));
}

async function markOrphan(h: Awaited<ReturnType<typeof harness>>, id: string) {
  await h.rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.ok(h.store.metaGet(`orphan_since:${id}`), "the orphan mark is written");
  h.store.metaSet(`orphan_pushed:${id}`, JSON.stringify({ setKey: `${id}:X`, at: h.clock.now }));
  h.clock.now += 11 * MIN;
}

test("PLUG-558 §47.9 п.1 / §60.7 п.2: the status line is the same for the owner and an agent; the id and the command — for the owner only", async () => {
  const h = await harness();
  const C = "thr_orphan_status";
  await orphanWithMarks(h, C);
  h.store.insert({
    taskKey: "ST-1", coordinatorThreadId: C, projectId: PROJECT,
    level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
  });
  await markOrphan(h, C);

  const owner = await h.host.harness.runCli(["status"]);
  const agent = await h.host.harness.runCli(["status"], { threadId: "thr_agent" });
  const lineOf = (out: string) => out.split("\n").find((l) => l.includes("Old orphan chat"))!;
  assert.ok(lineOf(owner.stdout));
  assert.equal(lineOf(owner.stdout), lineOf(agent.stdout));
  assert.match(owner.stdout, /Работа ждёт нового координатора/);
  assert.ok(!lineOf(owner.stdout).includes(C), "no thread id in the orphan line");

  const tool = JSON.parse(
    (await h.host.harness.callAgentTool("orchestrator_status", {}, { threadId: "thr_agent" })) as string,
  ) as { orphanWork: Array<{ line: string }> };
  assert.equal(`  ${tool.orphanWork[0]!.line}`, lineOf(owner.stdout));

  const own = await h.orphanWork();
  assert.equal(own[0]!.threadId, C);
  assert.equal(own[0]!.command, `bb orchestrator takeover ${C}`);

  const json = await h.orphanWork("thr_agent");
  assert.equal(json.length, 1);
  assert.ok(!JSON.stringify(json).includes(C), "no thread id in --json");
  for (const field of ["title", "deleted", "archived", "taskKeys", "counts", "since", "outcome", "reason", "fresh"]) {
    assert.ok(field in json[0]!, field);
  }
  assert.ok(!("command" in json[0]!) && !("threadId" in json[0]!));
  assert.deepEqual(h.sends, [], "no thread gets a line about the orphan");
});

test("PLUG-558 §47.9 п.13: marks never hang", async (t) => {
  await t.test("dequeue of the last queue task (a task-list line, not a queue-waiting delegation) — the next pass drops both marks without SDK calls", async () => {
    const h = await harness();
    const C = "thr_orphan_dequeue";
    await orphanWithMarks(h, C);
    h.store.insertTask({ taskKey: "DQ-1", projectId: PROJECT, coordinatorThreadId: C, route: "simple", level: "simple" }, h.clock.now);
    await markOrphan(h, C);
    assert.equal((await h.orphanWork()).length, 1);

    await runDequeue("DQ-1", "owner", {
      store: h.store,
      cmd: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) } as never,
      ctx: {} as never,
      workGraphMode: "shadow",
      repoRoot: makeTempDir("orch-dq-"),
      now: () => h.clock.now,
    });
    assert.equal(h.store.getTask("DQ-1")?.status, "cancelled");
    h.getCalls.length = 0;
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    assert.equal(h.getCalls.length, 0, "0 SDK calls");
    assert.equal(h.store.metaGet(`orphan_since:${C}`), undefined);
    assert.equal(h.store.metaGet(`orphan_pushed:${C}`), undefined);
    assert.deepEqual(await h.orphanWork(), []);
    assert.deepEqual([...h.sends, ...h.rebinderSends], []);
  });

  await t.test("merge --mark-merged of the last quiet result — the same", async () => {
    const h = await harness();
    const C = "thr_orphan_merged";
    await orphanWithMarks(h, C);
    const d = h.store.insert({
      taskKey: "MM-1", coordinatorThreadId: C, projectId: PROJECT,
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
    });
    h.host.bb.storage.database()
      .prepare(`UPDATE delegations SET status = 'done', finished_at = ?, result_notified_at = ?, result_sha = 'abc1234', result_commits = 1 WHERE id = ?`)
      .run(h.clock.now, h.clock.now, d.id);
    await markOrphan(h, C);
    // The store write `merge --mark-merged` ends with.
    assert.equal(h.store.markMergedUpstream(d.id, "abc1234", "main", "def5678"), true);
    h.getCalls.length = 0;
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    assert.equal(h.getCalls.length, 0);
    assert.equal(h.store.metaGet(`orphan_since:${C}`), undefined);
    assert.deepEqual(await h.orphanWork(), []);
  });

  await t.test("cancel from the terminal: confirmed stop → self-cancel after the delivery pass → marks dropped; no successor, zero messages", async () => {
    const h = await harness();
    const C = "thr_orphan_cancel";
    await orphanWithMarks(h, C);
    const d = h.store.insert({
      taskKey: "CN-1", coordinatorThreadId: C, projectId: PROJECT,
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
    });
    h.store.setThreadInfo(d.id, "thr_worker_cn");
    h.store.setStatus(d.id, "running");
    h.threads.set("thr_worker_cn", { id: "thr_worker_cn", status: "idle", projectId: PROJECT, parentThreadId: C });
    await markOrphan(h, C);

    const res = await h.host.harness.runCli(["cancel", String(d.id), "--json"]);
    assert.equal(res.exitCode, 0, res.stdout);
    const cancelled = h.store.get(d.id)!;
    assert.equal(cancelled.status, "cancelled");
    assert.match(cancelled.setup_errors ?? "", /coordinator-cancel/);

    // §16.5 delivery pass — only after it the row is recorded self-cancel.
    await h.host.harness.runCli(["reconcile", "--json"]);
    const delivered = h.store.get(d.id)!;
    assert.equal(delivered.result_notice, "self-cancel");
    assert.ok((delivered.result_notified_at ?? 0) > 0);

    h.getCalls.length = 0;
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    assert.equal(h.getCalls.length, 0, "0 SDK calls");
    assert.equal(h.store.metaGet(`orphan_since:${C}`), undefined);
    assert.equal(h.store.metaGet(`orphan_pushed:${C}`), undefined);
    assert.deepEqual(await h.orphanWork(), []);
    assert.deepEqual([...h.sends, ...h.rebinderSends], [], "nobody gets a line about the cancel");
  });

  await t.test("stop not confirmed — running with coordinator-cancel-pending, marks stay; the next pass confirms → the same end", async () => {
    const h = await harness();
    const C = "thr_orphan_pending";
    await orphanWithMarks(h, C);
    const d = h.store.insert({
      taskKey: "CN-2", coordinatorThreadId: C, projectId: PROJECT,
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
    });
    h.store.setThreadInfo(d.id, "thr_worker_busy");
    h.store.setStatus(d.id, "running");
    h.threads.set("thr_worker_busy", { id: "thr_worker_busy", status: "running", projectId: PROJECT, parentThreadId: C });
    await markOrphan(h, C);

    await h.host.harness.runCli(["cancel", String(d.id), "--json"]);
    const pending = h.store.get(d.id)!;
    assert.equal(pending.status, "running");
    assert.match(pending.setup_errors ?? "", /coordinator-cancel-pending/);
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    assert.ok(h.store.metaGet(`orphan_since:${C}`), "marks stay while the stop is unconfirmed");
    assert.equal((await h.orphanWork()).length, 1);

    h.threads.set("thr_worker_busy", { id: "thr_worker_busy", status: "idle", projectId: PROJECT, parentThreadId: C });
    await h.host.harness.runCli(["reconcile", "--json"]);
    await h.host.harness.runCli(["reconcile", "--json"]);
    const done = h.store.get(d.id)!;
    assert.equal(done.status, "cancelled");
    assert.equal(done.result_notice, "self-cancel");
    await h.rebinder.reconcileCoordinatorRebinds("reconcile");
    assert.equal(h.store.metaGet(`orphan_since:${C}`), undefined);
    assert.deepEqual([...h.sends, ...h.rebinderSends], []);
  });

  await t.test("cancel from a thread that is not the delegation's coordinator — not-a-coordinator, rows unchanged", async () => {
    const h = await harness();
    const C = "thr_orphan_foreign";
    await orphanWithMarks(h, C);
    const d = h.store.insert({
      taskKey: "CN-3", coordinatorThreadId: C, projectId: PROJECT,
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
    });
    h.store.setThreadInfo(d.id, "thr_worker_f");
    h.store.setStatus(d.id, "running");
    const res = await h.host.harness.runCli(["cancel", String(d.id), "--json"], { threadId: "thr_future_successor" });
    assert.equal(res.exitCode, 1);
    assert.equal((JSON.parse(res.stdout) as { error: { code: string } }).error.code, "not-a-coordinator");
    assert.equal(h.store.get(d.id)?.status, "running");
    assert.equal(h.store.get(d.id)?.coordinator_thread_id, C);
  });

  await t.test("the orphan gets the orchestrator role back — both marks removed at the role write", async () => {
    const h = await harness();
    const C = "thr_orphan_back";
    await orphanWithMarks(h, C);
    h.store.insertTask({ taskKey: "RB-1", projectId: PROJECT, coordinatorThreadId: C, route: "simple", level: "simple" }, h.clock.now);
    await markOrphan(h, C);
    h.store.setRoleManual(C, "orchestrator", "ui", "owner");
    assert.equal(h.store.metaGet(`orphan_since:${C}`), undefined);
    assert.equal(h.store.metaGet(`orphan_pushed:${C}`), undefined);
  });
});

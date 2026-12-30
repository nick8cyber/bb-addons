import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import test from "node:test";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS, type DelegationRow } from "../src/store.js";
import { parsePolicy } from "../src/policy.js";
import { OrchestratorError } from "../src/errors.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import {
  createDelegateQueue,
  dispatchToRoute,
  finishDispatchSteps,
  retrySetupSteps,
  runDelegate,
} from "../src/delegate.js";
import {
  createWatchdog,
  erroredThreadCause,
  findExactDelegatedThreadId,
  findTaskThreadId,
  isCoordinatorQuotaError,
  turnTailVerdict,
  type WatchdogDeps,
  type WatchdogThreadDto,
  type WatchdogThreadEvent,
} from "../src/watchdog.js";
import { createT } from "../src/i18n/index.js";
import { WORKER_POOL_PROTOCOL_VERSION } from "../src/worker-pool-contract.js";
import { pullRemoteDelegationIntoQuarantine } from "../src/remote-delegate.js";
import { withContinueBase } from "../src/zero-leak-gate.js";

const POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: {
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    strict: { chain: ["strict"], autoFallback: false },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen" },
    "simple-alt": { preset: "simple-alt", provider: "agy" },
    strict: { preset: "strict", provider: "acp-devin" },
  },
});
const PRESETS = new Set(["simple", "simple-alt", "strict"]);

const T0 = 1_700_000_000_000;
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

const ev = (
  seq: number,
  type: string,
  createdAt: number,
  data: Record<string, unknown> = {},
): WatchdogThreadEvent => ({ seq, type, createdAt, data });

function makeHarness(
  opts: {
    policyText?: string;
    cli?: (args: string[]) => BbCliResult | undefined;
    dispatchThreadId?: string;
    /** Throw on the first N `threads.stop` calls (confirmStop tests). */
    stopFails?: number;
    /** Throw on the first N `threads.send` calls (§16.5 resend tests). */
    sendFails?: number;
    /** §16.1: provider-retry status/cancel fail counts. */
    retryStatusFails?: number;
    retryCancelFails?: number;
    /** §16.1: first N cancels answer `no_pending_retry` (row fired early). */
    retryCancelNoPending?: number;
    /** §4.1 round-result seam; absent → the done path skips collection. */
    round?: WatchdogDeps["round"];
    /** ADR-0049: server capability probe seam. */
    serverCapabilities?: WatchdogDeps["serverCapabilities"];
    /** §4 r30 (е): make `threads.spawn` throw this — refusal/unknown
     * outcome tests. */
    spawnThrow?: () => unknown;
    /** B1: a pre-migrated "old" database — caller drives the schema. */
    db?: import("better-sqlite3").Database;
    /** r31 (ревью PLUG-244 Н9): fail `events.list` calls matching this
     * predicate — the journal-tip read for the verdict reminder can
     * fail while other journal reads succeed. */
    eventsListFail?: (a: {
      threadId: string;
      order?: "asc" | "desc";
      limit?: string;
      types?: readonly string[];
    }) => boolean;
    /** §18.1: the language catalog under test (default — ru). */
    t?: WatchdogDeps["t"];
    /** §18.6: the configured handoff path for the §16.5 memo. */
    handoffPath?: string;
    /** §35.8: strict/shadow mode seam for spec-review next steps. */
    workGraphMode?: WatchdogDeps["workGraphMode"];
    fs?: WatchdogDeps["fs"];
    /** §5.4: replace the serial delegate queue (decision-guard tests run
     * a reconcile pass truly concurrently with a live decision). */
    enqueue?: WatchdogDeps["enqueue"];
    /** PLUG-539: role pack gate seam (git spy / clean env). */
    rolePackGate?: WatchdogDeps["rolePackGate"];
    /** Remote-worker final tests. */
    workerPoolHealth?: WatchdogDeps["workerPoolHealth"];
    resolveRepoRoot?: WatchdogDeps["resolveRepoRoot"];
    /** PLUG-564 §36.4а HANDOFF п.3: keepalive decoration of coordinator messages. */
    handoffReminder?: WatchdogDeps["handoffReminder"];
    /** PLUG-591: any other dependency, applied last. */
    deps?: Partial<WatchdogDeps>;
  } = {},
) {
  const db = opts.db ?? new Database(":memory:");
  if (!opts.db) for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const calls: string[][] = [];
  const cliOpts = new Map<string[], Parameters<BbCli["run"]>[1]>();
  const cli: BbCli = {
    run: async (args, runOpts) => {
      calls.push(args);
      cliOpts.set(args, runOpts);
      const custom = opts.cli?.(args);
      if (custom) return custom;
      const key = args.join(" ");
      if (key.startsWith("tasks show"))
        return ok(
          JSON.stringify({
            task: {
              id: "t-1",
              key: args[2] ?? "PLUG-1",
              title: "do it",
              status: "todo",
            },
            project: { name: "p", linkedBbProjectId: "proj_main" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      if (key.startsWith("tasks dispatch")) {
        return ok(
          JSON.stringify({
            task: { id: "t-1" },
            threadId: opts.dispatchThreadId ?? "thr_new",
          }),
        );
      }
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              ...((): { providerId: string; modelId: string | null; reasoningLevel: string | null } => {
                const pn = args.find((a) => ["simple", "simple-alt", "strict", "poof"].includes(a)) ?? "";
                if (opts.policyText === POLICY_THREE_ROUTES) {
                  return { providerId: "p", modelId: "m1", reasoningLevel: "medium" };
                }
                if (opts.policyText === POLICY_OC) {
                  const ocProvider = pn === "strict" ? "agy" : "acp-opencode";
                  return { providerId: ocProvider, modelId: pn === "simple-alt" ? "m2" : "m1", reasoningLevel: "medium" };
                }
                const providerId = pn === "strict" ? "acp-devin" : pn === "simple-alt" ? "agy" : "acp-opencode";
                return providerId === "acp-devin"
                  ? { providerId, modelId: "swe-2-1-medium", reasoningLevel: "max" }
                  : { providerId, modelId: "m1", reasoningLevel: "medium" };
              })(),
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      if (key.startsWith("tasks threads"))
        return ok(JSON.stringify({ taskThreads: [] }));
      // §16.5 attach-verify: `bb thread show <id> --json` answers the
      // thread facts from the DTO map (parentNotifications included).
      if (args[0] === "thread" && args[1] === "show") {
        const dto = threadDtos.get(args[2]!);
        if (!dto)
          return { exitCode: 1, stdout: "", stderr: "thread not found" };
        return ok(JSON.stringify({ thread: dto }));
      }
      // `bb thread update <id> --parent-notifications <v>` applies to the DTO.
      if (args[0] === "thread" && args[1] === "update") {
        const dto = threadDtos.get(args[2]!);
        const i = args.indexOf("--parent-notifications");
        if (dto && i >= 0) {
          (dto as { parentNotifications?: string }).parentNotifications =
            args[i + 1];
        }
        return ok();
      }
      return ok();
    },
  };

  const sends: { threadId: string; mode: string; input: unknown[] }[] = [];
  const stops: string[] = [];
  const updates: unknown[] = [];
  /** §16.5: watchdog `threads.update` calls (binding re-verify). */
  const wdUpdates: {
    threadId: string;
    parentThreadId?: string | null;
    visibility?: string;
  }[] = [];
  /** §16.5: `threads.output` answers — the executor's report text. */
  const outputs = new Map<string, string | null>();
  /** §16.1: pending provider-retry rows per thread. */
  const retryPendingRows = new Map<string, unknown[]>();
  /** §16.1: scripted `pending` answers — each call shifts one entry. */
  const retryStatusScript: unknown[][] = [];
  const retryCancels: string[] = [];
  const retryKnobs = {
    statusFails: opts.retryStatusFails ?? 0,
    cancelFails: opts.retryCancelFails ?? 0,
    cancelNoPending: opts.retryCancelNoPending ?? 0,
  };
  /** Call-order record: `stop:<id>`, `retry-status:<id>`, `retry-cancel:<id>`. */
  const ops: string[] = [];
  const eventLog = new Map<string, WatchdogThreadEvent[]>();
  const threadDtos = new Map<string, WatchdogThreadDto>();
  const queues = new Map<string, unknown[]>();
  /** §5.1 rev 18: threadIds whose journal reads must fail (server down). */
  const eventsBlocked = new Set<string>();
  /** §16.5: the status a successful `threads.stop` leaves behind. */
  const stopResult = { status: "idle" as string | null };
  let sendFailsLeft = opts.sendFails ?? 0;
  const threads = {
    get: async ({ threadId }: { threadId: string }) => {
      const dto = threadDtos.get(threadId);
      if (!dto) throw new Error(`thread not found: ${threadId}`);
      return dto;
    },
    events: {
      list: async (args: {
        threadId: string;
        afterSeq?: string;
        order?: "asc" | "desc";
        limit?: string;
        types?: readonly string[];
      }) => {
        // The live BB server refuses pages over 100 (§5.1 rev 18).
        if (Number(args.limit) > 100) {
          throw new Error("Thread event limit cannot exceed 100");
        }
        if (eventsBlocked.has(args.threadId)) {
          throw new Error("events.list unavailable (test)");
        }
        if (opts.eventsListFail?.(args)) {
          throw new Error("events.list failed (test)");
        }
        let rows = (eventLog.get(args.threadId) ?? []).slice();
        if (args.types?.length) {
          rows = rows.filter((r) => args.types!.includes(r.type));
        }
        if (args.afterSeq !== undefined) {
          rows = rows.filter((r) => r.seq > Number(args.afterSeq));
        }
        rows.sort((a, b) =>
          args.order === "desc" ? b.seq - a.seq : a.seq - b.seq,
        );
        if (args.limit) rows = rows.slice(0, Number(args.limit));
        return rows;
      },
    },
    queuedMessages: {
      list: async ({ threadId }: { threadId: string }) =>
        queues.get(threadId) ?? [],
      delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
        queues.set(
          threadId,
          (queues.get(threadId) ?? []).filter(
            (row) => (row as { id?: unknown }).id !== queuedMessageId,
          ),
        );
        return {};
      },
    },
    send: async (args: {
      threadId: string;
      mode: "queue-if-active";
      input: unknown[];
    }) => {
      if (sendFailsLeft > 0) {
        sendFailsLeft--;
        throw new Error("send failed (test)");
      }
      sends.push(args);
      return {};
    },
    stop: async ({ threadId }: { threadId: string }) => {
      const row = store.byThreadId(threadId);
      statusAtStop.push(row?.status ?? "none");
      stops.push(threadId);
      ops.push(`stop:${threadId}`);
      if (stopFailsLeft > 0) {
        stopFailsLeft--;
        throw new Error("stop failed (test)");
      }
      const dto = threadDtos.get(threadId);
      if (dto) dto.status = stopResult.status;
      return {};
    },
    output: async ({ threadId }: { threadId: string }) => {
      if (!threadDtos.has(threadId) && !outputs.has(threadId)) {
        throw new Error(`thread not found: ${threadId}`);
      }
      return { output: outputs.get(threadId) ?? null };
    },
    update: async (a: {
      threadId: string;
      parentThreadId?: string | null;
      visibility?: string;
    }) => {
      wdUpdates.push(a);
      const dto = threadDtos.get(a.threadId);
      if (dto && a.parentThreadId !== undefined) {
        dto.parentThreadId = a.parentThreadId;
      }
      if (dto && a.visibility !== undefined) {
        (dto as { visibility?: string }).visibility = a.visibility;
      }
      return {};
    },
    // §4 r30 (е 4): children of the coordinator + the pluginMetadata read.
    list: async (a: {
      parentThreadId?: string;
      includeHidden?: boolean;
      limit?: number;
      offset?: number;
      originPluginId?: string;
    }) =>
      [...threadDtos.values()]
        .filter(
          (d) =>
            !a.parentThreadId || d.parentThreadId === a.parentThreadId,
        )
        .filter(
          (d) =>
            a.includeHidden ||
            (d as { visibility?: string }).visibility !== "hidden",
        )
        .filter(
          (d) =>
            !a.originPluginId ||
            (d as { originPluginId?: string | null }).originPluginId === a.originPluginId,
        )
        .slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 100)),
    getPluginMetadata: async ({ threadId }: { threadId: string }) =>
      pluginMeta.get(threadId) ?? null,
  };
  /** §4 r30: `pluginMetadata` per thread for the label lookup. */
  const pluginMeta = new Map<string, Record<string, unknown>>();
  /** §4 r30: recorded `threads.spawn` args. */
  const spawnCalls: Record<string, unknown>[] = [];
  let stopFailsLeft = opts.stopFails ?? 0;
  const statusAtStop: (string | undefined)[] = [];

  let nowVal = T0;
  const enqueue = opts.enqueue ?? createDelegateQueue();
  const stepsDeps = {
    store,
    bbCli: cli,
    serverCapabilities: opts.serverCapabilities ?? (async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" })),
    threads: {
      // §4 r30: a correct own-spawn — bound, hidden, auto, labelled.
      spawn: async (a: {
        parentThreadId?: string;
        title?: string;
        pluginMetadata?: Record<string, unknown>;
      }) => {
        spawnCalls.push(a as Record<string, unknown>);
        if (opts.spawnThrow) throw opts.spawnThrow();
        const id = opts.dispatchThreadId ?? "thr_new";
        const dto = {
          id,
          status: "active",
          archivedAt: null,
          deletedAt: null,
          parentThreadId: a.parentThreadId ?? null,
          parentNotifications: "auto",
          visibility: "hidden",
          title: a.title ?? null,
          createdAt: nowVal,
          originPluginId: "orchestrator",
        } as WatchdogThreadDto;
        threadDtos.set(id, dto);
        if (a.pluginMetadata) pluginMeta.set(id, a.pluginMetadata);
        return { id };
      },
      list: threads.list,
      getPluginMetadata: threads.getPluginMetadata,
      update: async (a: unknown) => {
        updates.push(a);
        return {};
      },
      stop: threads.stop,
    },
    primaryHostId: async () => "host_1",
    policy: () => parsePolicy(opts.policyText ?? POLICY, PRESETS).policy,
  };
  const warns: string[] = [];
  const wd = createWatchdog({
    store,
    bbCli: cli,
    threads,
    loadPolicy: async () => parsePolicy(opts.policyText ?? POLICY, PRESETS),
    dispatch: (row, opts) => dispatchToRoute(row, opts ?? {}, stepsDeps),
    finalize: (row) => finishDispatchSteps(row, stepsDeps),
    retrySetup: (row) => retrySetupSteps(row, stepsDeps),
    providerRetry: {
      pending: async (threadId) => {
        ops.push(`retry-status:${threadId}`);
        if (retryKnobs.statusFails > 0) {
          retryKnobs.statusFails--;
          throw new Error("provider-retry status failed (test)");
        }
        if (retryStatusScript.length > 0) {
          return retryStatusScript.shift()!;
        }
        return retryPendingRows.get(threadId) ?? [];
      },
      cancel: async (threadId) => {
        if (retryKnobs.cancelFails > 0) {
          retryKnobs.cancelFails--;
          throw new Error("provider-retry cancel failed (test)");
        }
        if (retryKnobs.cancelNoPending > 0) {
          retryKnobs.cancelNoPending--;
          ops.push(`retry-cancel:${threadId}`);
          throw new Error(
            "bb provider-retry cancel failed (exit 1): no_pending_retry",
          );
        }
        ops.push(`retry-cancel:${threadId}`);
        retryCancels.push(threadId);
        // §16.1: BB's cancel drops ONE queued row per call.
        const rows = retryPendingRows.get(threadId) ?? [];
        rows.shift();
        if (rows.length) retryPendingRows.set(threadId, rows);
        else retryPendingRows.delete(threadId);
      },
    },
    ...(opts.t ? { t: opts.t } : {}),
    ...(opts.round ? { round: opts.round } : {}),
    serverCapabilities: opts.serverCapabilities ?? (async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.50.0",
    })),
    ...(opts.handoffPath
      ? { handoffPath: () => opts.handoffPath! }
      : {}),
    ...(opts.workGraphMode ? { workGraphMode: opts.workGraphMode } : {}),
    ...(opts.fs ? { fs: opts.fs } : {}),
    ...(opts.rolePackGate ? { rolePackGate: opts.rolePackGate } : {}),
    ...(opts.workerPoolHealth ? { workerPoolHealth: opts.workerPoolHealth } : {}),
    ...(opts.resolveRepoRoot ? { resolveRepoRoot: opts.resolveRepoRoot } : {}),
    ...(opts.handoffReminder ? { handoffReminder: opts.handoffReminder } : {}),
    enqueue,
    now: () => nowVal,
    log: { warn: (m) => warns.push(m), info: () => {}, error: () => {} },
    ...opts.deps,
  });

  const insertActive = (input: {
    taskKey?: string;
    projectId?: string;
    level?: string;
    route?: string;
    preset?: string;
    provider?: string;
    threadId?: string | null;
    status?: "dispatching" | "running";
    createdAt?: number;
    explicitRoute?: boolean;
    noCode?: boolean;
  } = {}): DelegationRow => {
    const row = store.insert({
      taskKey: input.taskKey ?? "PLUG-1",
      coordinatorThreadId: "thr_coord",
      projectId: input.projectId ?? "proj_main",
      level: input.level ?? "simple",
      route: input.route ?? "simple",
      preset: input.preset ?? "simple",
      provider: input.provider ?? "acp-opencode",
      explicitRoute: input.explicitRoute,
      noCode: input.noCode,
    });
    if (input.threadId) store.setThreadInfo(row.id, input.threadId);
    store.setStatus(row.id, input.status ?? "running");
    if (input.createdAt !== undefined) {
      db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
        input.createdAt,
        row.id,
      );
    }
    return store.get(row.id)!;
  };

  return {
    store,
    wd,
    db,
    threads,
    stepsDeps,
    calls,
    cliOpts,
    sends,
    stops,
    updates,
    eventLog,
    threadDtos,
    queues,
    eventsBlocked,
    warns,
    statusAtStop,
    outputs,
    wdUpdates,
    pluginMeta,
    spawnCalls,
    retryPendingRows,
    retryStatusScript,
    retryCancels,
    retryKnobs,
    ops,
    stopResult,
    insertActive,
    setNow: (v: number) => {
      nowVal = v;
    },
    getNow: () => nowVal,
  };
}

const dto = (
  id: string,
  status = "active",
  extra: Partial<WatchdogThreadDto> = {},
): WatchdogThreadDto => ({
  id,
  status,
  archivedAt: null,
  deletedAt: null,
  ...extra,
});

/** §16.5: BB's 120 s grace window plus a reconcile pass — the point at
 * which a pending result is journal-checked and delivered. The first
 * reconcile covers rows that went terminal while no event path ran
 * (their window opens at first sight); the second lands past 120 s. */
const settleResults = async (h: ReturnType<typeof makeHarness>) => {
  await h.wd.reconcile();
  h.setNow(h.getNow() + 121_000);
  await h.wd.reconcile();
};

/** A `client/turn/requested` system notice in the COORDINATOR's journal. */
const sysNotice = (
  seq: number,
  createdAt: number,
  kind: string,
  subject: Record<string, unknown> | null,
): WatchdogThreadEvent =>
  ev(seq, "client/turn/requested", createdAt, {
    systemMessageKind: kind,
    systemMessageSubject: subject,
    input: [{ type: "text", text: "[bb system]\n\nnotice" }],
  });

const childNotice = (
  seq: number,
  createdAt: number,
  threadId: string,
  kind = "child-completed",
): WatchdogThreadEvent =>
  sysNotice(seq, createdAt, kind, {
    kind: "thread",
    threadId,
    outcomes: [{ threadId, status: "completed" }],
  });

test("first response in time: no stall, markers recorded", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "item/started", T0 + 1000, { item: { type: "userMessage" } }),
    ev(3, "item/started", T0 + 2000, { item: { type: "agentMessage" } }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.turn_started_at, T0);
  assert.equal(fresh.first_response_at, T0 + 2000); // userMessage is not a response
  assert.equal(fresh.last_seq, 3);
  h.setNow(T0 + 120_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.deepEqual(h.stops, []);
});

test("silence past firstResponseSeconds → stalled, stop, auto-reissue", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  const old = h.store.get(row.id)!;
  assert.equal(old.status, "reissued");
  assert.deepEqual(h.stops, ["thr_e1"]);
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.route, "simple-alt");
  assert.equal(fresh.thread_id, "thr_new");
  assert.equal(fresh.reissue_of, row.id);
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0]!.mode, "queue-if-active");
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /\[orchestrator\].*перевыпущено на simple-alt/,
  );
  assert.ok(
    h.calls.some((c) => c.join(" ").startsWith("tasks comment PLUG-1")),
    "expected a task comment",
  );
});

test("autoFallback=false: executor stopped, no reissue", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(h.store.listActive().length, 0);
  assert.match(JSON.stringify(h.sends[0]!.input), /перевыпуск за координатором/);
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no dispatch expected",
  );
});

test("quota by errorInfo.category → route_holds on the quota group + reissue", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onTurnFailed({
    threadId: "thr_e1",
    errorInfo: { category: "rate-limit" },
  });

  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.stops, ["thr_e1"]);
  const held = h.store.heldGroups(h.getNow());
  assert.ok(held.has("zen"), "quota group held");
  const holdRow = h.store.holds().find((r) => r.quota_group === "zen")!;
  assert.ok(holdRow.until - h.getNow() <= 15 * 60 * 1000);
  assert.ok(holdRow.until - h.getNow() > 14 * 60 * 1000);
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt"); // another quota group
  assert.equal(fresh.status, "running");
});

test("§16.1: mid-turn quota TEXT does not transition; turn-ending text does", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "provider/error", T0, { message: "Free usage limit reached" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  // §16.1: text patterns mid-turn are noise — only errorInfo.category may
  // transition an ACTIVE turn; the row stays running.
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(h.store.heldGroups(h.getNow()).size, 0);

  // The turn ending with the same error text is still quota.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "provider/error", T0, { message: "Free usage limit reached" }),
    ev(3, "turn/completed", T0 + 1000, {
      error: { message: "Free usage limit reached" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  assert.equal(h.store.get(row.id)!.status, "quota"); // autoFallback off → stays
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
  assert.equal(h.store.listActive().length, 0);
});

test("approval → one coordinator message per 10 minutes", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  const thread = dto("thr_e1", "active");
  const inter = { id: "int_1", payload: { kind: "approval", subject: { command: "rm -rf /tmp/x" } } };
  await h.wd.onInteractionPending(thread, inter);
  await h.wd.onInteractionPending(thread, inter);
  assert.equal(h.sends.length, 1);
  assert.match(JSON.stringify(h.sends[0]!.input), /interactions approve/);
  h.setNow(h.getNow() + 11 * 60 * 1000);
  await h.wd.onInteractionPending(thread, inter);
  assert.equal(h.sends.length, 2);
});

test("timeout → one coordinator message, never repeated", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1", createdAt: T0 - 400_000 });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.checkTimers();
  assert.equal(h.sends.length, 1);
  assert.match(JSON.stringify(h.sends[0]!.input), /maxRunSeconds/);
  await h.wd.checkTimers();
  assert.equal(h.sends.length, 1);
});

test("§18.1: the timeout notice goes English under the en catalog", async () => {
  const h = makeHarness({ t: createT("en") });
  h.insertActive({ threadId: "thr_e1", createdAt: T0 - 400_000 });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.checkTimers();
  assert.equal(h.sends.length, 1);
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /over maxRunSeconds \(300s\): task .* thread thr_e1 — not stopping it/,
  );
});

test("idle with a non-empty queue stays running; empty → done", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.queues.set("thr_e1", [{ id: "q1" }]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  h.queues.set("thr_e1", []);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
});

test("external stop: interrupted + idle → cancelled, not done", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "manual-stop" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "cancelled");
  assert.ok(
    h.calls.some((c) => c.join(" ").startsWith("tasks comment PLUG-1")),
  );
});

test("own stop after stalled is not misread as cancelled", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");
  // the stop we issued idles the thread — must not flip to cancelled
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "stalled");
});

test("deleted thread → cancelled; archived too", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  await h.wd.onThreadGone(dto("thr_e1"), "deleted");
  assert.equal(h.store.get(row.id)!.status, "cancelled");

  const row2 = h.insertActive({ taskKey: "PLUG-2", threadId: "thr_e2" });
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle", { archivedAt: T0 }));
  await h.wd.reconcile();
  assert.equal(h.store.get(row2.id)!.status, "cancelled");
});

test("reconcile: dispatching without thread_id relinks via bb tasks threads (fallback row)", async () => {
  const h = makeHarness({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks threads"))
        return ok(
          JSON.stringify({
            taskThreads: [
              { threadId: "thr_e2", attachedAt: new Date(T0 - 1000).toISOString() },
            ],
          }),
        );
      return undefined;
    },
  });
  // restart-mid-reissue state: transaction done, dispatch not yet run —
  // `own-spawn` marks a row whose dispatch ran the tasks-CLI fallback,
  // so its thread is found via `bb tasks threads` (r30 е 4).
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  h.store.addSetupError(row.id, "own-spawn", "свой запуск недоступен: test");
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  assert.equal(summary.finalized, 1);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.thread_id, "thr_e2");
  assert.equal(fresh.status, "running");
  // one active row only — no duplicate delegation
  assert.equal(h.store.listActive().length, 1);
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no re-dispatch",
  );
});

test("reconcile: dispatching without thread_id relinks via the delegationId label (r30 е 4)", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  // the own-spawn thread exists — hidden under the coordinator, labelled
  // with the delegation id, not yet attached to the task
  h.threadDtos.set(
    "thr_own",
    dto("thr_own", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "auto",
      visibility: "hidden",
      title: "PLUG-1 · do it",
      createdAt: T0 - 5 * 60_000,
    }),
  );
  h.pluginMeta.set("thr_own", { delegationId: row.id });
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  assert.equal(summary.finalized, 1);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.thread_id, "thr_own");
  assert.equal(fresh.status, "running");
  assert.equal(h.store.listActive().length, 1);
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no re-dispatch",
  );
  assert.equal(h.spawnCalls.length, 0, "no re-spawn either");
});

test("reconcile: label absent → the KEY · title fallback finds the thread", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  h.threadDtos.set(
    "thr_older",
    dto("thr_older", "active", {
      parentThreadId: "thr_coord",
      title: "PLUG-1 · do it",
      createdAt: T0 - 7 * 60_000, // BEFORE the record → not a candidate
    }),
  );
  h.threadDtos.set(
    "thr_hit",
    dto("thr_hit", "active", {
      parentThreadId: "thr_coord",
      title: "PLUG-1 · do it",
      createdAt: T0 - 5 * 60_000,
    }),
  );
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  assert.equal(h.store.get(row.id)!.thread_id, "thr_hit");
});

test("reconcile: dispatching without thread_id and no task thread → removed + comment", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  const summary = await h.wd.reconcile();
  assert.equal(summary.removed, 1);
  assert.equal(h.store.get(row.id), undefined);
  assert.ok(
    h.calls.some(
      (c) =>
        c.join(" ").startsWith("tasks comment PLUG-1") &&
        c.join(" ").includes("не подтверждена"),
    ),
  );
});

test("reconcile: dispatching with thread_id older than 5 min → steps 4–6 finished", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  // §16.5: the drifted binding is read first, then repaired.
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  const summary = await h.wd.reconcile();
  assert.equal(summary.finalized, 1);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.deepEqual(h.updates, [
    { threadId: "thr_e1", parentThreadId: "thr_coord", visibility: "hidden" },
  ]);
  assert.ok(
    h.calls.some(
      (c) => c.join(" ") === "thread update thr_e1 --parent-notifications auto",
    ),
  );
  assert.ok(
    h.calls.some(
      (c) =>
        c.join(" ").startsWith("tasks comment PLUG-1") &&
        c.join(" ").includes("Раздано"),
    ),
  );
});

test("reconcile: running row retries recorded setup_errors and clears them", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.store.addSetupError(row.id, "comment", "comments closed");
  h.store.addSetupError(row.id, "attach", "sdk down");
  // give the row a turn so idle evaluation lands on done… no: keep it
  // running — the retry happens before any terminal evaluation anyway
  // when the thread is idle only with an empty queue. Use a queued
  // message to hold it running.
  h.queues.set("thr_e1", [{ id: "q1" }]);
  const summary = await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.ok(
    h.calls.some(
      (c) =>
        c.join(" ").startsWith("tasks comment PLUG-1") &&
        c.join(" ").includes("Раздано"),
    ),
  );
  assert.deepEqual(h.updates, [
    { threadId: "thr_e1", parentThreadId: "thr_coord", visibility: "hidden" },
  ]);
  // the real errors are cleared; the bypass-settled marker may stay
  assert.doesNotMatch(
    h.store.get(row.id)!.setup_errors,
    /"step":"(comment|attach)"/,
  );
  assert.equal(summary.retriedSteps, 0); // both retries succeeded
});

test("reissue never picks a route the task already ran on", async () => {
  const h = makeHarness();
  // first delegation already used both chain routes: simple (reissued)
  // and simple-alt (running, now stalls) → no route left → stays stalled.
  const row1 = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(row1.id, "stalled");
  const row2 = h.store.reissue(row1.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.store.setThreadInfo(row2.id, "thr_e2");
  h.store.setStatus(row2.id, "running");
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.eventLog.set("thr_e2", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e2"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row2.id)!.status, "stalled");
  assert.equal(h.store.listActive().length, 0);
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /нет доступного маршрута в цепочке/,
  );
});

test("findTaskThreadId picks the thread attached after the record", async () => {
  const h = makeHarness();
  const cli: BbCli = {
    run: async (args) => {
      if (args.join(" ").startsWith("tasks threads"))
        return ok(
          JSON.stringify({
            taskThreads: [
              { threadId: "thr_old", attachedAt: new Date(T0 - 60_000).toISOString() },
              { threadId: "thr_new", attachedAt: new Date(T0 + 1000).toISOString() },
            ],
          }),
        );
      return ok();
    },
  };
  const id = await findTaskThreadId(cli, "PLUG-1", T0);
  assert.equal(id, "thr_new");
});

// ── Доработка по ревью PLUG-144 / спека rev 13 ──────────────────────────

test("stalled decision drains the stream first: a pending response cancels it", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  // turn/started processed (window open); the response lands in the
  // journal afterwards but is not yet processed (debounce/queue lag)
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "item/agentMessage/delta", T0 + 5000, { text: "hi" }),
  ]);
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.first_response_at, T0 + 5000);
  assert.deepEqual(h.stops, []);
});

test("unconfirmed stop: no reissue, one message, reconcile retries the stop", async () => {
  const h = makeHarness({ stopFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  const stalled = h.store.get(row.id)!;
  assert.equal(stalled.status, "stalled"); // status kept, NOT reissued
  assert.equal(h.store.listActive().length, 0);
  assert.equal(h.store.listByStatuses(["reissued"]).length, 0);
  assert.equal(h.stops.length, 1); // attempted once, failed
  assert.match(stalled.setup_errors, /watchdog-stop/);
  assert.equal(h.sends.length, 1);
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /не удалось остановить исполнителя/,
  );

  // reconcile retries: now stop succeeds → the §5.4 decision runs
  const summary = await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
  assert.equal(fresh.status, "running");
  assert.equal(fresh.reissue_of, row.id);
  assert.ok(summary.errors.length === 0);
});

test("interrupted (non-manual reason): resume once, stalled on repeat", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "host-daemon-restarted" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });

  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 1);
  // window for the new turn opened at the interrupt (rev 15)
  assert.equal(fresh.turn_started_at, T0);
  assert.equal(fresh.first_response_at, null);
  assert.match(fresh.setup_errors, /resume-await/);
  // message to the executor + coordinator notification
  const executorMsg = h.sends.find((s) => s.threadId === "thr_e1");
  const coordMsg = h.sends.find((s) => s.threadId === "thr_coord");
  assert.ok(executorMsg, "executor resume expected");
  assert.match(JSON.stringify(executorMsg!.input), /продолжай задачу/);
  assert.ok(coordMsg, "coordinator notification expected");

  // a second interruption → stalled path
  h.eventLog.set("thr_e1", [
    ev(3, "system/thread/interrupted", T0 + 10_000, { reason: "provider-turn-idle" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_e1"]);
});

test("reconcile drives a reissue_of dispatching row to dispatch + report", async () => {
  const h = makeHarness();
  // restart between the reissue transaction and the dispatch
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );

  const summary = await h.wd.reconcile();
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.thread_id, "thr_new");
  assert.equal(h.store.get(old.id)!.status, "reissued");
  assert.equal(h.store.listActive().length, 1);
  assert.ok(
    h.calls.some((c) => c.join(" ").startsWith("tasks preset show simple-alt")),
  );
  assert.equal(h.spawnCalls.length, 1);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /перевыпуск завершён/,
  );
  assert.equal(summary.errors.length, 0);
});

test("reconcile: refused reissue dispatch → new row failed + lost-reissue report", async () => {
  const h = makeHarness({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return { exitCode: 1, stdout: "", stderr: "preset gone" };
      if (key.startsWith("tasks threads"))
        return ok(JSON.stringify({ taskThreads: [] }));
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );

  await h.wd.reconcile();
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.status, "failed"); // kept, not removed
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /перевыпуск потерян/,
  );
});

test("turn.failed category upgrades a premature failed to quota + hold", async () => {
  // the first stop fails → the premature `failed` is still standing when
  // the typed category arrives (autoFallback reissues `failed` on its own)
  const h = makeHarness({ stopFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // race: thread.failed lands first with a non-pattern error text
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  assert.equal(h.store.get(row.id)!.status, "failed");
  // then turn.failed arrives carrying the typed signal
  await h.wd.onTurnFailed({
    threadId: "thr_e1",
    errorInfo: { category: "rate-limit" },
  });
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("zen"));
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
});

test("provider/error with willRetry=true is not a quota", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "provider/error", T0, {
      message: "rate limit 429, retrying",
      willRetry: true,
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(h.store.heldGroups(h.getNow()).size, 0);
});

test("provider/error with errorInfo.category is a quota", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "provider/error", T0, {
      message: "nope",
      errorInfo: { category: "billing" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.equal(h.store.get(row.id)!.status, "quota");
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
});

test("status is written before the stop call (§5.3 order)", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.deepEqual(h.statusAtStop, ["stalled"]); // not "running"
  assert.equal(h.store.get(row.id)!.status, "stalled");
});

test("manual-stop interrupt recovered from the journal after restart", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  // interrupt already consumed in an earlier life: last_seq moved past it,
  // the in-memory flag (lost on restart) is empty
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(5, "system/thread/interrupted", T0 - 500, { reason: "manual-stop" }),
  ]);
  h.store.advanceLastSeq(row.id, 5);
  h.store.setTurnStarted(row.id, T0 - 1000);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "cancelled");
});

test("idle with archivedAt → cancelled (evaluateIdle tombstones)", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle", { archivedAt: T0 }));
  await h.wd.onThreadIdle(dto("thr_e1", "idle", { archivedAt: T0 }));
  assert.equal(h.store.get(row.id)!.status, "cancelled");
});

test("store.reissue refuses non-stalled sources and double reissues", async () => {
  const h = makeHarness();
  const running = h.insertActive({ taskKey: "PLUG-7" });
  assert.equal(
    h.store.reissue(running.id, {
      route: "simple-alt",
      preset: "p",
      provider: "p",
    }),
    undefined,
  );
  h.store.setStatus(running.id, "stalled");
  const next = h.store.reissue(running.id, {
    route: "simple-alt",
    preset: "p",
    provider: "p",
  })!;
  assert.equal(next.reissue_of, running.id);
  // already reissued — a second call must not produce another row
  assert.equal(
    h.store.reissue(running.id, { route: "x", preset: "x", provider: "x" }),
    undefined,
  );
  assert.equal(
    h.store.list().filter((r) => r.task_key === "PLUG-7").length,
    2,
  );
});

test("reissue route choice starts after the current route", async () => {
  const h = makeHarness();
  // delegated explicitly to simple-alt (second in chain); a stall must not
  // walk back to the earlier `simple`
  const row = h.insertActive({ threadId: "thr_e1", route: "simple-alt", preset: "simple-alt", provider: "agy" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.equal(h.store.listActive().length, 0); // no route after simple-alt
  assert.match(JSON.stringify(h.sends[0]!.input), /перевыпуск за координатором/);
});

// ── Доработка №2 по ревью PLUG-145 / спека rev 15 ───────────────────────

test("interrupted + resume send failed → pending resume stalls it", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  // threads.send to the executor fails; the nudge never lands
  const origSend = (h as never as Record<string, unknown>);
  void origSend;
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "host-daemon-restarted" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.match(h.store.get(row.id)!.setup_errors, /resume-await/);

  // no new turn, idle, empty queue → repeat interruption → stalled
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "stalled");
});

test("pending resume caught by checkTimers and by reconcile", async () => {
  // checkTimers path
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.queues.set("thr_e1", []);
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000); // past firstResponseSeconds=30
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");

  // reconcile path — same state, second harness
  const h2 = makeHarness();
  const row2 = h2.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h2.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h2.queues.set("thr_e1", []);
  h2.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
  ]);
  await h2.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h2.setNow(T0 + 31_000);
  await h2.wd.reconcile();
  assert.equal(h2.store.get(row2.id)!.status, "stalled");
});

test("resumed turn starting clears resume-await (normal lifecycle resumes)", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  // the provider starts the new turn on its own
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
    ev(2, "turn/started", T0 + 2000),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.doesNotMatch(fresh.setup_errors, /resume-await/);
  h.setNow(T0 + 40_000);
  await h.wd.checkTimers();
  // window reopened, no response → stalled → §5.4 reissue (autoFallback)
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

test("reissue conflict with a manual active delegation → one message, no retries", async () => {
  const h = makeHarness({ stopFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers(); // stop failed → stalled + watchdog-stop
  assert.equal(h.store.get(row.id)!.status, "stalled");
  // coordinator re-delegates manually while the stop was retrying
  const manual = h.insertActive({
    taskKey: "PLUG-1",
    threadId: "thr_m",
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  });
  h.threadDtos.set("thr_m", dto("thr_m", "active")); // stays alive in reconcile
  // reconcile confirms the stop → reissue hits the unique index
  await h.wd.reconcile();
  const old = h.store.get(row.id)!;
  assert.equal(old.status, "stalled"); // kept — not reissued
  assert.match(old.setup_errors, /reissue-conflict/);
  const msgs = h.sends.filter((s) =>
    JSON.stringify(s.input).includes("уже есть активное"),
  );
  assert.equal(msgs.length, 1);
  // reconcile does not re-attempt and does not re-message
  await h.wd.reconcile();
  const msgs2 = h.sends.filter((s) =>
    JSON.stringify(s.input).includes("уже есть активное"),
  );
  assert.equal(msgs2.length, 1);
  assert.equal(h.store.get(manual.id)!.status, "running");
});

test("instant reissue dispatch refused → new row failed + lost-reissue report", async () => {
  const h = makeHarness({
    spawnThrow: () => Object.assign(new Error("provider off"), { status: 400, code: "invalid_params" }),
  });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const children = h.store.listByStatuses(["failed"]);
  assert.equal(children.length, 1);
  assert.equal(children[0]!.reissue_of, row.id);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /перевыпуск потерян/,
  );
});

test("10 failed stops → retry-exhausted + one escalation message", async () => {
  const h = makeHarness({ stopFails: 99 });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");

  for (let i = 0; i < 10; i++) await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.match(fresh.setup_errors, /retry-exhausted/);
  const exhausted = h.sends.filter((s) =>
    JSON.stringify(s.input).includes("исчерпан предел повторов"),
  );
  assert.equal(exhausted.length, 1);
  assert.match(JSON.stringify(exhausted[0]!.input), /orchestrator cancel/);
  // §7: the message carries the last real error, not a dash
  assert.match(JSON.stringify(exhausted[0]!.input), /stop failed \(test\)/);

  // retries stopped for good
  const callsBefore = h.stops.length;
  await h.wd.reconcile();
  assert.equal(h.stops.length, callsBefore);
});

test("turn/completed with a quota-pattern error → quota (not silent)", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/completed", T0, {
      error: { message: "insufficient credits" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.equal(h.store.get(row.id)!.status, "quota");
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
});

test("findTaskThreadId: dated candidates win; undatable ones still count", async () => {
  const cli: BbCli = {
    run: async (args) => {
      if (args.join(" ").startsWith("tasks threads"))
        return ok(
          JSON.stringify({
            taskThreads: [
              { threadId: "thr_nan", attachedAt: "garbage" },
              { threadId: "thr_late", attachedAt: new Date(T0 + 5000).toISOString() },
              { threadId: "thr_first", attachedAt: new Date(T0 + 1000).toISOString() },
            ],
          }),
        );
      return ok();
    },
  };
  const id = await findTaskThreadId(cli, "PLUG-1", T0);
  assert.equal(id, "thr_first"); // earliest provable candidate wins

  // §5.4 rev 15: a thread whose attachedAt does not parse is still a
  // task thread — taking it beats a duplicate dispatch
  const cli2: BbCli = {
    run: async (args) =>
      args.join(" ").startsWith("tasks threads")
        ? ok(
            JSON.stringify({
              taskThreads: [{ threadId: "thr_only", attachedAt: "??" }],
            }),
          )
        : ok(),
  };
  assert.equal(await findTaskThreadId(cli2, "PLUG-1", T0), "thr_only");
});

test("reconcile: undatable attachedAt relinks instead of a second dispatch", async () => {
  const h = makeHarness({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks threads"))
        return ok(
          JSON.stringify({
            taskThreads: [{ threadId: "thr_undated", attachedAt: "garbage" }],
          }),
        );
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );
  h.store.addSetupError(row2.id, "own-spawn", "свой запуск недоступен: test");
  await h.wd.reconcile();
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.thread_id, "thr_undated"); // relinked, not re-dispatched
  assert.equal(fresh.status, "running");
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no second dispatch allowed",
  );
});

test("relink + finalize resets retry_count (Н4 оговорка)", async () => {
  let failLookup = true;
  const h = makeHarness({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks threads"))
        return failLookup
          ? { exitCode: 1, stdout: "", stderr: "api down" }
          : ok(
              JSON.stringify({
                taskThreads: [
                  { threadId: "thr_e2", attachedAt: new Date(T0).toISOString() },
                ],
              }),
            );
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );
  h.store.addSetupError(row2.id, "own-spawn", "свой запуск недоступен: test");
  await h.wd.reconcile(); // lookup fails → retry_count = 1
  assert.equal(h.store.get(row2.id)!.retry_count, 1);
  assert.match(h.store.get(row2.id)!.setup_errors, /retry-last-error/);
  failLookup = false;
  await h.wd.reconcile(); // relink + finalize → resolved
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.retry_count, 0);
  assert.doesNotMatch(fresh.setup_errors, /retry-last-error/);
});

test("setup_errors never duplicates the same step+message", async () => {
  const h = makeHarness();
  const row = h.insertActive();
  h.store.addSetupError(row.id, "watchdog-stop", "same failure");
  h.store.addSetupError(row.id, "watchdog-stop", "same failure");
  h.store.addSetupError(row.id, "watchdog-stop", "different failure");
  const parsed = JSON.parse(h.store.get(row.id)!.setup_errors) as {
    step: string;
    message: string;
  }[];
  assert.deepEqual(parsed, [
    { step: "watchdog-stop", message: "same failure" },
    { step: "watchdog-stop", message: "different failure" },
  ]);
});

test("bypass-settled stops the options check (Н6 следствие)", async () => {
  const h = makeHarness({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return ok(JSON.stringify({ preset: { permissionMode: "full" } }));
      if (key.startsWith("thread options thr_e1 --json"))
        return ok(
          JSON.stringify({
            options: [
              { id: "mode", value: "bypass", values: [{ id: "bypass" }] },
            ],
          }),
        );
      return undefined;
    },
  });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.queues.set("thr_e1", [{ id: "q1" }]); // keeps it running past idle eval
  await h.wd.reconcile(); // settles: options reported → marker recorded
  assert.match(h.store.get(row.id)!.setup_errors, /bypass-settled/);
  const optionsCalls = () =>
    h.calls.filter(
      (c) =>
        c.join(" ").startsWith("thread options") ||
        c.join(" ").startsWith("tasks preset show"),
    ).length;
  const before = optionsCalls();
  await h.wd.reconcile(); // settled → no more CLI for the bypass check
  assert.equal(optionsCalls(), before);
});


test("findTaskThreadId: dated-but-old entries never win the fallback (Н7)", async () => {
  const mk = (taskThreads: unknown[]): BbCli => ({
    run: async (args) =>
      args.join(" ").startsWith("tasks threads")
        ? ok(JSON.stringify({ taskThreads }))
        : ok(),
  });
  const older = new Date(T0 - 60_000).toISOString();
  // a dated-old entry first, then an undated one → the undated wins
  assert.equal(
    await findTaskThreadId(
      mk([
        { threadId: "thr_old", attachedAt: older },
        { threadId: "thr_undated", attachedAt: "garbage" },
      ]),
      "PLUG-1",
      T0,
    ),
    "thr_undated",
  );
  // only a dated-old entry → null, never the predecessor's thread
  assert.equal(
    await findTaskThreadId(
      mk([{ threadId: "thr_old", attachedAt: older }]),
      "PLUG-1",
      T0,
    ),
    null,
  );
  // a fresh dated entry beats the undated one entirely
  assert.equal(
    await findTaskThreadId(
      mk([
        { threadId: "thr_old", attachedAt: older },
        { threadId: "thr_fresh", attachedAt: new Date(T0 + 1000).toISOString() },
        { threadId: "thr_undated", attachedAt: "garbage" },
      ]),
      "PLUG-1",
      T0,
    ),
    "thr_fresh",
  );
});

// ── Доработка по ревью PLUG-148 ────────────────────────────────────────

test("retry-exhausted on доведение перевыпуска quotes that action's error", async () => {
  const h = makeHarness({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks threads"))
        return { exitCode: 1, stdout: "", stderr: "tasks api down" };
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );
  h.store.addSetupError(row2.id, "own-spawn", "свой запуск недоступен: test");
  for (let i = 0; i < 10; i++) await h.wd.reconcile();
  const exhausted = h.sends.filter((s) =>
    JSON.stringify(s.input).includes("исчерпан предел повторов"),
  );
  assert.equal(exhausted.length, 1);
  const msg = JSON.stringify(exhausted[0]!.input);
  assert.match(msg, /доведение перевыпуска/);
  assert.match(msg, /tasks api down/); // the action's own last error, not "—"
});

test("unconfirmed stop on quota: the reissue report keeps the quota reason", async () => {
  const h = makeHarness({ stopFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    // §16.1: text quota is a verdict only when the turn ENDED with an
    // error — a turn/completed error carries it.
    ev(1, "turn/completed", T0, {
      error: { message: "insufficient credits" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  const quota = h.store.get(row.id)!;
  assert.equal(quota.status, "quota");
  assert.match(quota.setup_errors, /watchdog-stop/);
  assert.match(quota.setup_errors, /outcome-detail/);

  await h.wd.reconcile(); // the second stop confirms → the §5.4 decision
  assert.equal(h.store.get(row.id)!.status, "reissued");
  const msg = JSON.stringify(h.sends.at(-1)!.input);
  assert.match(msg, /insufficient credits/);
  assert.match(msg, /перевыпущено на simple-alt/);
});

test("approval message names the deny command too (§5.3 rev 17)", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  await h.wd.onInteractionPending(dto("thr_e1", "active"), {
    id: "int_9",
    payload: { kind: "approval", subject: { command: "rm -rf /tmp/x" } },
  });
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /interactions approve\|deny\|grant\|answer\|respond int_9 thr_e1/,
  );
});

// ── Доработка по приёмке PLUG-149 / спека rev 18 ───────────────────────

test("events.list failure past the window: no stalled, no stop; a late response cancels", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);

  // journal unreadable → no stalled decision, no threads.stop (rev 18)
  h.eventsBlocked.add("thr_e1");
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.deepEqual(h.stops, []);
  await h.wd.checkTimers(); // the next pass re-tries, still nothing
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.deepEqual(h.stops, []);

  // reading recovered; a response in the journal cancels the decision
  h.eventsBlocked.delete("thr_e1");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "item/agentMessage/delta", T0 + 20_000, { text: "hi" }),
  ]);
  await h.wd.checkTimers();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.first_response_at, T0 + 20_000);
  assert.deepEqual(h.stops, []);
});

test("resume window with an unreadable journal: decision deferred, not stalled", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.queues.set("thr_e1", []);
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.match(h.store.get(row.id)!.setup_errors, /resume-await/);
  h.setNow(T0 + 31_000); // past the resume window

  h.eventsBlocked.add("thr_e1");
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "running"); // deferred
  assert.deepEqual(h.stops, []);

  // journal readable again, still no new turn → stalled as before
  h.eventsBlocked.delete("thr_e1");
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_e1"]);
});

test("idle with an unreadable journal stays running — no done/cancelled", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.store.setTurnStarted(row.id, T0 - 1000);
  h.queues.set("thr_e1", []); // empty queue would mean done — if readable
  h.eventsBlocked.add("thr_e1");
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  // reconcile follows the same rule
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "running");

  // once the journal reads again, the usual done applies
  h.eventsBlocked.delete("thr_e1");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
});

// ── PLUG-150 / спека rev 19: исход `unavailable` ───────────────────────

test("unavailable: thread.start failed before the first turn → reissue + route hold, no stop", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / Invalid params: model not found: acme-9",
  );

  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.stops, []); // executor never ran — no threads.stop
  const held = h.store.heldGroups(h.getNow());
  assert.ok(held.has("simple"), "the route NAME is held, not the quota group");
  assert.ok(!held.has("zen"));
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
  assert.equal(fresh.status, "running");
  assert.equal(fresh.reissue_of, row.id);
  assert.match(h.store.get(row.id)!.setup_errors, /маршрут недоступен/);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /маршрут недоступен.*перевыпущено на simple-alt/,
  );
});

test("unavailable: 'model not found' in the journal error text → same path", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.eventLog.set("thr_e1", [
    ev(1, "provider/error", T0, { message: "model not found: gpt-x" }),
  ]);
  await h.wd.onThreadFailed(dto("thr_e1", "error"), null);

  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.stops, []);
  assert.ok(h.store.heldGroups(h.getNow()).has("simple"));
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

test("unavailable without autoFallback → stalled, coordinator reissues by hand", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / Invalid params: model not found: x",
  );

  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "stalled");
  assert.deepEqual(h.stops, []);
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
  assert.equal(h.store.listActive().length, 0);
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no dispatch expected",
  );
  assert.match(
    JSON.stringify(h.sends[0]!.input),
    /маршрут недоступен.*перевыпуск за координатором/,
  );
});

test("ordinary error after the first turn → failed as before (no hold, no reissue)", async () => {
  // strict level: autoFallback off, so `failed` stays terminal (§5.4 r23)
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");

  assert.equal(h.store.get(row.id)!.status, "failed");
  assert.equal(h.store.heldGroups(h.getNow()).size, 0);
  assert.equal(h.store.listActive().length, 0);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /завершился с ошибкой.*provider blew up/,
  );
});

test("start-failure text after a begun turn is not unavailable → failed", async () => {
  // the thread.start-failed marker only counts while no turn ever started;
  // strict level keeps `failed` terminal (autoFallback off)
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / connection reset",
  );
  assert.equal(h.store.get(row.id)!.status, "failed");
  assert.equal(h.store.heldGroups(h.getNow()).size, 0);
});

test("unavailablePatterns from the policy extend the built-in list", async () => {
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    levels: {
      simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    },
    routes: {
      simple: {
        preset: "simple",
        provider: "acp-opencode",
        unavailablePatterns: ["model retired upstream"],
      },
      "simple-alt": { preset: "simple-alt", provider: "agy" },
    },
  });
  const h = makeHarness({ policyText: policy });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "model retired upstream");

  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

test("quota is checked before unavailable: both signals → quota path", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "rate limit while loading model not found",
  );

  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.stops, ["thr_e1"]); // quota does stop — unavailable does not
  const held = h.store.heldGroups(h.getNow());
  assert.ok(held.has("zen")); // the quota GROUP, not the route name
  assert.ok(!held.has("simple"));
});

// ── PLUG-150 ревью: находки 1–4 ────────────────────────────────────────

const POLICY_THREE_ROUTES = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  firstResponseSeconds: 30,
  levels: { lvl: { chain: ["a", "b", "c"], autoFallback: true } },
  routes: {
    a: { preset: "simple", provider: "p" },
    b: { preset: "simple-alt", provider: "p", quotaGroup: "g1" },
    c: { preset: "strict", provider: "p" },
  },
});

test("reissue skips a name-held route sitting after the current one", async () => {
  const h = makeHarness({ policyText: POLICY_THREE_ROUTES });
  // name-hold on "b" while its quotaGroup "g1" is free — only the §5.3
  // route-name check can skip it
  h.store.hold("b", h.getNow() + 15 * 60 * 1000, "route unavailable");
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "a",
    preset: "simple",
    provider: "p",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "c"); // "b" skipped via the name hold
});

test("reissue dispatch refused with a removed model → hold + chain continues", async () => {
  let presetReads = 0;
  const h = makeHarness({
    policyText: POLICY_THREE_ROUTES,
    cli: (args) => {
      if (args.slice(0, 4).join(" ") === "tasks preset show simple-alt" && ++presetReads > 1)
        return { exitCode: 1, stdout: "", stderr: "model not found: b-9" };
      return undefined;
    },
  });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "a",
    preset: "simple",
    provider: "p",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / Invalid params: model not found: a-1",
  );

  const held = h.store.heldGroups(h.getNow());
  assert.ok(held.has("a") && held.has("b"), "both refused routes on hold");
  assert.ok(!held.has("g1"), "the quota GROUP is not held — names are");
  const mid = h.store.list().find((r) => r.route === "b")!;
  assert.equal(mid.status, "reissued"); // unavailable → stalled → reissued onward
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "c");
  assert.equal(fresh.status, "running");
  assert.equal(fresh.reissue_of, mid.id);
  assert.deepEqual(h.stops, []);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /перевыпущено на c/,
  );
});

test("reconcile: reissue dispatch refused with a removed model → hold + next route", async () => {
  const h = makeHarness({
    policyText: POLICY_THREE_ROUTES,
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show simple-alt"))
        return { exitCode: 1, stdout: "", stderr: "model not found: b-9" };
      return undefined;
    },
  });
  const old = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "a",
    preset: "simple",
    provider: "p",
  });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "b",
    preset: "simple-alt",
    provider: "p",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );

  await h.wd.reconcile();
  const mid = h.store.get(row2.id)!;
  assert.equal(mid.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("b"));
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "c");
  assert.equal(fresh.status, "running");
});

test("start-failure after a pre-first-turn interrupt is still unavailable", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // interrupt before any turn → resume sent, turn_started_at now marks the
  // resume window, not a real turn
  h.eventLog.set("thr_e1", [
    ev(1, "system/thread/interrupted", T0, { reason: "host-daemon-restarted" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  assert.match(h.store.get(row.id)!.setup_errors, /resume-await/);
  assert.notEqual(h.store.get(row.id)!.turn_started_at, null);

  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / connection refused",
  );
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("simple"));
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

test("a later thread.failed upgrades a premature failed to unavailable", async () => {
  // the first stop fails, so the premature `failed` is still standing when
  // the stronger signal arrives (§5.4 r23: autoFallback reissues `failed`)
  const h = makeHarness({ stopFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // race: thread.failed lands first with a non-pattern error text
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  assert.equal(h.store.get(row.id)!.status, "failed");
  // then the same failure arrives carrying the removed-model signal
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "Command thread.start failed / Invalid params: model not found: x",
  );
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("simple"));
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

// ── rev 23: failed → reissue, errored, per-route window, round result ───

test("§5.4 r23: failed reissues to the next route under autoFallback (503 no capacity)", async () => {
  // the live case behind ADR-0024: a reviewer died with "503 UNAVAILABLE:
  // No capacity available" and the row stayed `failed` forever
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "503 UNAVAILABLE: No capacity available",
  );
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.stops, ["thr_e1"]);
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
  assert.equal(fresh.reissue_of, row.id);
  // §4.1 r23: a reissue retries the SAME round, it does not open a new one
  assert.equal(fresh.round, row.round);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /завершился с ошибкой.*перевыпущено на simple-alt/,
  );
});

test("§2 rule 4: routes.*.firstResponseSeconds overrides the global window", async () => {
  const h = makeHarness({
    policyText: JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
      firstResponseSeconds: 30,
      levels: { simple: { chain: ["simple"], autoFallback: true } },
      routes: {
        simple: {
          preset: "simple",
          provider: "p",
          firstResponseSeconds: 300,
        },
      },
    }),
  });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000); // past the global 30s, inside the route's 300s
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "running");
  h.setNow(T0 + 301_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "stalled");
});

test("§5.3 r23: a turn that ended with an error at idle → continue + coordinator line", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "tool exploded" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 1);
  const toExec = h.sends.find((s) => s.threadId === "thr_e1")!;
  assert.match(
    JSON.stringify(toExec.input),
    /оборвался ошибкой.*tool exploded.*Продолжай/,
  );
  const toCoord = h.sends.find((s) => s.threadId === "thr_coord")!;
  assert.match(JSON.stringify(toCoord.input), /оборвался ошибкой/);
});

test("§5.3 r23: a repeat errored → failed → autoFallback reissue", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "tool exploded" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  // the resumed turn also ends with an error
  h.eventLog.get("thr_e1")!.push(
    ev(3, "turn/started", T0 + 1000),
    ev(4, "provider/error", T0 + 1500, { message: "tool exploded again" }),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 4 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
  assert.equal(fresh.reissue_of, row.id);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /завершился с ошибкой.*перевыпущено на simple-alt/,
  );
});

test("§5.3 r23: a mid-turn tool error followed by response events is done, not errored", async () => {
  // the sample case: provider/error mid-turn, then twenty more minutes of
  // work — NOT an outcome
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "tool exploded" }),
    ev(3, "item/agentMessage/delta", T0 + 600, { delta: "working on it" }),
    ev(4, "item/completed", T0 + 700, { item: { type: "agentMessage" } }),
    ev(5, "turn/completed", T0 + 800, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 5 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.equal(
    h.sends.filter((s) => s.threadId === "thr_e1").length,
    0,
    "no resume nudge for a clean turn",
  );
});

test("§5.3 r23: turn/completed with a non-completed status → errored resume", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, { status: "failed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 1);
  const toExec = h.sends.find((s) => s.threadId === "thr_e1")!;
  assert.match(JSON.stringify(toExec.input), /оборвался ошибкой/);
});

test("§5.3 r23: a clean turn/completed → done", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
});

test("§5.3 r23: a quota text in the errored path → quota, not a resume", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn.failed", T0 + 500, { message: "429 rate limit exceeded" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("zen"));
});

test("§5.3 r23: a removed-model text at the turn's end → stalled + route hold + reissue", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, {
      status: "failed",
      error: { message: "model not found: m-1" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.ok(h.store.heldGroups(h.getNow()).has("simple")); // route name held
});

test("§5.3 r23: an errored resume that lifts no turn within the window → failed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "tool exploded" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  // the resume never lifted a turn; the thread went quiet past the window
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(h.store.listActive()[0]!.route, "simple-alt");
});

// ── §4.1 round result at done (real git repo in a temp dir) ─────────────

const git = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** §50.2 п.1: git whose exit code is the answer. */
const realGitResult = async (repo: string, args: string[]) => {
  const res = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
};

function makeExecutorRepo(opts: { commits?: number; dirty?: boolean } = {}) {
  const repo = makeTempDir("round-");
  execFileSync("git", ["init", repo]);
  git(repo, ["config", "user.email", "a@b.c"]);
  git(repo, ["config", "user.name", "T"]);
  writeFileSync(join(repo, "a.txt"), "1");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  git(repo, ["checkout", "-b", "exec-branch"]);
  for (let i = 0; i < (opts.commits ?? 1); i++) {
    writeFileSync(join(repo, `w${i}.txt`), String(i));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", `work ${i}`]);
  }
  if (opts.dirty) writeFileSync(join(repo, "dirty.txt"), "x");
  return repo;
}

const roundDeps = (repo: string, branchName = "exec-branch") => ({
  environment: async () => ({
    id: "env_1",
    path: repo,
    branchName,
    mergeBaseBranch: "master",
  }),
  git: async (r: string, args: string[]) => git(r, args),
  gitResult: realGitResult,
});

async function runToDone(h: ReturnType<typeof makeHarness>) {
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  // §16.5 one channel: a live coordinator receives the result message
  // (the round doubts ride it, PLUG-184 M12).
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  return row;
}

test("§4.1: done collects the round result — branch, sha, commits, clean", async () => {
  const repo = makeExecutorRepo({ commits: 2 });
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const h = makeHarness({ round: roundDeps(repo) });
  const row = await runToDone(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_env_id, "env_1");
  assert.equal(fresh.result_branch, "exec-branch");
  assert.equal(fresh.result_sha, sha);
  assert.equal(fresh.result_commits, 2);
  assert.equal(fresh.result_dirty, 0);
  assert.equal(
    h.sends.filter((s) => /сомнителен/.test(JSON.stringify(s.input))).length,
    0,
    "a clean result sends no warning",
  );
});

async function finishExecutorTurn(h: ReturnType<typeof makeHarness>, startSeq: number) {
  h.eventLog.get("thr_e1")!.push(
    ev(startSeq, "turn/started", T0 + startSeq * 20),
    ev(startSeq + 1, "turn/completed", T0 + startSeq * 20 + 10, { status: "completed" }),
  );
  await idleOnce(h, "thr_e1", startSeq + 1);
}

test("PLUG-556: a dirty executor receives a reminder before done and can finish the same round", async () => {
  const repo = makeExecutorRepo({ commits: 1, dirty: true });
  const h = makeHarness({ round: roundDeps(repo) });
  const send = h.threads.send;
  h.threads.send = async (input) => {
    if (input.threadId === "thr_e1") {
      h.eventLog.get("thr_e1")!.push(ev(3, "turn/started", T0 + 20));
    }
    return send(input);
  };
  const row = await runToDone(h);
  const marker = () => h.store.findSetupError(h.store.get(row.id)!, "prefinish-nudge")?.message;
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(marker(), "1:2", "journal tip predates the turn started by send");
  assert.equal(h.store.get(row.id)!.result_sha, null);
  assert.match(JSON.stringify(h.sends.find((entry) => entry.threadId === "thr_e1")), /грязная.*1 из 2/);
  assert.equal(h.sends.filter((entry) => entry.threadId === "thr_coord").length, 1);

  git(repo, ["add", "dirty.txt"]);
  git(repo, ["commit", "-m", "finish executor work"]);
  h.eventLog.get("thr_e1")!.push(ev(4, "turn/completed", T0 + 40, { status: "completed" }));
  await idleOnce(h, "thr_e1", 4);
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_dirty, 0);
  assert.equal(h.store.findSetupError(fresh, "round-problems"), undefined);
  assert.equal(h.store.listEvents("delegation.done").length, 1);
});

test("§4.1 (PLUG-250): untracked node_modules — dir or symlink — is not «dirty»", async () => {
  for (const kind of ["dir", "link"] as const) {
    const repo = makeExecutorRepo({ commits: 1 });
    if (kind === "dir") {
      mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(repo, "node_modules", "dep", "x.js"), "x");
    } else {
      symlinkSync("shared-store", join(repo, "node_modules"));
    }
    const h = makeHarness({ round: roundDeps(repo) });
    const row = await runToDone(h);
    await settleResults(h);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.result_dirty, 0, `node_modules ${kind} is clean`);
    assert.doesNotMatch(fresh.setup_errors, /грязная|round-problems/);
  }
  // …while a real untracked file next to node_modules still counts
  const repo = makeExecutorRepo({ commits: 1 });
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  writeFileSync(join(repo, "dirty.txt"), "x");
  const h = makeHarness({ round: roundDeps(repo) });
  h.outputs.set("thr_e1", "Без коммита: жду решения координатора");
  const row = await runToDone(h);
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_dirty, 1);
  assert.equal(h.sends.some((entry) => entry.threadId === "thr_e1"), false);
});

test("PLUG-556: two reminders at most, with a completed new turn after each", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = await runToDone(h);
  assert.equal(h.store.get(row.id)!.status, "running");
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.sends.filter((entry) => entry.threadId === "thr_e1").length, 1);
  await finishExecutorTurn(h, 3);
  assert.equal(h.store.findSetupError(h.store.get(row.id)!, "prefinish-nudge")?.message, "2:4");
  assert.equal(JSON.parse(h.store.get(row.id)!.setup_errors)
    .filter((entry: { step: string }) => entry.step === "prefinish-nudge").length, 1);
  await idleOnce(h, "thr_e1", 4);
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(h.sends.filter((entry) => entry.threadId === "thr_e1").length, 2);
  assert.equal(h.sends.filter((entry) => entry.threadId === "thr_coord").length, 1);
  await finishExecutorTurn(h, 5);
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_commits, 0);
  assert.match(h.store.findSetupError(fresh, "round-problems")!.message, /коммитов нет.*напоминаний исполнителю: 2/);
  assert.equal(h.store.listEvents("delegation.done").length, 1);
});

test("PLUG-556: no journal tip waits and a failed send falls through to the round result", async () => {
  const round = roundDeps(makeExecutorRepo({ commits: 0 }));
  const withoutTip = makeHarness({
    round,
    eventsListFail: (args) => args.order === "desc" && args.limit === "1" && !args.types,
  });
  const waiting = await runToDone(withoutTip);
  assert.equal(withoutTip.store.get(waiting.id)!.status, "running");
  assert.equal(withoutTip.sends.length, 0);
  assert.equal(withoutTip.store.findSetupError(withoutTip.store.get(waiting.id)!, "prefinish-nudge"), undefined);

  const cannotSend = makeHarness({ round, sendFails: 1 });
  const done = await runToDone(cannotSend);
  const result = cannotSend.store.get(done.id)!;
  assert.equal(result.status, "done");
  assert.equal(cannotSend.store.findSetupError(result, "prefinish-nudge"), undefined);
  assert.match(cannotSend.store.findSetupError(result, "resume-send")!.message, /send failed/);
});

test("PLUG-556: prefinishNudge suppresses executor and coordinator sends on coordinator-cancel / coordinator-cancel-pending", async () => {
  for (const mark of ["coordinator-cancel", "coordinator-cancel-pending"] as const) {
    // (a) Mark already present before prefinishNudge starts
    const repoEarly = makeExecutorRepo({ commits: 0, dirty: true });
    let envProbed = false;
    const hEarly = makeHarness({
      round: {
        ...roundDeps(repoEarly),
        environment: async () => {
          envProbed = true;
          return roundDeps(repoEarly).environment();
        },
      },
    });
    const rowEarly = hEarly.insertActive({ threadId: "thr_e1", route: "simple" });
    hEarly.store.addSetupError(rowEarly.id, mark, "cancelled by coordinator");
    hEarly.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    hEarly.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    hEarly.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(hEarly, "thr_e1", 2);
    assert.equal(envProbed, false, `${mark}: early check skips probeRoundResult`);
    assert.equal(hEarly.sends.length, 0, `${mark}: no sends to executor or coordinator`);
    assert.equal(hEarly.store.get(rowEarly.id)!.status, "running", `${mark}: stays running`);
    assert.equal(hEarly.store.findSetupError(hEarly.store.get(rowEarly.id)!, "prefinish-nudge"), undefined);

    // (b) Mark arrives mid-prefinishNudge right before sendToExecutor
    const repoRace = makeExecutorRepo({ commits: 0, dirty: true });
    const hRace = makeHarness({ round: roundDeps(repoRace) });
    const rowRace = hRace.insertActive({ threadId: "thr_e1", route: "simple" });
    const origOutput = hRace.threads.output;
    hRace.threads.output = async (input) => {
      hRace.store.addSetupError(rowRace.id, mark, "raced cancel");
      return origOutput(input);
    };
    hRace.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    hRace.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    hRace.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(hRace, "thr_e1", 2);
    assert.equal(hRace.sends.length, 0, `${mark}: re-read before sendToExecutor blocks executor & coordinator sends`);
    assert.equal(hRace.store.get(rowRace.id)!.status, "running", `${mark}: stays running after race`);
    assert.equal(hRace.store.findSetupError(hRace.store.get(rowRace.id)!, "prefinish-nudge"), undefined);

    // (c) Mark arrives during sendToExecutor — coordinator notification suppressed
    const repoMidSend = makeExecutorRepo({ commits: 0, dirty: true });
    const hMidSend = makeHarness({ round: roundDeps(repoMidSend) });
    const rowMidSend = hMidSend.insertActive({ threadId: "thr_e1", route: "simple" });
    const origSend = hMidSend.threads.send;
    hMidSend.threads.send = async (input) => {
      if (input.threadId === "thr_e1") {
        hMidSend.store.addSetupError(rowMidSend.id, mark, "raced during send");
      }
      return origSend(input);
    };
    hMidSend.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    hMidSend.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    hMidSend.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(hMidSend, "thr_e1", 2);
    assert.equal(
      hMidSend.sends.filter((s) => s.threadId === "thr_coord").length,
      0,
      `${mark}: coordinator send suppressed when mark arrives during sendToExecutor`,
    );
  }
});

test("PLUG-556 (§45.8 п.1 д): no prefinish nudge for no_code, auditor/researcher/architect roles, remote row, commits=null, or null probe", async () => {
  const dirtyZeroRepo = makeExecutorRepo({ commits: 0, dirty: true });

  // 1. no_code with dirty copy & 0 commits
  {
    const h = makeHarness({ round: roundDeps(dirtyZeroRepo) });
    const row = h.insertActive({ threadId: "thr_e1", route: "simple", noCode: true });
    h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    // §53.5: a no-code round answers to its report marker, never to the
    // commits and the dirty copy.
    h.outputs.set("thr_e1", "Итог без кода: проверил");
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", "no_code finishes directly");
    assert.equal(h.sends.filter((s) => s.threadId === "thr_e1").length, 0);
    assert.equal(h.store.findSetupError(h.store.get(row.id)!, "prefinish-nudge"), undefined);
  }

  // 2. Non-executor roles: auditor (review), researcher (research), architect (architect)
  const rolePolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb"],
    firstResponseSeconds: 30,
    maxRunSeconds: 300,
    levels: {
      simple: { chain: ["simple"], autoFallback: true },
      review: { role: "auditor", chain: ["simple"], autoFallback: false },
      research: { role: "researcher", chain: ["simple"], autoFallback: false },
      architect: { role: "architect", chain: ["simple"], autoFallback: false },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode" },
    },
  });
  for (const level of ["review", "research", "architect"] as const) {
    const h = makeHarness({ policyText: rolePolicy, round: roundDeps(dirtyZeroRepo) });
    const row = h.insertActive({ threadId: "thr_e1", level, route: "simple" });
    h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    if (level === "review") {
      h.outputs.set("thr_e1", 'All good.\n{"verdict":"OK","blockers":0}');
    }
    h.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", `${level} finishes without prefinish nudge`);
    assert.equal(h.sends.filter((s) => s.threadId === "thr_e1").length, 0, `${level}: no executor nudge`);
    assert.equal(h.store.findSetupError(h.store.get(row.id)!, "prefinish-nudge"), undefined);
  }

  // 3. Remote delegation row (even dirty with 0 commits)
  {
    const remoteRepo = makeExecutorRepo({ commits: 0 });
    const anchor = git(remoteRepo, ["rev-parse", "HEAD"]);
    const host = fakeRemotePullHost({ headSha: anchor, dirty: true });
    const cacheRoot = makeTempDir("plug556-remote-cache-");
    const h = makeHarness({
      round: roundDeps(dirtyZeroRepo),
      workerPoolHealth: fakeWorkerPool(host.client, cacheRoot),
      resolveRepoRoot: async () => remoteRepo,
    });
    const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
    h.store.allocateRemoteEpoch({
      taskKey: row.task_key,
      delegationId: row.id,
      hostId: "host_w",
      nodeId: "node_w",
      baseSha: anchor,
      workspacePath: "/remote/work",
      bootId: "boot-test",
    });
    h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_e1", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", "remote row bypasses local prefinishNudge");
    assert.equal(h.sends.filter((s) => s.threadId === "thr_e1").length, 0);
    assert.equal(h.store.findSetupError(h.store.get(row.id)!, "prefinish-nudge"), undefined);
  }

  // 4. commits = null (no start anchor in reflog / continue_from, clean tree)
  {
    const cleanRepo = makeExecutorRepo({ commits: 1, dirty: false });
    git(cleanRepo, ["reflog", "expire", "--expire=now", "--all"]);
    const h = makeHarness({ round: roundDeps(cleanRepo) });
    const row = await runToDone(h);
    await settleResults(h);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", "commits=null does not nudge");
    assert.equal(fresh.result_commits, null);
    assert.equal(h.sends.filter((s) => s.threadId === "thr_e1").length, 0);
    assert.equal(h.store.findSetupError(fresh, "prefinish-nudge"), undefined);
  }

  // 5. probe = null (environment missing or git throws)
  for (const mode of ["no-env", "git-throws"] as const) {
    const h = makeHarness({
      round: mode === "no-env"
        ? {
            environment: async () => null,
            git: async (r, args) => git(r, args),
            gitResult: realGitResult,
          }
        : {
            environment: async () => ({
              id: "env_1",
              path: dirtyZeroRepo,
              branchName: "exec-branch",
              mergeBaseBranch: "master",
            }),
            git: async () => {
              throw new Error("git boom");
            },
            gitResult: async () => {
              throw new Error("git boom");
            },
          },
    });
    const row = await runToDone(h);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", `${mode}: null probe finishes directly`);
    assert.equal(h.sends.filter((s) => s.threadId === "thr_e1").length, 0);
    assert.equal(h.store.findSetupError(fresh, "prefinish-nudge"), undefined);
  }
});

test("PLUG-556 (§45.8 п.1 ж): reissued row starts prefinish-nudge counter from zero", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const h = makeHarness({ round: roundDeps(repo), dispatchThreadId: "thr_e2" });
  const row1 = await runToDone(h);
  assert.equal(h.store.findSetupError(h.store.get(row1.id)!, "prefinish-nudge")?.message, "1:2");
  await finishExecutorTurn(h, 3);
  assert.equal(h.store.findSetupError(h.store.get(row1.id)!, "prefinish-nudge")?.message, "2:4");

  // Row 1 now hits a model-unavailable error -> reissues (§5.4) to thr_e2
  h.eventLog.get("thr_e1")!.push(
    ev(5, "turn/started", T0 + 100),
    ev(6, "provider/error", T0 + 110, { error: { message: "model not found: m-1" } }),
  );
  await idleOnce(h, "thr_e1", 6);
  assert.equal(h.store.get(row1.id)!.status, "reissued");
  const row2 = h.store.listActive().find((r) => r.reissue_of === row1.id)!;
  assert.ok(row2, "reissued row exists");
  assert.equal(row2.thread_id, "thr_e2");

  // Row 2 finishes its first turn with 0 commits -> gets reminder 1 of 2 (counter from 0)
  h.sends.length = 0;
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  h.eventLog.set("thr_e2", [
    ev(1, "turn/started", T0 + 200),
    ev(2, "turn/completed", T0 + 210, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_e2", 2);
  const fresh2 = h.store.get(row2.id)!;
  assert.equal(fresh2.status, "running");
  assert.equal(h.store.findSetupError(fresh2, "prefinish-nudge")?.message, "1:2");
  const execMsg = h.sends.find((s) => s.threadId === "thr_e2");
  assert.match(JSON.stringify(execMsg), /1 из 2/);
  assert.equal(h.sends.filter((s) => s.threadId === "thr_coord").length, 1);
});

test("PLUG-556 (§45.8 п.1 и): marker 2:<seq> without a new turn does not close the row", async () => {
  const repo = makeExecutorRepo({ commits: 0, dirty: true });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setSetupError(row.id, "prefinish-nudge", "2:10");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // turn/started at seq 10 (<= 10) -> no new turn after the 2nd reminder
  h.eventLog.set("thr_e1", [
    ev(10, "turn/started", T0),
    ev(11, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_e1", 11);
  assert.equal(h.store.get(row.id)!.status, "running", "2:<seq> with lastTurnStartedSeq <= seq keeps row running");
  assert.equal(h.sends.length, 0);
  assert.equal(h.store.listEvents("delegation.done").length, 0);

  // Only once a turn starts strictly after seq 10 (seq 12 > 10) does exhaustion close the row
  h.eventLog.get("thr_e1")!.push(
    ev(12, "turn/started", T0 + 20),
    ev(13, "turn/completed", T0 + 30, { status: "completed" }),
  );
  await idleOnce(h, "thr_e1", 13);
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.match(h.store.findSetupError(fresh, "round-problems")!.message, /напоминаний исполнителю: 2/);
});

test("§4.1: a foreign branch reports to the coordinator", async () => {
  const repo = makeExecutorRepo({ commits: 1 });
  git(repo, ["checkout", "master"]); // executor left its branch
  const h = makeHarness({ round: roundDeps(repo) });
  const row = await runToDone(h);
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_branch, "master");
  const note = h.sends.find((s) =>
    /сомнителен/.test(JSON.stringify(s.input)),
  )!;
  assert.match(JSON.stringify(note.input), /master вместо exec-branch/);
});

// ── §4.1 r28 (PLUG-237): «задача без кода» исходы ─────────────────────

test("§4.1 r28: a no_code delegation with zero commits reports nothing", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const h = makeHarness({ round: roundDeps(repo) });
  h.insertActive({ threadId: "thr_e1", route: "simple", noCode: true });
  h.outputs.set("thr_e1", "Итог без кода: проверил");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.list()[0]!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_commits, 0);
  assert.doesNotMatch(fresh.setup_errors, /коммитов нет|round-problems/);
  assert.equal(
    h.sends.filter((s) => /коммитов нет/.test(JSON.stringify(s.input))).length,
    0,
    "no «коммитов нет» for a no_code result",
  );
});

test("§4.1 r28: a no_code delegation WITH commits reports them to the coordinator", async () => {
  const repo = makeExecutorRepo({ commits: 2 });
  const h = makeHarness({ round: roundDeps(repo) });
  h.insertActive({ threadId: "thr_e1", route: "simple", noCode: true });
  h.outputs.set("thr_e1", "Итог без кода: проверил");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const note = h.sends.find((s) =>
    /сомнителен/.test(JSON.stringify(s.input)),
  )!;
  assert.match(
    JSON.stringify(note.input),
    /задача без кода, но есть коммиты: 2/,
  );
});

test("§4.1 r28: a dirty copy and a foreign branch still report under no_code", async () => {
  const repo = makeExecutorRepo({ commits: 0, dirty: true });
  git(repo, ["checkout", "master"]); // executor left its branch
  const h = makeHarness({ round: roundDeps(repo) });
  h.insertActive({ threadId: "thr_e1", route: "simple", noCode: true });
  h.outputs.set("thr_e1", "Итог без кода: проверил");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const note = h.sends.find((s) =>
    /сомнителен/.test(JSON.stringify(s.input)),
  )!;
  const text = JSON.stringify(note.input);
  assert.match(text, /грязная/);
  assert.match(text, /master вместо exec-branch/);
  assert.doesNotMatch(text, /коммитов нет/);
});

test("§4.1: review-level delegations skip the result collection", async () => {
  const repo = makeExecutorRepo({ commits: 1 });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "review",
    route: "simple",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  // §17 r31: the reviewer ends with the strict JSON verdict line.
  h.outputs.set("thr_e1", '{"verdict":"OK","blockers":0}');
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_sha, null);
});

test("§4.1: a missing environment lands in setup_errors, not the outcome", async () => {
  const h = makeHarness({
    round: {
      environment: async () => null,
      git: async () => "",
      gitResult: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    },
  });
  const row = await runToDone(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.ok(
    h.store.findSetupError(fresh, "round-result"),
    "round-result setup error recorded",
  );
});

test("§5.3 r23: a trailing willRetry provider error is not errored → done", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, {
      message: "backend hiccup",
      willRetry: true,
    }),
    ev(3, "turn/completed", T0 + 600, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
});

// ── PLUG-176 review fixes: separate repeat marks, strict errored gate ───

test("§5.3 r23: errored → interrupt counts separately — first interrupt still resumes", async () => {
  // PLUG-176 #1: an errored resume bumped resume_count, so the FIRST
  // non-manual interrupt afterwards read as a repeat and stalled (or
  // reissued) a working executor. Repeats are per-outcome marks now.
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "tool exploded" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(h.store.get(row.id)!.resume_count, 1); // stats only

  // the resumed turn starts, then a first non-manual interrupt arrives —
  // it gets its own resume, not stalled
  h.eventLog.get("thr_e1")!.push(
    ev(3, "turn/started", T0 + 1000),
    ev(4, "system/thread/interrupted", T0 + 2000, {
      reason: "host-daemon-restarted",
    }),
  );
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 4 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 2);
  const toExec = h.sends.filter((s) => s.threadId === "thr_e1");
  assert.match(JSON.stringify(toExec.at(-1)!.input), /продолжай задачу/);

  // a SECOND interruption is the interrupt repeat → stalled
  h.eventLog.get("thr_e1")!.push(
    ev(5, "system/thread/interrupted", T0 + 3000, {
      reason: "provider-turn-idle",
    }),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 5 });
  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.deepEqual(h.stops, ["thr_e1"]);
});

test("§5.3 r23: interrupt → errored counts separately — first errored still resumes", async () => {
  // the other order (PLUG-176 #1): an interrupted resume must not burn
  // the errored outcome's one retry either
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "provider-turn-idle" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(h.store.get(row.id)!.resume_count, 1);

  // the resumed turn starts, then ends with an error at idle — the FIRST
  // errored verdict, so a resume, not `failed`
  h.eventLog.get("thr_e1")!.push(
    ev(3, "turn/started", T0 + 1000),
    ev(4, "provider/error", T0 + 1500, { message: "tool exploded" }),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 4 });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 2);
  const toExec = h.sends.filter((s) => s.threadId === "thr_e1");
  assert.match(JSON.stringify(toExec.at(-1)!.input), /оборвался ошибкой/);

  // a second errored verdict is the errored repeat → failed (strict: no
  // reissue)
  h.eventLog.get("thr_e1")!.push(
    ev(5, "turn/started", T0 + 2500),
    ev(6, "provider/error", T0 + 3000, { message: "tool exploded again" }),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 6 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "failed");
});

test("§5.3 r23: turn/completed status interrupted is not errored → done", async () => {
  // PLUG-176 #2: `bb thread tell` interrupts the turn without a
  // system/thread/interrupted event; the interrupted/cancelled paths own
  // that outcome, so errored must not fire on it
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, { status: "interrupted" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.equal(
    h.sends.filter((s) => s.threadId === "thr_e1").length,
    0,
    "no resume nudge on an interrupted completion",
  );
});

test("§5.3 r23: an error after a clean turn/completed does not count → done", async () => {
  // PLUG-176 #3, the live case: "agy exited (code null, signal SIGKILL)"
  // lands after the turn already completed — the completion alone decides
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, { status: "completed" }),
    ev(3, "provider/error", T0 + 600, {
      message: "agy exited (code null, signal SIGKILL)",
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.equal(
    h.sends.filter((s) => s.threadId === "thr_e1").length,
    0,
    "no resume nudge for noise after a completed turn",
  );
});

test("§5.3 r23: a failed turn/completed still decides when errors trail it → errored", async () => {
  // PLUG-176 #3 both ways: the turn/completed decides alone — a failed
  // completion is errored even though the trailing noise is not an error
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 500, { status: "failed" }),
    ev(3, "provider/error", T0 + 600, {
      message: "agy exited (code null, signal SIGKILL)",
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.resume_count, 1);
  const toExec = h.sends.find((s) => s.threadId === "thr_e1")!;
  assert.match(JSON.stringify(toExec.input), /оборвался ошибкой/);
});


// ── §2.3 r24: outside-chain routes reissue from the chain's start ─────

test("§5.4/§16.8: --route outside the chain reissues from the chain start", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    route: "custom-x", // explicit --route outside the level chain
    preset: "custom-x",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(
    fresh.route,
    "simple",
    "outside-chain route → reissue starts at the chain's beginning",
  );
});

test("§5.4: in-chain route still reissues only the routes after it", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple-alt" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  // simple-alt is the LAST chain route → nothing after it → stays stalled.
  assert.equal(h.store.get(row.id)!.status, "stalled");
  assert.equal(h.store.listActive().length, 0);
});

test("§2.3 preset: one-off route reissues from the chain start", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    route: "preset:one-off",
    preset: "one-off",
    provider: "acp-opencode",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple");
});

test("§5.4/§2.3: explicit --route inside the chain restarts from the chain start", async () => {
  // PLUG-182: an explicit --route delegation (even naming a chain route)
  // reissues from the chain's beginning, skipping routes the task ran —
  // `simple-alt` was used by this task, so the reissue lands on `simple`.
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
    explicitRoute: true,
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(
    fresh.route,
    "simple",
    "explicit --route restarts the chain, not after-current",
  );
});

test("§5.4/§2.3: reissue rows keep the after-current rule (no restart)", async () => {
  // A chain route reached by an earlier auto-reissue is not explicit —
  // its own stall continues after it, even though the task used `simple`.
  const h = makeHarness();
  const row1 = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(row1.id, "stalled");
  const row2 = h.store.reissue(row1.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.store.setThreadInfo(row2.id, "thr_e2");
  h.store.setStatus(row2.id, "running");
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.eventLog.set("thr_e2", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e2"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row2.id)!.status, "stalled"); // nothing after
  assert.equal(h.store.listActive().length, 0);
});

test("§5.4/§2.3: explicit-route lineage never returns to a used route", async () => {
  // PLUG-186: explicit_route rides every reissue — chain
  // [oc-a,oc-b,oc-c], --route oc-c → stall → oc-a → stall → oc-b →
  // stall → nothing left: oc-c is not re-picked.
  const h = makeHarness({ policyText: POLICY_OC });
  const stall = async (threadId: string, at: number) => {
    h.threadDtos.set(threadId, dto(threadId, "active"));
    h.eventLog.set(threadId, [ev(1, "turn/started", at)]);
    await h.wd.onThreadEvents({ thread: dto(threadId), sequence: 1 });
    h.setNow(at + 31_000);
    await h.wd.checkTimers();
  };
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "oc-c",
    preset: "strict",
    provider: "agy",
    explicitRoute: true,
  });
  await stall("thr_e1", T0);

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const second = h.store.listActive()[0]!;
  assert.equal(second.route, "oc-a", "restart skips used oc-c");
  assert.equal(second.explicit_route, 1, "the flag rides the reissue");

  await stall(second.thread_id!, T0 + 40_000);
  assert.equal(h.store.get(second.id)!.status, "reissued");
  const third = h.store.listActive()[0]!;
  assert.equal(third.route, "oc-b", "oc-c and oc-a both stay used");
  assert.equal(third.explicit_route, 1);

  await stall(third.thread_id!, T0 + 80_000);
  assert.equal(
    h.store.get(third.id)!.status,
    "stalled",
    "no route left — oc-c is not re-picked",
  );
  assert.equal(h.store.listActive().length, 0);
});

test("§2.3 (PLUG-186): preset quota groups are lazy off the quota path", async () => {
  // A `preset:*` row pays for `tasks preset list` only when a quota
  // actually lands — a non-quota error event must not fetch it.
  const h = makeHarness({
    policyText: POLICY_OC,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks preset list")) return OC_MODELS;
      return undefined;
    },
  });
  const presetListCalls = () =>
    h.calls.filter((c) => c.join(" ").startsWith("tasks preset list")).length;
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "preset:poof",
    preset: "poof",
    provider: "acp-opencode",
    explicitRoute: true,
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "socket hang up" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });

  assert.equal(presetListCalls(), 0, "non-quota event fetched no preset list");
  assert.equal(h.store.get(row.id)!.status, "running");

  // A quota event still resolves the groups on demand. §16.1: mid-turn
  // quota is the TYPED category — event text no longer decides.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, { message: "socket hang up" }),
    ev(3, "provider/error", T0 + 1000, {
      message: "429 rate limit",
      errorInfo: { category: "rate-limit" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  assert.equal(
    h.store.get(row.id)!.status,
    "reissued",
    "quota + autoFallback reissues the row",
  );
  assert.ok(presetListCalls() > 0, "quota path fetched the preset list");
});

// ── §2.3 (PLUG-182): one-off preset quota — provider+model holds ──────

const POLICY_OC = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  firstResponseSeconds: 30,
  levels: { lvl: { chain: ["oc-a", "oc-b", "oc-c"], autoFallback: true } },
  routes: {
    "oc-a": { preset: "simple", provider: "acp-opencode" },
    "oc-b": { preset: "simple-alt", provider: "acp-opencode" },
    "oc-c": { preset: "strict", provider: "agy" },
  },
});

const OC_MODELS = ok(
  JSON.stringify({
    presets: [
      { name: "poof", providerId: "acp-opencode", modelId: "m1" },
      { name: "simple", providerId: "acp-opencode", modelId: "m1" },
      { name: "simple-alt", providerId: "acp-opencode", modelId: "m2" },
      { name: "strict", providerId: "agy", modelId: "m9" },
    ],
  }),
);

test("§2.3: one-off preset quota holds same-provider+model groups only", async () => {
  // PLUG-182: the burned preset (acp-opencode, m1) pauses route oc-a
  // (same provider+model) and its own name — oc-b (m2) and oc-c (agy)
  // stay open, and the reissue picks oc-b.
  const h = makeHarness({
    policyText: POLICY_OC,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks preset list")) return OC_MODELS;
      return undefined;
    },
  });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "preset:poof",
    preset: "poof",
    provider: "acp-opencode",
    explicitRoute: true,
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, {
      message: "429 rate limit",
      errorInfo: { category: "rate-limit" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });

  const held = h.store.heldGroups(h.getNow());
  assert.ok(held.has("preset:poof"), "the one-off's own name is held");
  assert.ok(held.has("oc-a"), "same provider+model route held");
  assert.ok(!held.has("oc-b"), "same provider, other model stays open");
  assert.ok(!held.has("oc-c"), "other provider stays open");

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "oc-b", "held oc-a skipped → next open route");
});

test("§2.3: unknown preset model holds only the one-off's own name", async () => {
  // The preset vanished from `preset list` → no model → no mass hold;
  // the reissue then walks the chain from its start.
  const h = makeHarness({
    policyText: POLICY_OC,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks preset list"))
        return ok(JSON.stringify({ presets: [] }));
      return undefined;
    },
  });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "lvl",
    route: "preset:poof",
    preset: "poof",
    provider: "acp-opencode",
    explicitRoute: true,
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 500, {
      message: "429 rate limit",
      errorInfo: { category: "rate-limit" },
    }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });

  const held = h.store.heldGroups(h.getNow());
  assert.deepEqual([...held].sort(), ["preset:poof"]);
  assert.equal(h.store.listActive()[0]!.route, "oc-a");
});

const STRICT = {
  level: "strict",
  route: "strict",
  preset: "strict",
  provider: "acp-devin",
};

// ── §16.1 provider-retry ───────────────────────────────────────────────

test("§16.1: pending provider-retry + thread.failed → running + mark", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.retryPendingRows.set("thr_e1", [{ id: 1, reason: "overloaded" }]);
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.match(fresh.setup_errors, /provider-retry-pending/);
  assert.equal(h.sends.length, 0);
  assert.deepEqual(h.stops, []);
  assert.equal(h.store.listByStatuses(["failed"]).length, 0);
});

test("§16.1: pending retry outranks the typed quota category on turn.failed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.retryPendingRows.set("thr_e1", [{}]);
  await h.wd.onTurnFailed({
    threadId: "thr_e1",
    errorInfo: { category: "rate-limit" },
  });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.match(fresh.setup_errors, /provider-retry-pending/);
  assert.equal(h.store.heldGroups(h.getNow()).size, 0);
});

test("§16.1: a premature failed row with a pending retry revives", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", ...STRICT });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.store.setStatus(row.id, "failed");
  h.retryPendingRows.set("thr_e1", [{}]);
  await h.wd.onTurnFailed({ threadId: "thr_e1", errorInfo: null });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
  assert.match(fresh.setup_errors, /provider-retry-pending/);
});

test("§16.1: reconcile thread.status=error defers while a retry is queued", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.retryPendingRows.set("thr_e1", [{}]);
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.match(fresh.setup_errors, /provider-retry-pending/);
  assert.equal(h.sends.length, 0);
});

test("§16.1: the errored path also holds while a retry is queued", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.queues.set("thr_e1", []);
  h.retryPendingRows.set("thr_e1", [{}]);
  // turn tail ends on a non-retrying error → idle verdict is `errored`
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "provider/error", T0, { message: "connection reset" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.match(fresh.setup_errors, /provider-retry-pending/);
  assert.doesNotMatch(fresh.setup_errors, /errored-resume-sent/);
});

test("§16.1: provider-retry status unreadable → the outcome defers", async () => {
  const h = makeHarness({ retryStatusFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", ...STRICT });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running"); // undecided, not failed
  assert.equal(h.sends.length, 0);
  assert.deepEqual(h.stops, []);
});

test("§16.1: cancel runs BEFORE threads.stop inside confirmStop", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.retryPendingRows.set("thr_e1", [{ id: 7 }]); // retry queued mid-turn
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
  assert.deepEqual(h.stops, ["thr_e1"]);
  // order: retry-status → … → retry-cancel → stop
  const iCancel = h.ops.indexOf("retry-cancel:thr_e1");
  const iStop = h.ops.indexOf("stop:thr_e1");
  assert.ok(iCancel >= 0 && iStop > iCancel, h.ops.join(","));
});

test("§16.1: cancel failure → stop unconfirmed, one message, reconcile retries", async () => {
  const h = makeHarness({ retryCancelFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.retryPendingRows.set("thr_e1", [{}]);
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  const stalled = h.store.get(row.id)!;
  assert.equal(stalled.status, "stalled"); // outcome kept, stop NOT confirmed
  assert.deepEqual(h.stops, []); // threads.stop never ran
  assert.match(stalled.setup_errors, /watchdog-stop/);
  assert.equal(h.sends.length, 1);
  assert.match(JSON.stringify(h.sends[0]!.input), /не удалось остановить/);

  // retry cancelled on the next pass → stop confirmed → §5.4 reissue
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(h.stops.length, 1);
  const fresh = h.store.listActive()[0]!;
  assert.equal(fresh.route, "simple-alt");
});

test("§16.1: unavailable path cancels a retry appearing after the decision", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // Entry check sees an empty queue; the reissue gate sees the new row.
  h.retryStatusScript.push([], [{}]);
  await h.wd.onThreadFailed(
    dto("thr_e1", "error"),
    "thread.start failed: model not found",
  );
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
});

test("§16.1: reissue gate cancel failure → watchdog-stop + once-message, no reissue", async () => {
  const h = makeHarness({ retryCancelFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // 1st read — the entry gate (empty); 2nd/3rd — confirmStop before
  // and after threads.stop (empty); 4th — the reissue gate sees the
  // new row and its cancel is the one configured to fail.
  h.retryStatusScript.push([], [], [], [{}]);
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed"); // outcome kept
  assert.match(fresh.setup_errors, /watchdog-stop/);
  assert.match(fresh.setup_errors, /provider-retry cancel/);
  assert.equal(h.store.listActive().length, 0);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /не удалось отменить автоповтор/,
  );
});

// ── §16.2 revival ──────────────────────────────────────────────────────

test("§16.2: turn/started on done → running, result delivery re-arms", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода 1");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notice, "plugin"); // result delivered
  const delivered = h.sends.length;

  // A `bb thread tell` lifts the thread: a new turn starts.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
    ev(3, "turn/started", T0 + 5000),
  ]);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
  assert.equal(fresh.result_notified_at, null); // delivery re-armed
  assert.equal(fresh.turn_started_at, T0 + 5000);

  // The revived turn finishes → the round's result is sent AGAIN (§16.2
  // «итог захода пересчитывается при каждом done»).
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
    ev(3, "turn/started", T0 + 5000),
    ev(4, "turn/completed", T0 + 9000, { status: "completed" }),
  ]);
  h.queues.set("thr_e1", []);
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notice, "plugin");
  assert.equal(h.sends.length, delivered + 1);
});

test("§16.2: failed without autoFallback revives when BB lifts the thread", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", ...STRICT });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  assert.equal(h.store.get(row.id)!.status, "failed");
  // BB retries on its own — a turn/started without watchdog supervision.
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 + 5000)]);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
});

test("§16.2: turn/started on cancelled revives too", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "manual-stop" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "cancelled");

  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "manual-stop" }),
    ev(3, "turn/started", T0 + 5000),
  ]);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
});

test("§16.2: a duplicate turn is stopped when the task has an active row", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "failed");
  h.store.advanceLastSeq(row.id, 5);
  const other = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.eventLog.set("thr_e1", [ev(6, "turn/started", T0 + 9999)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 6 });
  assert.equal(h.store.get(row.id)!.status, "failed"); // outcome stands
  assert.equal(h.store.get(other.id)!.status, "running");
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /более новое делегирование/,
  );
});

// ── §16.5 result delivery ──────────────────────────────────────────────

const ROUND_FAKE: WatchdogDeps["round"] = {
  environment: async () => ({
    id: "env_1",
    path: "/tmp/wt",
    branchName: "bb/plug-1",
    mergeBaseBranch: "main",
  }),
  git: async (_repo, args) => {
    const k = args.join(" ");
    if (k.startsWith("rev-parse")) return "abc1234deadbeef\n";
    if (k.startsWith("symbolic-ref")) return "bb/plug-1\n";
    if (k.startsWith("status")) return "\n";
    if (k.startsWith("rev-list")) return "3\n";
    if (k.startsWith("log -g"))
      return "base0000\u0000branch: Created from main\n";
    return "";
  },
  gitResult: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

test("§16.5: done delivers ONE plugin message with branch/sha7/копия/output", async () => {
  const h = makeHarness({ round: ROUND_FAKE });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "готово: npm test + typecheck");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notice, "plugin");
  assert.ok(fresh.result_notified_at != null);
  const msg = h.sends.find((x) => x.threadId === "thr_coord");
  assert.ok(msg, "result message expected");
  const text = JSON.stringify(msg!.input);
  assert.match(text, /PLUG-1 \(simple, тред thr_e1\): done/);
  assert.match(text, /ветка bb\/plug-1/);
  assert.match(text, /коммит abc1234/);
  assert.match(text, /копия чистая/);
  assert.match(text, /npm test \+ typecheck/);
});

test("§16.5: empty output → «без отчёта»; output is capped at 3000", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  const row2 = h.insertActive({ taskKey: "PLUG-2", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e2", "y".repeat(4000));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_e2", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e2", "idle"));
  await settleResults(h);
  const m1 = JSON.stringify(h.sends.find((x) => x.threadId === "thr_coord")!.input);
  assert.match(m1, /без отчёта/);
  const m2 = JSON.stringify(h.sends.filter((x) => x.threadId === "thr_coord").at(-1)!.input);
  assert.ok(m2.includes("y".repeat(3000)));
  assert.ok(!m2.includes("y".repeat(3001)));
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
  assert.equal(h.store.get(row2.id)!.result_notice, "plugin");
});

test("§16.5: send failure → reconcile resends until delivered", async () => {
  const h = makeHarness({ sendFails: 1 });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notified_at, null); // window open, nothing sent
  assert.equal(fresh.retry_count, 0);

  await settleResults(h); // the window pass: the first send fails
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notified_at, null); // not delivered yet
  assert.equal(fresh.retry_count, 1);

  await h.wd.reconcile(); // resend succeeds now (no new window)
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(msgs.length, 1);
});

test("§16.5: a confirmed deleted coordinator records delivery when rebinding is unavailable", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", { ...dto("thr_coord", "idle"), deletedAt: T0 });
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.ok(fresh.result_notified_at != null);
  assert.equal(fresh.result_notice, null); // recorded without a notice
  assert.equal(h.sends.length, 0);
  const s = await h.wd.reconcile();
  assert.equal(s.errors.length, 0);
  assert.equal(h.sends.length, 0); // no rescan attempts
});

test("§16.5: cancelled delivers a result message too", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "частичный прогресс");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "manual-stop" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.result_notice, "plugin");
  const msg = h.sends.find((x) => x.threadId === "thr_coord");
  assert.match(JSON.stringify(msg!.input), /: cancelled, ветка/);
});

// §25.6 (r33.4, supersedes PLUG-224): `orchestrator cancel` marks the
// row — the §16.5 delivery is skipped ENTIRELY: no result line, no
// output tail, no journal check; `result_notice = self-cancel`.
test("§25.6 (PLUG-224): a coordinator-initiated cancel sends nothing at all", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.store.setStatus(row.id, "cancelled");
  h.store.addSetupError(row.id, "coordinator-cancel", "thr_coord");
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "self-cancel");
  assert.ok(fresh.result_notified_at != null);
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
});

// §25.6: even with BB's child-interrupted notice in the journal the
// coordinator-cancelled row is marked self-cancel — no journal read
// decides it, no line goes out.
test("§25.6 (PLUG-224): child-interrupted does not change a coordinator-cancelled row", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.store.setStatus(row.id, "cancelled");
  h.store.addSetupError(row.id, "coordinator-cancel", "thr_coord");
  h.eventLog.set("thr_coord", [
    childNotice(11, T0 + 500, "thr_e1", "child-interrupted"),
  ]);
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "self-cancel");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
});

// §25.6 (PLUG-227): a coordinator-initiated cancel drops even a
// non-empty executor report — no line, no tail.
test("§25.6 (PLUG-227): a coordinator-cancelled row with non-empty executor output still sends nothing", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "отчёт исполнителя: сделал всё по спеке");
  h.store.setStatus(row.id, "cancelled");
  h.store.addSetupError(row.id, "coordinator-cancel", "thr_coord");
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "self-cancel");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
});

// §25.6: a reissue after the coordinator's cancel produces no line
// about the cancelled round — the new round's result delivers as usual.
test("§25.6: a reissue after a coordinator cancel — no line about the cancelled round", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  h.store.setStatus(row.id, "cancelled");
  h.store.addSetupError(row.id, "coordinator-cancel", "thr_coord");
  // The coordinator reissued the task: a new delegation row + a new
  // thread finishing normally.
  const row2 = h.insertActive({ threadId: "thr_e2" });
  h.outputs.set("thr_e2", "итог второго захода");
  h.eventLog.set("thr_e2", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e2", "idle"));
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_notice, "self-cancel");
  assert.equal(h.store.get(row2.id)!.status, "done");
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  // At most the second round's own line — nothing about round 1.
  assert.ok(msgs.length <= 1, `expected ≤1 line, got ${msgs.length}`);
  for (const m of msgs) {
    assert.doesNotMatch(JSON.stringify(m.input), /cancelled/);
  }
});

// §16.2 (PLUG-227): revive clears the coordinator-cancel setup_errors mark.
test("§16.2 (PLUG-227): revive clears the coordinator-cancel setup_errors mark", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.store.setStatus(row.id, "cancelled");
  h.store.addSetupError(row.id, "coordinator-cancel", "thr_coord");
  h.store.addSetupError(row.id, "attach-verify", "other-error");
  assert.ok(h.store.findSetupError(h.store.get(row.id)!, "coordinator-cancel"));

  // Revive the delegation
  const revived = h.store.revive(row.id);
  assert.equal(revived, true);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(h.store.findSetupError(fresh, "coordinator-cancel"), undefined);
  // Other errors survive
  assert.ok(h.store.findSetupError(fresh, "attach-verify"));
});

// PLUG-224: a watchdog-driven cancel (the thread vanished) still tails
// «без отчёта» — only the coordinator's own cancel is exempt.
test("§16.5 (PLUG-224): an external cancel still sends «без отчёта»", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // the executor thread is gone — the watchdog cancels it
  await h.wd.onThreadGone(dto("thr_e1", "idle", { deletedAt: T0 }), "deleted");
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.result_notice, "plugin");
  const msg = h.sends.find((x) => x.threadId === "thr_coord");
  const text = JSON.stringify(msg!.input);
  assert.match(text, /: cancelled, ветка/);
  assert.match(text, /без отчёта/);
});

test("§16.5: BB child-completed in the coordinator journal → bb, no plugin message", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [
    childNotice(11, T0, "thr_e1"), // after the executor's turn started
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.reconcile(); // inside the grace window — still nothing
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notice, "bb");
  assert.ok(fresh.result_notified_at != null);
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "BB already told the coordinator — the plugin stays quiet",
  );
});

test("§16.5: a notice older than the last turn's start does not count", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода 2");
  // The thread ran twice: turn 2 starts at T0+50_000; BB's notice at
  // T0+10_000 belongs to turn 1 and must not satisfy turn 2's delivery.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/started", T0 + 50_000),
    ev(3, "turn/completed", T0 + 60_000, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [childNotice(11, T0 + 10_000, "thr_e1")]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  assert.match(
    JSON.stringify(h.sends.find((x) => x.threadId === "thr_coord")!.input),
    /итог захода 2/,
  );
});

test("§16.5: child-interrupted satisfies a cancelled row", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "частичный прогресс");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "system/thread/interrupted", T0, { reason: "manual-stop" }),
  ]);
  h.eventLog.set("thr_coord", [
    childNotice(11, T0 + 500, "thr_e1", "child-interrupted"),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.result_notice, "bb");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
});

test("§16.5: a batch naming the thread counts; other threads only does not", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  const row2 = h.insertActive({ taskKey: "PLUG-2", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог 1");
  h.outputs.set("thr_e2", "итог 2");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_e2", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [
    sysNotice(11, T0, "child-outcome-batch", {
      kind: "thread-batch",
      count: 2,
      outcomes: [
        { threadId: "thr_e1", status: "completed" },
        { threadId: "thr_other", status: "completed" },
      ],
    }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e2", "idle"));
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_notice, "bb");
  assert.equal(h.store.get(row2.id)!.result_notice, "plugin");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 1);
});

test("§16.5: an unattributed batch never counts — the plugin delivers (PLUG-200 #4)", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  const row2 = h.insertActive({ taskKey: "PLUG-2", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог 1");
  h.outputs.set("thr_e2", "итог 2");
  // A `child-outcome-batch` with no `outcomes` list — it may be anyone's
  // outcome; a foreign batch must not "extinguish" this delivery.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "item/agentMessage/delta", T0 + 9000, { delta: "x" }),
    ev(3, "turn/completed", T0 + 21_000, { status: "completed" }),
  ]);
  h.eventLog.set("thr_e2", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "item/agentMessage/delta", T0 + 20_000, { delta: "x" }),
    ev(3, "turn/completed", T0 + 21_000, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [
    sysNotice(11, T0 + 10_000, "child-outcome-batch", {
      kind: "thread-batch",
      count: 1,
    }),
    sysNotice(12, T0 + 11_000, "child-outcome-batch", {
      kind: "thread-batch",
      count: 1,
      outcomes: [],
    }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e2", "idle"));
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
  assert.equal(h.store.get(row2.id)!.result_notice, "plugin");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 2);
});

test("§16.5: an empty executor report always gets the plugin line — even with BB's notice", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // no output recorded → «без отчёта»
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [childNotice(11, T0, "thr_e1")]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  assert.match(
    JSON.stringify(h.sends.find((x) => x.threadId === "thr_coord")!.input),
    /без отчёта/,
  );
});

test("§16.5: a doubtful round BB already reported gets the header ONLY (PLUG-200 #1)", async () => {
  const repo = makeExecutorRepo({ commits: 1, dirty: true });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "Без коммита: жду решения координатора\nитог захода");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [childNotice(11, T0, "thr_e1")]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  const msg = h.sends.find((x) => x.threadId === "thr_coord")!;
  const text = JSON.stringify(msg.input);
  assert.match(text, /итог сомнителен/);
  assert.match(text, /ветка exec-branch/);
  // BB's notice already carried the report — the plugin line must not
  // repeat it (the coordinator reads the 3000 chars once).
  assert.ok(!text.includes("итог захода"));
  assert.ok(!text.includes("\\n"), "header-only — no body newline");
});

test("§16.5: a doubtful round WITHOUT BB's notice gets header + report", async () => {
  const repo = makeExecutorRepo({ commits: 1, dirty: true });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "Без коммита: жду решения координатора\nитог захода");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  // thr_coord journal: no notice about this executor.
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  const msg = h.sends.find((x) => x.threadId === "thr_coord")!;
  const text = JSON.stringify(msg.input);
  assert.match(text, /итог сомнителен/);
  assert.ok(text.includes("итог захода"));
});

test("§16.5: an unreadable coordinator journal is not 'absent' — retried, then bb", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [childNotice(11, T0, "thr_e1")]);
  h.eventsBlocked.add("thr_coord");
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notified_at, null); // unproven — retried
  assert.equal(fresh.result_notice, null);
  assert.equal(fresh.retry_count, 1);
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
  h.eventsBlocked.delete("thr_coord");
  await h.wd.reconcile();
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "bb");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 0);
});

test("§16.5: journal unreadable past the retry limit → plugin line anyway (PLUG-200 #2)", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventsBlocked.add("thr_coord");
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.reconcile(); // opens the grace window
  h.setNow(T0 + 121_000);
  // 10 failed journal reads exhaust the §7 retry limit — the delivery
  // must not die with the journal: a late duplicate beats a loss.
  for (let i = 0; i < 10; i++) {
    await h.wd.reconcile();
  }
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.result_notice, "plugin");
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  const result = msgs.find((m) =>
    /итог захода/.test(JSON.stringify(m.input)),
  )!;
  assert.ok(result, "the result line went out despite the dead journal");
  assert.match(JSON.stringify(result.input), /ветка/);
  assert.ok(
    msgs.some((m) => /исчерпан предел повторов/.test(JSON.stringify(m.input))),
    "the retry-exhausted escalation is sent too",
  );
});

test("§16.5: a restart inside the 120 s window sends nothing — the marker survives", async () => {
  const h1 = makeHarness();
  const row = h1.insertActive({ threadId: "thr_e1" });
  h1.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h1.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h1.outputs.set("thr_e1", "итог захода");
  h1.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h1.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h1.wd.reconcile(); // first sight — the window opens at T0
  assert.equal(h1.store.get(row.id)!.result_notified_at, null);

  // «Restart»: a new watchdog over the SAME database — the persisted
  // `result-window` marker must keep the 120 s grace.
  const h2 = makeHarness({ db: h1.db });
  h2.setNow(T0 + 60_000); // still inside the window
  h2.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h2.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h2.outputs.set("thr_e1", "итог захода");
  await h2.wd.reconcile();
  assert.equal(h2.sends.length, 0);
  assert.equal(h2.store.get(row.id)!.result_notified_at, null);

  h2.setNow(T0 + 121_000); // window elapsed
  await h2.wd.reconcile();
  assert.equal(h2.store.get(row.id)!.result_notice, "plugin");
  assert.equal(h2.sends.filter((x) => x.threadId === "thr_coord").length, 1);
});

test("§16.5: a revived thread's stale BB notice does not cover the new turn", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог захода 1");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  h.eventLog.set("thr_coord", [childNotice(11, T0, "thr_e1")]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_notice, "bb");

  // The thread comes back — a second turn starts (its own delivery).
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
    ev(3, "turn/started", T0 + 60_000),
  ]);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  assert.equal(h.store.get(row.id)!.status, "running");

  // Turn 2 finishes. BB's earlier notice (T0) predates turn 2's start
  // (T0+60_000) — the plugin delivers the new outcome itself.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
    ev(3, "turn/started", T0 + 60_000),
    ev(4, "turn/completed", T0 + 90_000, { status: "completed" }),
  ]);
  h.outputs.set("thr_e1", "итог захода 2");
  h.queues.set("thr_e1", []);
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_notice, "plugin");
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(msgs.length, 1);
  assert.match(JSON.stringify(msgs[0]!.input), /итог захода 2/);
});

test("§16.5: the grace window gates delivery — reconcile before 120 s sends nothing", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог");
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
  h.setNow(T0 + 119_000); // one second short of the window
  await h.wd.reconcile();
  assert.equal(h.sends.length, 0);
  assert.equal(h.store.get(row.id)!.result_notified_at, null);
  h.setNow(T0 + 121_000);
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
  assert.equal(h.sends.filter((x) => x.threadId === "thr_coord").length, 1);
});

test("§16.5: only idle|error confirm a stop — 'stopping' retries via watchdog-stop", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", ...STRICT });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.stopResult.status = "stopping"; // BB accepted the stop but is not down yet
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  const stalled = h.store.get(row.id)!;
  assert.equal(stalled.status, "stalled");
  assert.match(stalled.setup_errors, /watchdog-stop/);
  h.stopResult.status = "idle"; // the stop lands on the next pass
  await h.wd.reconcile();
  const cur = h.store.get(row.id)!;
  assert.doesNotMatch(cur.setup_errors, /"watchdog-stop"/);
});

// ── §16.5 startSeconds / idleSeconds / памятка / привязка ─────────────

const TIMER_POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: {
    simple: { chain: ["simple"], autoFallback: false },
  },
  routes: {
    simple: {
      preset: "simple",
      provider: "acp-opencode",
      startSeconds: 60,
      idleSeconds: 60,
    },
  },
});

test("§16.5 startSeconds: no turn for the window → one message, no stop", async () => {
  const h = makeHarness({ policyText: TIMER_POLICY });
  const row = h.insertActive({ threadId: "thr_e1", createdAt: T0 - 200_000 });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await h.wd.checkTimers();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.deepEqual(h.stops, []);
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(msgs.length, 1);
  assert.match(JSON.stringify(msgs[0]!.input), /не начал ход/);
  await h.wd.checkTimers(); // one-shot
  assert.equal(h.sends.length, 1);
});

test("§16.5 idleSeconds: response silence → one message, no stop", async () => {
  const h = makeHarness({ policyText: TIMER_POLICY });
  const row = h.insertActive({ threadId: "thr_e1", createdAt: T0 - 200_000 });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 150_000),
    ev(2, "item/agentMessage/delta", T0 - 140_000, {}),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.checkTimers(); // silence 140s > idleSeconds 60s
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.deepEqual(h.stops, []);
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(msgs.length, 1);
  assert.match(JSON.stringify(msgs[0]!.input), /нет событий ответа/);
  await h.wd.checkTimers();
  assert.equal(h.sends.length, 1); // one-shot
});

test("§16.5: post-compaction §3 reminder — one per thread/compacted", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_coord", [ev(9, "thread/compacted", T0)]);
  // PLUG-184 B1: the first sight of a coordinator initializes the cursor
  // to the newest existing seq — old compactions owe no reminder.
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    0,
  );
  // a NEW compaction event fires the reminder
  h.eventLog.set("thr_coord", [
    ev(9, "thread/compacted", T0),
    ev(10, "thread/compacted", T0 + 60_000),
  ]);
  await h.wd.reconcile();
  const msgs = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /сжат/.test(JSON.stringify(x.input)),
  );
  assert.equal(msgs.length, 1);
  assert.match(JSON.stringify(msgs[0]!.input), /orchestrator_delegate/);
  await h.wd.reconcile(); // the cursor stops the repeat
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    1,
  );
  h.eventLog.set("thr_coord", [
    ev(9, "thread/compacted", T0),
    ev(10, "thread/compacted", T0 + 60_000),
    ev(11, "thread/compacted", T0 + 120_000),
  ]);
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    2,
  );
});

test("§16.5: drifted binding re-applied until attach-verified=auto", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "active", {
      parentThreadId: "thr_other",
      parentNotifications: "off",
    }),
  );
  await h.wd.reconcile();
  assert.ok(
    h.wdUpdates.some(
      (u) => u.threadId === "thr_e1" && u.parentThreadId === "thr_coord",
    ),
    "threads.update re-applies the parent",
  );
  assert.ok(
    h.calls.some(
      (c) => c.join(" ") === "thread update thr_e1 --parent-notifications auto",
    ),
  );
  assert.doesNotMatch(h.store.get(row.id)!.setup_errors, /attach-verified/);
  // once the DTO confirms auto, the row is marked verified and untouched
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "auto",
      visibility: "hidden",
    }),
  );
  const updatesBefore = h.wdUpdates.length;
  await h.wd.reconcile();
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "attach-verified")?.message,
    "auto",
  );
  assert.equal(h.wdUpdates.length, updatesBefore); // no further re-apply
});

test("§16.5: an r24 'confirmed' binding re-verifies — live stuck migrates to auto", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  // r24 wrote the marker with no mode; the executor is still `stuck`.
  h.store.addSetupError(row.id, "attach-verified", "confirmed");
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "stuck",
    }),
  );
  await h.wd.reconcile();
  assert.ok(
    h.calls.some(
      (c) => c.join(" ") === "thread update thr_e1 --parent-notifications auto",
    ),
    "a stuck executor is moved to auto",
  );
  // the CLI fake applied `auto` to the DTO — the next pass confirms it
  await h.wd.reconcile();
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "attach-verified")?.message,
    "auto",
  );
});

// ── PLUG-184 review fixes (r25 rollout) ───────────────────────────────

test("PLUG-184 B1: an old base's migration marks legacy results; first reconcile sends nothing", async () => {
  const db = new Database(":memory:");
  // the rollout UPDATE is found by content — later migrations (janitor
  // tables) may sit behind it in the list
  const rollout = MIGRATIONS.findIndex((m) => m.includes("'legacy'"));
  for (const m of MIGRATIONS.slice(0, rollout)) db.exec(m); // pre-rollout schema
  db.prepare(
    `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id,
       level, route, preset, provider, status, created_at, updated_at)
     VALUES ('PLUG-OLD','thr_coord','thr_old','simple','simple','simple',
       'acp-opencode','done',?,?)`,
  ).run(T0 - 10_000, T0 - 9_000);
  for (const m of MIGRATIONS.slice(rollout)) db.exec(m); // UPDATE + later
  const stored = db
    .prepare(`SELECT result_notified_at, result_notice FROM delegations`)
    .get() as { result_notified_at: number | null; result_notice: string };
  assert.equal(stored.result_notice, "legacy");
  assert.ok(stored.result_notified_at != null);

  const h = makeHarness({ db });
  h.threadDtos.set("thr_old", dto("thr_old", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_coord", [ev(7, "thread/compacted", T0 - 1000)]);
  const s = await h.wd.reconcile();
  assert.equal(
    h.sends.length,
    0,
    "first reconcile re-sends no legacy result or compaction reminder",
  );
  // §17.2 (мелко 6): a coordinator whose delegations all finished is
  // NOT polled — even a NEW compaction fires no reminder here.
  h.eventLog.set("thr_coord", [
    ev(7, "thread/compacted", T0 - 1000),
    ev(8, "thread/compacted", T0),
  ]);
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    0,
  );
  // ...while a coordinator WITH an active delegation is polled: the
  // first pass only initializes the cursor (PLUG-184 B1), a compaction
  // NEWER than that is reminded (§16.5).
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    0,
  );
  h.eventLog.get("thr_coord")!.push(ev(9, "thread/compacted", T0 + 1000));
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    1,
  );
  assert.ok(row.id > 0);
});

test("PLUG-184 B2: a tracker comment waking an OLD round → silent stop, no line", async () => {
  const h = makeHarness();
  const old = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(old.id, "done");
  h.store.advanceLastSeq(old.id, 5);
  h.store.setResultNotified(old.id, "plugin");
  h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e2" }); // newer round
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.retryPendingRows.set("thr_e1", [{}]);
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_coord: ок" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  const fresh = h.store.get(old.id)!;
  assert.equal(fresh.status, "done");
  // §16.2 r25 (spec 560588a): a tracker-only wake is a notification,
  // not a rogue turn — its own auto-retry is cancelled BEFORE the
  // silent stop, else the queued retry would lift it back.
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(fresh.last_seq, 7);
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "no coordinator line on a notification wake",
  );
});

test("PLUG-184 B2: a tracker comment on the LATEST round → silent stop, not a revive", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [
        { text: "New comment on task PLUG-1 from thr_coord: ping" },
      ],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done"); // stays finished — notification wake
  assert.equal(fresh.revived_count, 0);
  // §16.2 r25: the tracker-driven turn is stopped silently — without it
  // the woken executor would work unmonitored.
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(fresh.last_seq, 7);
  assert.equal(h.sends.length, 0);
});

test("PLUG-184 B2: auto-retry lifts a reissued thread → cancel+stop+one line", async () => {
  const h = makeHarness();
  const old = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(old.id, "stalled");
  h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.retryPendingRows.set("thr_e1", [{}]);
  h.eventLog.set("thr_e1", [ev(3, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  const fresh = h.store.get(old.id)!;
  assert.equal(fresh.status, "reissued");
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
  assert.deepEqual(h.stops, ["thr_e1"]);
  const lines = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(lines.length, 1);
  assert.match(JSON.stringify(lines[0]!.input), /reissued|перевыпуск|исхода/);
});

test("PLUG-184 M10: suppressed wake — stop repeats on a second turn, outcome still delivered", async () => {
  const h = makeHarness();
  const old = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(old.id, "done"); // outcome not delivered yet
  h.store.advanceLastSeq(old.id, 5);
  h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [ev(6, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 6 });
  assert.deepEqual(h.stops, ["thr_e1"]);
  // the suppressed row's outcome still delivers — exactly once
  await settleResults(h);
  const doneRow = h.store.get(old.id)!;
  assert.equal(doneRow.result_notice, "plugin");
  const results = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /: done/.test(JSON.stringify(x.input)),
  );
  assert.equal(results.length, 1);
  // a SECOND wake on the same thread stops again — one line total
  h.eventLog.set("thr_e1", [
    ev(6, "turn/started", T0),
    ev(7, "turn/started", T0 + 100),
  ]);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  assert.equal(h.stops.length, 2);
  assert.equal(
    h.sends.filter(
      (x) => x.threadId === "thr_coord" && /остановлен|останавливаю/.test(
        JSON.stringify(x.input),
      ),
    ).length,
    1,
    "coordinator still heard the suppression exactly once",
  );
});

test("PLUG-184 C3: claimResultDelivery is atomic; a stale claim rescans", () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  assert.ok(h.store.claimResultDelivery(row.id));
  assert.ok(!h.store.claimResultDelivery(row.id), "second claim refused");
  // a crashed claim (old updated_at) still shows up for the resend pass
  h.db
    .prepare(`UPDATE delegations SET updated_at = ? WHERE id = ?`)
    .run(Date.now() - 200_000, row.id);
  assert.deepEqual(h.store.listPendingResult().map((r) => r.id), [row.id]);
  h.store.releaseResultClaim(row.id);
  assert.equal(h.store.get(row.id)!.result_notified_at, null);
  assert.ok(h.store.claimResultDelivery(row.id), "released claim retakes");
});

test("PLUG-184 C3: event done + reconcile → exactly one result send", async () => {
  const h = makeHarness({ round: ROUND_FAKE });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await h.wd.reconcile(); // inside BB's grace window — nothing sent yet
  assert.equal(h.sends.length, 0);
  await settleResults(h); // the second path must not resend either
  const msgs = h.sends.filter(
    (x) =>
      x.threadId === "thr_coord" &&
      /\[orchestrator\] PLUG-1.*: done/.test(JSON.stringify(x.input)),
  );
  assert.equal(msgs.length, 1);
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
});

test("PLUG-184 C4: pending retry on a failed row with an active sibling → no revive, retry cancelled", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "failed");
  const other = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.retryPendingRows.set("thr_e1", [{}]);
  await h.wd.onTurnFailed({ threadId: "thr_e1", errorInfo: null });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed"); // revive refused — sibling owns it
  assert.equal(fresh.revived_count, 0);
  assert.equal(h.store.get(other.id)!.status, "running");
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
});

test("PLUG-184 C6: no_pending_retry is a drained queue; two rows need two cancels", async () => {
  const h = makeHarness({ retryCancelNoPending: 1 });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  // first cancel answers no_pending_retry (row fired) then the queue
  // reads empty — the decision is a success, not a stop-blocker.
  h.retryPendingRows.set("thr_e1", [{}]);
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "reissued");
  assert.deepEqual(h.stops, ["thr_e1"]);

  const h2 = makeHarness();
  const row2 = h2.insertActive({ threadId: "thr_e1", route: "simple" });
  h2.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h2.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h2.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h2.retryPendingRows.set("thr_e1", [{}, {}]); // two queued rows
  h2.setNow(T0 + 31_000);
  await h2.wd.checkTimers();
  assert.equal(h2.store.get(row2.id)!.status, "reissued");
  assert.deepEqual(h2.retryCancels, ["thr_e1", "thr_e1"]);
  assert.deepEqual(h2.stops, ["thr_e1"]);
});

test("PLUG-184 C7: a final failed without autoFallback cancels the auto-retry first", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", ...STRICT });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  // entry check sees an empty queue; the row appears before the stop
  h.retryStatusScript.push([], [{}], []);
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed");
  assert.deepEqual(h.retryCancels, ["thr_e1"]);
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /завершился с ошибкой/,
  );
});

test("PLUG-184 M8: silence counts from the turn's own response; pending retry suppresses; a response re-arms", async () => {
  const h = makeHarness({ policyText: TIMER_POLICY });
  const row = h.insertActive({
    threadId: "thr_e1",
    createdAt: T0 - 400_000,
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  // old turn with a stale response + a NEW turn (post auto-retry wait)
  // that answered 40s ago — silence measures from the new turn, not the
  // stale response (was: instant «нет событий ответа»).
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 300_000),
    ev(2, "item/agentMessage/delta", T0 - 290_000),
    ev(3, "turn/started", T0 - 50_000),
    ev(4, "item/agentMessage/delta", T0 - 40_000),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 4 });
  const silenced = () =>
    h.sends.filter((x) => /нет событий ответа/.test(JSON.stringify(x.input)))
      .length;
  await h.wd.checkTimers(); // silence 40s < 60s
  assert.equal(silenced(), 0);
  // a queued auto-retry is sleeping on BB, not silent
  h.store.addSetupError(row.id, "provider-retry-pending", "auto-retry queued");
  h.setNow(T0 + 30_000); // silence 70s — but suppressed
  await h.wd.checkTimers();
  assert.equal(silenced(), 0);
  h.store.clearSetupError(row.id, "provider-retry-pending");
  await h.wd.checkTimers();
  assert.equal(silenced(), 1);
  // a response after the notice re-arms it
  h.eventLog.get("thr_e1")!.push(
    ev(5, "item/agentMessage/delta", T0 + 31_000),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 5 });
  h.setNow(T0 + 100_000); // silence 69s after the response → a second notice
  await h.wd.checkTimers();
  assert.equal(silenced(), 2);
});

test("PLUG-184 M9: an unreadable `thread show` lands attach-verify once", async () => {
  const h = makeHarness({
    cli: (args) =>
      args.join(" ").startsWith("thread show")
        ? { exitCode: 1, stdout: "", stderr: "daemon down" }
        : undefined,
  });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.doesNotMatch(fresh.setup_errors, /attach-verified/);
  assert.match(fresh.setup_errors, /attach-verify.*thread show/);
  const lines = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /привязка/.test(JSON.stringify(x.input)),
  );
  assert.equal(lines.length, 1);
});

test("PLUG-184: a cancelled result never claims «коммитов нет»", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 - 1000)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.store.setStatus(row.id, "cancelled");
  // collect the round facts and deliver — the cancelled outcome must not
  // brand «коммитов нет» (the executor was stopped mid-work).
  const finished = h.store.get(row.id)!;
  await settleResults(h);
  const sends = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /cancelled/.test(JSON.stringify(x.input)),
  );
  assert.equal(sends.length, 1);
  assert.doesNotMatch(JSON.stringify(sends[0]!.input), /коммитов нет/);
});

// ── PLUG-190 findings ──────────────────────────────────────────────────

test("PLUG-190 #2: a tracker wake is consumed — the next genuine turn revives", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // A tracker comment wakes the thread — a notification, not a revive.
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from agent (thr_x): fyi" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "turn/completed", T0 + 2000, { status: "completed" }),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 8 });
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.equal(h.store.get(row.id)!.last_seq, 7, "the tracker wake is consumed");
  // The coordinator's own reply opens a REAL turn → the round revives.
  h.eventLog.get("thr_e1")!.push(
    ev(9, "client/turn/requested", T0 + 5000, {
      input: [{ text: "[bb message from thread:thr_coord] исправь X" }],
    }),
    ev(10, "turn/started", T0 + 5100),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 10 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
});

test("PLUG-190 #2: two tracker wakes in a row still leave the genuine turn reachable", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: one" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "client/turn/requested", T0 + 2000, {
      input: [{ text: "New comment on task PLUG-1 from thr_y: two" }],
    }),
    ev(9, "turn/started", T0 + 2100),
    ev(10, "client/turn/requested", T0 + 5000, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
    ev(11, "turn/started", T0 + 5100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 11 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
});

test("PLUG-190 #3: a stale -1 delivery claim is reclaimed and delivered", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог");
  // A crash between claim and send left `-1`, ten minutes old.
  h.db.prepare(
    `UPDATE delegations SET result_notified_at = -1, updated_at = ? WHERE id = ?`,
  ).run(Date.now() - 600_000, row.id);
  await h.wd.reconcile();
  const sends = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(sends.length, 1, "the stale claim delivered exactly once");
  const fresh = h.store.get(row.id)!;
  assert.ok((fresh.result_notified_at ?? 0) > 0);
  assert.equal(fresh.result_notice, "plugin");
});

test("PLUG-190 #3: a fresh -1 claim (in-flight send) is NOT double-sent", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.outputs.set("thr_e1", "итог");
  // Claim taken seconds ago — another path is mid-delivery right now.
  h.db.prepare(
    `UPDATE delegations SET result_notified_at = -1, updated_at = ? WHERE id = ?`,
  ).run(Date.now() - 5_000, row.id);
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "the in-flight claim must not be re-taken early",
  );
});

test("PLUG-190 #4: provider-retry cancel reads error.code from stdout JSON", async () => {
  const { cancelProviderRetries, providerRetryCli } = await import(
    "../src/watchdog.js"
  );
  let statusCalls = 0;
  const cli: BbCli = {
    run: async (args) => {
      if (args[1] === "status") {
        statusCalls++;
        return ok(
          JSON.stringify({ retries: statusCalls === 1 ? [{ id: 1 }] : [] }),
        );
      }
      // Verbatim live answer on an already-drained queue: the code sits
      // in stdout JSON, the human sentence in stderr.
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "no_pending_retry",
            message: "No pending provider retry exists for thr_x.",
            hint: "Run `bb provider-retry status` for the threads with a pending retry.",
          },
        }),
        stderr:
          "No pending provider retry exists for thr_x. (Run `bb provider-retry status` for the threads with a pending retry.)\n",
      };
    },
  };
  const res = await cancelProviderRetries(providerRetryCli(cli), "thr_x");
  assert.equal(res, true, "no_pending_retry in stdout JSON is a drained queue");
});

test("PLUG-190 #7: retry cancel gives up after 3 cancels", async () => {
  const { cancelProviderRetries } = await import("../src/watchdog.js");
  let cancels = 0;
  const res = await cancelProviderRetries(
    {
      pending: async () => [{ id: 1 }],
      cancel: async () => {
        cancels++;
      },
    },
    "thr_x",
  );
  assert.equal(cancels, 3);
  assert.match(String(res), /still non-empty/);
});

test("PLUG-190 #5: rollout lifts stale last_seq on terminal rows — no historical revive", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-5", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "legacy");
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  // A turn that ran BEFORE the upgrade — above the stale cursor.
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "[bb message from thread:thr_coord] old reply" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "turn/completed", T0 + 2000, { status: "completed" }),
  ]);
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done", "a historical turn must not revive");
  assert.equal(fresh.revived_count, 0);
  assert.equal(fresh.last_seq, 8, "cursor lifted to the journal tip");
  // …while a genuinely NEW turn still revives afterwards.
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.get("thr_e1")!.push(
    ev(9, "client/turn/requested", T0 + 5000, {
      input: [{ text: "[bb message from thread:thr_coord] новое" }],
    }),
    ev(10, "turn/started", T0 + 5100),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 10 });
  assert.equal(h.store.get(row.id)!.status, "running");
});

test("PLUG-190 #5: a superseded row's stale cursor cannot stop a thread's current work", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-6", threadId: "thr_old" });
  h.store.setStatus(row.id, "stalled");
  h.store.advanceLastSeq(row.id, 5);
  // PLUG-193 #4: the rollout marks EVERY terminal row `legacy` — a
  // pre-upgrade stalled row is inside the sync scope.
  h.store.setResultNotified(row.id, "legacy");
  h.threadDtos.set("thr_old", dto("thr_old", "active"));
  // thr_old's journal already holds a post-stall turn (pre-upgrade noise).
  h.eventLog.set("thr_old", [
    ev(6, "client/turn/requested", T0, { input: [{ text: "старое" }] }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.last_seq, 7);
  assert.deepEqual(h.stops, [], "no suppression on historical turns");
});

test("PLUG-190 #5: the sync is once-per-install and tolerates gone threads", async () => {
  const h = makeHarness();
  const gone = h.insertActive({ taskKey: "PLUG-7", threadId: "thr_dead" });
  h.store.setStatus(gone.id, "failed");
  h.store.advanceLastSeq(gone.id, 3);
  // PLUG-193 #4: the rollout marks EVERY terminal row `legacy`.
  h.store.setResultNotified(gone.id, "legacy");
  // thr_dead is not in threadDtos and its journal is unreachable —
  // a gone thread cannot produce a reviving turn, so it counts synced.
  h.eventsBlocked.add("thr_dead");
  await h.wd.reconcile();
  assert.equal(h.store.metaGet("legacy-lastseq"), "1", "gone threads count synced");
  // Second pass does not rescan (the flag short-circuits).
  const callsBefore = h.ops.length;
  await h.wd.reconcile();
  assert.equal(h.ops.length, callsBefore);
});

test("PLUG-193 #1: a coordinator tell queued between tracker wakes → revive", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // The review scenario: a tracker comment opens a turn; while it runs,
  // the coordinator tells the thread AND another comment lands — all
  // queued BEFORE the next turn/started (BB writes requests on enqueue).
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: fyi" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "client/turn/requested", T0 + 2000, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
    ev(9, "client/turn/requested", T0 + 2100, {
      input: [{ text: "New comment on task PLUG-1 from thr_y: more" }],
    }),
    ev(10, "turn/started", T0 + 2200),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 10 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running", "a genuine request must revive");
  assert.equal(fresh.revived_count, 1);
  assert.equal(fresh.result_notified_at, null, "delivery re-armed");
});

test("PLUG-193 #1: an all-tracker batch → one silent stop, cursor consumed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: one" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "client/turn/requested", T0 + 200, {
      input: [{ text: "New comment on task PLUG-1 from thr_y: two" }],
    }),
    ev(9, "turn/started", T0 + 300),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 9 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.revived_count, 0);
  assert.equal(fresh.last_seq, 9, "the batch's turns are consumed");
  assert.deepEqual(h.stops, ["thr_e1"], "one silent stop for the wake");
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "a tracker wake never reaches the coordinator",
  );
});

test("PLUG-196 #2: silent stop cancels the auto-retry BEFORE threads.stop", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.retryPendingRows.set("thr_e1", [{}]);
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: ping" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  // Spec 560588a §16.2: an uncancelled queued retry would lift the
  // rogue turn back — the cancel goes first, the stop after.
  const cancelAt = h.ops.indexOf("retry-cancel:thr_e1");
  const stopAt = h.ops.indexOf("stop:thr_e1");
  assert.ok(cancelAt >= 0, "the queued auto-retry is cancelled");
  assert.ok(stopAt > cancelAt, "threads.stop runs after the cancel");
  assert.equal(h.store.get(row.id)!.last_seq, 7);
  assert.equal(h.sends.length, 0);
});

test("PLUG-196 #2: a failed auto-retry cancel keeps the wake unconfirmed", async () => {
  const h = makeHarness({ retryCancelFails: 1 });
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.retryPendingRows.set("thr_e1", [{}]);
  const wake = () => [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: ping" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ];
  h.eventLog.set("thr_e1", wake());
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  // Cancel failed → the stop is unconfirmed: no stop call, the cursor
  // stays so the next pass retries the whole silent-stop path.
  assert.deepEqual(h.stops, []);
  assert.equal(h.store.get(row.id)!.last_seq, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  assert.deepEqual(h.stops, ["thr_e1"], "the retry pass stops it");
  assert.equal(h.store.get(row.id)!.last_seq, 7);
});

test("PLUG-196 #3: the all-tracker verdict reads past a full window", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // 26 tracker wakes fill the first 50-event window; the coordinator's
  // tell sits just past it — judging by the window alone would silent-
  // stop a genuinely woken executor.
  const log: WatchdogThreadEvent[] = [];
  for (let i = 0; i < 26; i++) {
    log.push(
      ev(2 * i + 1, "client/turn/requested", T0 + i * 200, {
        input: [
          { text: `New comment on task PLUG-1 from thr_x: n${i}` },
        ],
      }),
      ev(2 * i + 2, "turn/started", T0 + i * 200 + 100),
    );
  }
  log.push(
    ev(53, "client/turn/requested", T0 + 6000, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
    ev(54, "turn/started", T0 + 6100),
  );
  h.eventLog.set("thr_e1", log);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 54 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running", "a request past the window revives");
  assert.equal(fresh.revived_count, 1);
  assert.deepEqual(h.stops, [], "no silent stop on a genuine wake");
});

test("PLUG-196 #3: a full all-tracker flood still stops silently", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  // 27 tracker wakes = 54 events — the verdict needs the second page.
  const log: WatchdogThreadEvent[] = [];
  for (let i = 0; i < 27; i++) {
    log.push(
      ev(2 * i + 1, "client/turn/requested", T0 + i * 200, {
        input: [
          { text: `New comment on task PLUG-1 from thr_x: n${i}` },
        ],
      }),
      ev(2 * i + 2, "turn/started", T0 + i * 200 + 100),
    );
  }
  h.eventLog.set("thr_e1", log);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 54 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.revived_count, 0);
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(fresh.last_seq, 54, "the whole flood is consumed");
  assert.equal(h.sends.length, 0);
});

test("PLUG-193 #2: stalled + tracker wake → silent stop, no false suppression line", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "stalled");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: ping" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "stalled");
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(fresh.last_seq, 7);
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "a tracker wake must not claim «поднял новый ход»",
  );
  // A REAL wake on the same row still suppresses — the silent path
  // leaves no one-shot mark that would swallow it.
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.get("thr_e1")!.push(
    ev(8, "client/turn/requested", T0 + 5000, {
      input: [{ text: "[bb message from thread:thr_coord] стоп" }],
    }),
    ev(9, "turn/started", T0 + 5100),
  );
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 9 });
  assert.equal(h.stops.length, 2);
  assert.equal(
    h.sends.filter(
      (x) =>
        x.threadId === "thr_coord" &&
        /поднял новый ход/.test(JSON.stringify(x.input)),
    ).length,
    1,
    "the genuine wake gets its single suppression line",
  );
});

test("PLUG-193 #3: reconcile revives a terminal row woken during a restart", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin"); // already delivered
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // The coordinator replied while the plugin was down — the event kick
  // never arrived; the turn already ran and finished.
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "[bb message from thread:thr_coord] ответ" }],
    }),
    ev(7, "turn/started", T0 + 100),
    ev(8, "turn/completed", T0 + 2000, { status: "completed" }),
  ]);
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
});

test("PLUG-193 #4: the last_seq sync covers only rows terminal at the migration", async () => {
  const h = makeHarness();
  const legacy = h.insertActive({ taskKey: "PLUG-8", threadId: "thr_old" });
  h.store.setStatus(legacy.id, "done");
  h.store.advanceLastSeq(legacy.id, 5);
  h.store.setResultNotified(legacy.id, "legacy");
  const fresh = h.insertActive({ taskKey: "PLUG-9", threadId: "thr_new" });
  h.store.setStatus(fresh.id, "done");
  h.store.advanceLastSeq(fresh.id, 5);
  h.store.setResultNotified(fresh.id, "plugin"); // closed AFTER rollout
  h.threadDtos.set("thr_old", dto("thr_old", "idle"));
  h.threadDtos.set("thr_new", dto("thr_new", "active"));
  // Both threads hold a post-cursor tracker wake; only the legacy row
  // is force-advanced — the post-rollout row gets the §16.2 wake rule.
  const wake = () => [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: ping" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ];
  h.eventLog.set("thr_old", wake());
  h.eventLog.set("thr_new", wake());
  await h.wd.reconcile();
  assert.equal(
    h.store.get(legacy.id)!.last_seq,
    7,
    "legacy cursor lifted to the journal tip",
  );
  assert.deepEqual(
    h.stops,
    ["thr_new"],
    "the post-rollout row's wake is handled, not skipped by the sync",
  );
  assert.equal(h.store.get(fresh.id)!.status, "done");
  // Once per process: a wake landing while the plugin runs is
  // onThreadEvents' job — the next pass does not rescan clean rows.
  h.eventLog.get("thr_new")!.push(
    ev(8, "client/turn/requested", T0 + 5000, {
      input: [{ text: "New comment on task PLUG-9 from thr_y: again" }],
    }),
    ev(9, "turn/started", T0 + 5100),
  );
  await h.wd.reconcile();
  assert.equal(h.stops.length, 1, "no rescan after the startup pass");
});

test("PLUG-193 #4: an unreadable journal bounds the last_seq sync retries", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-10", threadId: "thr_blk" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "legacy");
  h.eventsBlocked.add("thr_blk");
  h.threadDtos.set("thr_blk", dto("thr_blk", "idle")); // exists — retries
  h.store.metaSet("legacy-lastseq-attempts", "9");
  await h.wd.reconcile();
  assert.equal(
    h.store.metaGet("legacy-lastseq"),
    "1",
    "gives up after the pass bound with a journal error",
  );
});

test("PLUG-190 #6: failed without autoFallback + retry-cancel failure → ONE message", async () => {
  // pending answers: empty for the thread.failed gate (the failure is a
  // real outcome), then non-empty for toFailed's own cancel (whose one
  // attempt fails), then non-empty→empty for the reconcile's retry.
  const h = makeHarness({ retryCancelFails: 1 });
  const row = h.insertActive({
    threadId: "thr_e1",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.retryStatusScript.push([], [{ id: 1 }], [{ id: 1 }], []);
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // thread.failed → toFailed: the first (and only) «завершился с ошибкой».
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "boom");
  const first = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(first.length, 1);
  assert.match(JSON.stringify(first[0]!.input), /завершился с ошибкой/);
  assert.ok(
    h.store.findSetupError(h.store.get(row.id)!, "watchdog-stop"),
    "the failed cancel marked the row for the §7 retry",
  );
  // The reconcile retries the cancel — now it succeeds. The confirmed
  // stop must NOT re-report «завершился с ошибкой» (no autoFallback →
  // nothing to reissue and the failure was already announced).
  await h.wd.reconcile();
  const coordSends = h.sends.filter((x) => x.threadId === "thr_coord");
  assert.equal(
    coordSends.length,
    1,
    "reconcile must not send a second outcome message",
  );
  assert.ok(
    !h.store.findSetupError(h.store.get(row.id)!, "watchdog-stop"),
    "watchdog-stop cleared after the confirmed cancel",
  );
});

// ── §17.2 r26 ────────────────────────────────────────────────────────

test("§17.2 (С2): idle without the turn's turn/completed stays running", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.queues.set("thr_e1", []);
  // The turn started but its completion was never read — the turn is
  // still in flight and idle alone is not `done`.
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 - 1000)]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "running");
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "running");
  // ...until the completion actually lands.
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  assert.equal(h.store.get(row.id)!.status, "done");
});

test("§17.2 (e2e 7): item/completed contextCompaction fires the §3 reminder", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  // a second coordinator's row — its counts must not enter thr_coord's memo
  const other = h.store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_c2",
    projectId: "proj_main",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
  });
  h.store.setStatus(other.id, "running");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // Codex never sends thread/compacted — the compaction is an
  // item/completed whose item type is contextCompaction.
  h.eventLog.set("thr_coord", [
    ev(9, "item/completed", T0, { item: { type: "contextCompaction" } }),
  ]);
  await h.wd.reconcile(); // first sight initializes the cursor
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    0,
  );
  h.eventLog.set("thr_coord", [
    ev(9, "item/completed", T0, { item: { type: "contextCompaction" } }),
    ev(10, "item/completed", T0 + 60_000, {
      item: { type: "contextCompaction" },
    }),
  ]);
  await h.wd.reconcile();
  const memos = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /сжат/.test(JSON.stringify(x.input)),
  );
  assert.equal(memos.length, 1);
  // §17.2 (мелко 6): the memo counts ONLY this coordinator's rows.
  assert.match(JSON.stringify(memos[0]!.input), /running: 1/);
  // an ordinary item/completed is not a compaction — no second reminder
  h.eventLog.set("thr_coord", [
    ev(9, "item/completed", T0, { item: { type: "contextCompaction" } }),
    ev(10, "item/completed", T0 + 60_000, {
      item: { type: "contextCompaction" },
    }),
    ev(11, "item/completed", T0 + 120_000, {
      item: { type: "agentMessage" },
    }),
  ]);
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    1,
  );
});

test("§17.2 (e2e 8): --preset first-response window resolves per provider", async () => {
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    firstResponseSeconds: 30,
    maxRunSeconds: 6000,
    firstResponseSecondsByProvider: { agy: 45 },
    levels: {
      simple: { chain: ["simple"], autoFallback: false },
      strict: { chain: ["strict"], autoFallback: false },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode" },
      strict: {
        preset: "strict",
        provider: "acp-devin",
        firstResponseSeconds: 90,
      },
    },
  });
  const h = makeHarness({ policyText: policy });
  // Row 1: preset one-off on acp-devin — the same-provider ROUTE window
  // (strict 90 s) wins over byProvider and the global 30 s.
  const row1 = h.insertActive({
    threadId: "thr_e1",
    route: "preset:oneoff",
    preset: "oneoff",
    provider: "acp-devin",
  });
  // Row 2: preset one-off on agy — no same-provider route window, so
  // firstResponseSecondsByProvider (45 s) applies.
  const row2 = h.insertActive({
    taskKey: "PLUG-2",
    threadId: "thr_e2",
    route: "preset:two",
    preset: "two",
    provider: "agy",
  });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  h.eventLog.set("thr_e2", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  await h.wd.onThreadEvents({ thread: dto("thr_e2"), sequence: 1 });
  h.setNow(T0 + 31_000); // past the global 30 s — neither stalled
  await h.wd.checkTimers();
  assert.equal(h.store.get(row1.id)!.status, "running");
  assert.equal(h.store.get(row2.id)!.status, "running");
  h.setNow(T0 + 46_000); // past agy's 45 s provider window
  await h.wd.checkTimers();
  assert.equal(h.store.get(row2.id)!.status, "stalled");
  assert.equal(h.store.get(row1.id)!.status, "running");
  h.setNow(T0 + 91_000); // past strict's 90 s same-provider route window
  await h.wd.checkTimers();
  assert.equal(h.store.get(row1.id)!.status, "stalled");
});

test("§17.2 (e2e 4): the silent tracker stop mutes parentNotifications off→auto", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: one" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  const cmds = h.calls.map((c) => c.join(" "));
  const off = cmds.indexOf(
    "thread update thr_e1 --parent-notifications off",
  );
  const auto = cmds.indexOf(
    "thread update thr_e1 --parent-notifications auto",
  );
  assert.ok(off >= 0, "the stop is muted first");
  assert.ok(auto > off, "auto is restored after the confirmed stop");
  assert.deepEqual(h.stops, ["thr_e1"]);
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    0,
    "the intentionally stopped wake never reaches the coordinator",
  );
});

test("§17.2 (мелко 1): result_commits counts from continue_from, not the base", async () => {
  const repo = makeExecutorRepo({ commits: 2 });
  const continueFrom = git(repo, ["rev-parse", "HEAD~1"]);
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.db
    .prepare("UPDATE delegations SET continue_from = ? WHERE id = ?")
    .run(continueFrom, row.id);
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_commits, 1, "only this round's commits count");
});

test("§17.2 r26 (PLUG-211 Б4): a failed `auto` restore keeps the mark — reconcile restores it", async () => {
  // `thread update ... auto` fails once — as if the plugin restarted
  // between the confirmed stop and the delivery restore.
  let autoFails = 1;
  const h = makeHarness({
    cli: (args) => {
      if (
        args.join(" ") ===
          "thread update thr_e1 --parent-notifications auto" &&
        autoFails-- > 0
      ) {
        return { exitCode: 1, stdout: "", stderr: "update failed" };
      }
      return undefined;
    },
  });
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: one" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  // the stop confirmed but `auto` failed — the thread stays muted and
  // the row carries the notify-muted mark (written BEFORE `off`)
  assert.equal(
    h.threadDtos.get("thr_e1")!.parentNotifications,
    "off",
    "delivery stayed muted",
  );
  assert.ok(
    h.store.findSetupError(h.store.get(row.id)!, "notify-muted"),
    "the mark stands while muted",
  );
  // restart/reconcile: the §7 pass restores `auto` and clears the mark
  await h.wd.reconcile();
  assert.equal(h.threadDtos.get("thr_e1")!.parentNotifications, "auto");
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "notify-muted"),
    undefined,
  );
});

test("§17.2 r26 (PLUG-211 Б4): a gone thread's mark is just cleared", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_gone" });
  h.store.setStatus(row.id, "done");
  h.store.addSetupError(row.id, "notify-muted", "thr_gone");
  // no DTO — the thread is gone; the §7 pass drops the mark without a
  // thread update call
  const s = await h.wd.reconcile();
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "notify-muted"),
    undefined,
  );
  assert.equal(
    h.calls.filter((c) => c.join(" ").includes("parent-notifications"))
      .length,
    0,
  );
});

test("§17.2 r26 (PLUG-211 С1): a compaction behind a flood of item/completed is still found", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // first sight seeds the cursor at the journal tip
  h.eventLog.set("thr_coord", [ev(1, "turn/started", T0)]);
  await h.wd.reconcile();
  // then a compaction + 60 ordinary item/completed — the old fixed
  // `desc limit 50` by-types window would have lost the compaction
  const log = [ev(2, "thread/compacted", T0 + 1000)];
  for (let i = 0; i < 60; i++) {
    log.push(
      ev(3 + i, "item/completed", T0 + 2000 + i * 100, {
        item: { type: "agentMessage" },
      }),
    );
  }
  h.eventLog.set("thr_coord", log);
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter(
      (x) =>
        x.threadId === "thr_coord" &&
        /сжат/.test(JSON.stringify(x.input)),
    ).length,
    1,
    "the cursor scan by types finds the buried compaction",
  );
  await h.wd.reconcile(); // no repeat
  assert.equal(
    h.sends.filter((x) => /сжат/.test(JSON.stringify(x.input))).length,
    1,
  );
});

test("§17.2 r26 (PLUG-211 С4): a refused reissue comments the reason exactly once", async () => {
  const h = makeHarness({
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show"))
        return { exitCode: 1, stdout: "", stderr: "preset gone" };
      if (key.startsWith("tasks threads"))
        return ok(JSON.stringify({ taskThreads: [] }));
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db
    .prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`)
    .run(T0 - 6 * 60_000, row2.id);
  await h.wd.reconcile();
  const comments = h.calls.filter((c) =>
    c.join(" ").startsWith("tasks comment PLUG-1"),
  );
  assert.equal(
    comments.length,
    1,
    "the watchdog's report comments the refusal — dispatchToRoute must not add a second",
  );
});

test("§17.2 r26 (PLUG-211 С3): no branch start point → commits stays null, no «коммитов нет»", async () => {
  const repo = makeExecutorRepo({ commits: 1 });
  // wipe the branch reflog — no `continue_from` AND no
  // `branch: Created from` anchor → the start point is unknown
  execFileSync("git", [
    "-C",
    repo,
    "reflog",
    "expire",
    "--expire=now",
    "refs/heads/exec-branch",
  ]);
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(
    fresh.result_commits,
    null,
    "no start point — the count is unknown, not 0",
  );
  assert.doesNotMatch(fresh.setup_errors, /коммитов нет/);
});

test("§17.2 r26 (PLUG-215 мелко 1): the compaction pair across passes fires ONE reminder", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_coord", [ev(8, "turn/started", T0)]);
  await h.wd.reconcile(); // seeds the cursor at the journal tip
  // claude-code emits ONE compaction as a pair ~1 seq apart: the
  // item/completed half lands first, the pass runs between the halves.
  h.eventLog
    .get("thr_coord")!
    .push(
      ev(9, "item/completed", T0 + 100, {
        item: { type: "contextCompaction" },
      }),
    );
  await h.wd.reconcile();
  const reminds = () =>
    h.sends.filter(
      (x) =>
        x.threadId === "thr_coord" && /сжат/.test(JSON.stringify(x.input)),
    ).length;
  assert.equal(reminds(), 1);
  // the thread/compacted half arrives in the next pass — same compaction
  h.eventLog.get("thr_coord")!.push(ev(10, "thread/compacted", T0 + 300));
  await h.wd.reconcile();
  assert.equal(reminds(), 1, "the pair's second half is not a new compaction");
  // a genuinely NEW compaction well past the pair still reminds
  h.eventLog
    .get("thr_coord")!
    .push(
      ev(30, "item/completed", T0 + 90_000, {
        item: { type: "contextCompaction" },
      }),
    );
  await h.wd.reconcile();
  assert.equal(reminds(), 2);
});

test("§17.2 r26 (PLUG-215 мелко 3): a compaction-reminder failure does not skip the notify-muted restore", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.store.addSetupError(row.id, "notify-muted", "thr_e1");
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "idle", {
      parentThreadId: "thr_coord",
      parentNotifications: "off",
    }),
  );
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // the compaction pass dies on its cursor read — the `auto` restore
  // must still run in the same reconcile.
  const origMetaGet = h.store.metaGet.bind(h.store);
  h.store.metaGet = (key: string) => {
    if (key.startsWith("compact-")) throw new Error("meta gone (test)");
    return origMetaGet(key);
  };
  const s = await h.wd.reconcile();
  assert.ok(
    s.errors.some((e) => /compact reminders: meta gone/.test(e)),
    "the reminder failure is reported",
  );
  assert.equal(
    h.threadDtos.get("thr_e1")!.parentNotifications,
    "auto",
    "the restore still ran",
  );
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "notify-muted"),
    undefined,
    "the mark cleared",
  );
});

test("reconcile: a dispatching row with thread_id runs tasks attach first (r30 г)", async () => {
  // the crash window: thread_id recorded, the attach never ran — the
  // reconcile's finish steps must attach before anything else
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_e1",
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "auto",
      visibility: "hidden",
    }),
  );
  const summary = await h.wd.reconcile();
  assert.equal(summary.finalized, 1);
  const cmds = h.calls.map((c) => c.join(" "));
  assert.ok(cmds.includes("tasks attach PLUG-1 --thread thr_e1"));
  assert.ok(cmds.includes("tasks update PLUG-1 --status in_progress"));
  assert.equal(h.store.get(row.id)!.status, "running");
});

test("reconcile: a thread show read error performs NO update (r30 п.4)", async () => {
  const h = makeHarness({
    cli: (args) => {
      if (args.join(" ").startsWith("thread show"))
        return { exitCode: 1, stdout: "", stderr: "server down" };
      return undefined;
    },
  });
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.deepEqual(h.wdUpdates, [], "no blind threads.update");
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("thread update")),
    "no CLI re-apply either",
  );
  assert.match(h.store.get(row.id)!.setup_errors, /"step":"attach-verify"/);
  const notices = h.sends.filter((s) =>
    JSON.stringify(s.input).includes("не подтверждена"),
  );
  assert.equal(notices.length, 1, "one coordinator notice");
  // the next pass retries the read but does not notify twice
  await h.wd.reconcile();
  assert.equal(
    h.sends.filter((s) => JSON.stringify(s.input).includes("не подтверждена"))
      .length,
    1,
  );
});

test("reconcile: the title fallback skips a candidate labelled with ANOTHER delegationId (r30 е 4)", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  // an earlier, identically titled child that belongs to a DIFFERENT
  // record — the label proves it, so the title must not pick it
  h.threadDtos.set(
    "thr_foreign",
    dto("thr_foreign", "active", {
      parentThreadId: "thr_coord",
      title: "PLUG-1 · do it",
      createdAt: T0 - 5 * 60_000,
    }),
  );
  h.pluginMeta.set("thr_foreign", { delegationId: 999 });
  h.threadDtos.set(
    "thr_hit",
    dto("thr_hit", "active", {
      parentThreadId: "thr_coord",
      title: "PLUG-1 · do it",
      createdAt: T0 - 4 * 60_000,
    }),
  );
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  assert.equal(h.store.get(row.id)!.thread_id, "thr_hit");
});

test("reconcile: no label/title hit → bb tasks threads is the last resort for an UNMARKED row (r30 е 4)", async () => {
  const h = makeHarness({
    cli: (args) => {
      if (args.join(" ").startsWith("tasks threads"))
        return ok(
          JSON.stringify({
            taskThreads: [
              {
                threadId: "thr_e2",
                attachedAt: new Date(T0 - 1000).toISOString(),
              },
            ],
          }),
        );
      return undefined;
    },
  });
  // an old record from before the own-spawn marker existed — nothing
  // under the coordinator matches, yet its dispatch-era thread is still
  // found through the task attachment instead of being re-dispatched
  const row = h.insertActive({
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 6 * 60_000,
  });
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  assert.equal(h.store.get(row.id)!.thread_id, "thr_e2");
  assert.ok(
    h.calls.some((c) => c.join(" ").startsWith("tasks threads")),
    "tasks threads consulted without the own-spawn marker",
  );
  assert.equal(h.spawnCalls.length, 0, "no re-spawn");
});

test("reconcile: a confirmed binding clears recorded attach-verify errors (r30 п.4)", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set(
    "thr_e1",
    dto("thr_e1", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "auto",
      visibility: "hidden",
    }),
  );
  h.store.addSetupError(row.id, "attach-verify", "thread show: boom");
  h.store.addSetupError(row.id, "attach-verify", "threads.update: boom");
  await h.wd.reconcile();
  const errors = h.store.get(row.id)!.setup_errors;
  assert.doesNotMatch(errors, /"step":"attach-verify"/);
  assert.match(errors, /"step":"attach-verified","message":"auto"/);
  assert.deepEqual(h.wdUpdates, [], "bound thread → no update");
});

test("reconcile: a spawn refusal on a reissue marks the row failed (r30 е 2)", async () => {
  const h = makeHarness({
    spawnThrow: () =>
      Object.assign(new Error("HTTP 400: provider key rejected"), {
        code: "provider_error",
        status: 400,
        details: { reason: "provider key rejected" },
      }),
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );

  await h.wd.reconcile();
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.status, "failed"); // kept, not removed
  assert.equal(h.spawnCalls.length, 1, "the own-spawn path ran");
  assert.ok(
    !h.calls.some((c) => c.join(" ").startsWith("tasks dispatch")),
    "no dispatch fallback on a plain 4xx",
  );
  assert.match(
    JSON.stringify(h.sends.at(-1)!.input),
    /перевыпуск потерян/,
  );
});

// ── §17 r31 «Вердикт обязателен» ────────────────────────────────────────

/** A reviewer/auditor row completing its turn with the given events and
 * thread output. */
const reviewerRow = (
  h: ReturnType<typeof makeHarness>,
  opts: {
    level: string;
    threadId: string;
    events: WatchdogThreadEvent[];
    output?: string | null;
  },
) => {
  const row = h.insertActive({
    threadId: opts.threadId,
    level: opts.level,
    route: "simple",
  });
  h.threadDtos.set(opts.threadId, dto(opts.threadId, "idle"));
  if (opts.output !== undefined) h.outputs.set(opts.threadId, opts.output);
  h.eventLog.set(opts.threadId, opts.events);
  return row;
};

const idleOnce = async (
  h: ReturnType<typeof makeHarness>,
  threadId: string,
  seq: number,
) => {
  await h.wd.onThreadEvents({ thread: dto(threadId), sequence: seq });
  await h.wd.onThreadIdle(dto(threadId, "idle"));
};

test("§17 r31: ревьюер без вердикта — running + одно напоминание, без досылки §16.5", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "просто отчёт, вердикта нет",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.ok(fresh.verdict_nudged_at != null);
  assert.equal(fresh.verdict_nudge_seq, 2);
  const nudges = h.sends.filter((m) => m.threadId === "thr_r");
  assert.equal(nudges.length, 1);
  assert.match(
    JSON.stringify(nudges[0]!.input),
    /вердиктом/,
  );
  // §16.5's own delivery did not ride alongside.
  assert.ok(
    !h.sends.some(
      (m) =>
        m.threadId === "thr_coord" &&
        JSON.stringify(m.input).includes(", done"),
    ),
  );
  // Re-evaluating the SAME completed turn is not a second miss (r31:
  // only a turn started after the reminder counts).
  await h.wd.onThreadIdle(dto("thr_r", "idle"));
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(h.sends.filter((m) => m.threadId === "thr_r").length, 1);
});

test("§17 r31: вердикт после напоминания — обычный путь done", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "просто отчёт",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  assert.equal(h.store.get(row.id)!.status, "running");
  // The reviewer answered the reminder with a new turn + a verdict.
  h.outputs.set("thr_r", 'итог\n{"verdict":"OK","blockers":0}');
  h.eventLog.set("thr_r", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_r", 4);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
});

test("§17 r31: второй промах ревьюера — done без ОК, одна строка координатору", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "отчёт без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  assert.equal(h.store.get(row.id)!.status, "running");
  // A new turn after the reminder, again without a verdict.
  h.eventLog.set("thr_r", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_r", 4);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.ok(fresh.result_notified_at != null);
  const coord = h.sends.filter((m) => m.threadId === "thr_coord");
  assert.ok(
    coord.some((m) =>
      /ревью PLUG-1 без вердикта/.test(JSON.stringify(m.input)),
    ),
    "одна строка «ревью без вердикта»",
  );
  assert.ok(
    !coord.some((m) => JSON.stringify(m.input).includes("исполнитель закончил")),
    "досылка §16.5 не шла рядом",
  );
});

test("§17 r31: незавершённая фоновая задача откладывает напоминание", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "отчёт без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(1.5 as never, "item/started", T0 + 5, {
        item: { type: "backgroundTask", id: "bt-1" },
      }),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.verdict_nudged_at, null);
  assert.ok(!h.sends.some((m) => m.threadId === "thr_r"));
});

test("§17 r31: вердикт ревьюера в комментарии задачи принимается", async () => {
  const h = makeHarness({
    cli: (args) =>
      args.join(" ").startsWith("tasks show")
        ? ok(
            JSON.stringify({
              comments: [
                {
                  kind: "agent",
                  threadId: "thr_r",
                  body: 'итог\n{"verdict":"OK","blockers":0}',
                  createdAt: "2026-01-01",
                },
              ],
            }),
          )
        : undefined,
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "сообщение без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  assert.equal(h.store.get(row.id)!.status, "done");
});

test("§18.5 (ревью Н7): review.verdict порождается на пути сторожа, один раз", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: 'итог\n{"verdict":"CHANGES","blockers":2}',
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  assert.equal(h.store.get(row.id)!.status, "done");
  const kinds = h.store.listEvents().map((e) => e.kind);
  assert.deepEqual(kinds, ["delegation.done", "review.verdict"]);
  const doc = JSON.parse(
    h.store.listEvents("review.verdict")[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(doc.verdict, "CHANGES");
  assert.equal(doc.blockers, 2);
  assert.equal(doc.delegationId, row.id);
  assert.equal(doc.task, "PLUG-1");
});

test("§17 r31 + ADR-0049: вердикт аудитора в валидном комментарии — единый fallback, считается вердиктом", async () => {
  const h = makeHarness({
    cli: (args) =>
      args.join(" ").startsWith("tasks show")
        ? ok(
            JSON.stringify({
              comments: [
                {
                  kind: "agent",
                  threadId: "thr_a",
                  body: '{"verdict":"APPROVE","findings":[]}',
                  createdAt: "2026-01-01",
                },
              ],
            }),
          )
        : undefined,
  });
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_a",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_a", 2);
  // ADR-0049: the unified fallback reads valid reviewer comments — a
  // comment-only verdict counts (tie-break by created_at,id), no nudge.
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  const nudges = h.sends.filter((m) => m.threadId === "thr_a");
  assert.equal(nudges.length, 0);
});

test("§17 r31: аудитор второй раз без вердикта — выкладка rejected «аудит без вердикта»", async () => {
  const h = makeHarness({});
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_a",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_a", 2);
  assert.equal(h.store.get(row.id)!.status, "running");
  h.eventLog.set("thr_a", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_a", 4);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  const relAfter = h.store.getRelease(rel.id)!;
  assert.equal(relAfter.status, "rejected");
  assert.match(relAfter.error ?? "", /аудит без вердикта/);
  // п.5 r10: строка записана в выкладку и доставлена — отметка стоит
  assert.ok(relAfter.notified_at != null && relAfter.notified_at > 0);
  assert.ok(
    h.sends.some(
      (m) =>
        m.threadId === "thr_coord" &&
        /аудит выкладки PLUG-1 без вердикта/.test(JSON.stringify(m.input)),
    ),
  );
});

test("§17 r31 (п.5 r10): сбой send при отказе — строка ждёт досмотра насоса", async () => {
  // два сбоя: напоминание исполнителю и итоговая строка координатору
  const h = makeHarness({ sendFails: 2 });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_a",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_a", 2);
  h.eventLog.set("thr_a", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_a", 4);
  const relAfter = h.store.getRelease(rel.id)!;
  assert.equal(relAfter.status, "rejected");
  assert.match(relAfter.notice_text ?? "", /без вердикта/);
  assert.equal(relAfter.notified_at, null, "недоставлена — досмотр насоса");
  assert.ok(
    !h.sends.some(
      (m) =>
        m.threadId === "thr_coord" &&
        /без вердикта/.test(JSON.stringify(m.input)),
    ),
  );
});

test("§17 r31: вердикт аудитора в сообщении треда — обычный done", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_a",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "item/completed", T0 + 9, {
        item: {
          type: "agentMessage",
          text: '{"verdict":"APPROVE","findings":[]}',
        },
      }),
      ev(3, "turn/completed", T0 + 10, { status: "completed" }),
    ],
    output: '{"verdict":"APPROVE","findings":[]}',
  });
  await idleOnce(h, "thr_a", 3);
  assert.equal(h.store.get(row.id)!.status, "done");
});

test("§17 r31: комментарий без JSON + вердикт в сообщении — напоминания нет", async () => {
  const h = makeHarness({
    cli: (args) =>
      args.join(" ").startsWith("tasks show")
        ? ok(
            JSON.stringify({
              comments: [
                {
                  kind: "agent",
                  threadId: "thr_r",
                  body: "итоговый отчёт без JSON-строки",
                  createdAt: "2026-01-01",
                },
              ],
            }),
          )
        : undefined,
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: 'итог\n{"verdict":"OK","blockers":0}',
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.verdict_nudged_at, null);
  assert.ok(!h.sends.some((m) => m.threadId === "thr_r"));
});

test("§17 r31 (ревью Н9): сбой чтения вершины журнала — напоминание не ставится", async () => {
  // journalTipSeq — единственный вызов events.list с desc+limit 1 без
  // types; он и ломаем. Остальные чтения журнала проходят.
  let failTip = true;
  const h = makeHarness({
    eventsListFail: (a) =>
      failTip && a.order === "desc" && a.limit === "1" && !a.types,
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "отчёт без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  // seq неизвестен — напоминание НЕ записано и НЕ отправлено
  assert.equal(fresh.verdict_nudged_at, null);
  assert.ok(!h.sends.some((m) => m.threadId === "thr_r"));
  // журнал ожил — следующий idle ставит ПЕРВОЕ напоминание, а не
  // засчитывает второй промах (ядро находки Н9: seq=0 травил счёт)
  failTip = false;
  await h.wd.onThreadIdle(dto("thr_r", "idle"));
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.ok(fresh.verdict_nudged_at != null);
  assert.equal(fresh.verdict_nudge_seq, 2);
});

test("§17 r31 (ревью Н10): выкладка уже отклонена насосом — второй строки нет", async () => {
  const h = makeHarness({});
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_a",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_a", 2);
  assert.equal(h.store.get(row.id)!.status, "running");
  // насос успел отклонить выкладку своей строкой до нашего второго промаха
  h.store.updateRelease(rel.id, {
    status: "rejected",
    error: "ответ не парсится",
  });
  h.eventLog.set("thr_a", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_a", 4);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  // «без вердикта» не досылается — перевод выкладки не наш (уже rejected)
  assert.ok(
    !h.sends.some(
      (m) =>
        m.threadId === "thr_coord" &&
        /без вердикта/.test(JSON.stringify(m.input)),
    ),
    "строка «аудит без вердикта» не дублируется",
  );
});

test("r10 п.4: release-audit — восстановление muted notify ставит off (§17.2)", async () => {
  const h = makeHarness({});
  const row = h.insertActive({
    threadId: "thr_a",
    level: "release-audit",
    route: "simple",
  });
  h.threadDtos.set("thr_a", dto("thr_a", "active"));
  h.store.addSetupError(row.id, "notify-muted", "thr_a");
  await h.wd.reconcile();
  assert.ok(
    h.calls.some(
      (c) => c.join(" ") === "thread update thr_a --parent-notifications off",
    ),
    "восстановление для release-audit возвращает off, не auto",
  );
  assert.equal(
    h.store.findSetupError(h.store.get(row.id)!, "notify-muted"),
    undefined,
    "метка снята после успешного восстановления",
  );
});

test("r10 п.4: release-audit — сверка привязки требует off (§7)", async () => {
  const h = makeHarness({});
  h.insertActive({
    threadId: "thr_a",
    level: "release-audit",
    route: "simple",
  });
  // привязан, но BB-сообщения включены — для аудита нужен off
  h.threadDtos.set(
    "thr_a",
    dto("thr_a", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "auto",
      visibility: "hidden",
    }),
  );
  await h.wd.reconcile();
  assert.ok(
    h.calls.some(
      (c) => c.join(" ") === "thread update thr_a --parent-notifications off",
    ),
    "сверка привязки тянет release-audit к off",
  );
});


test("§18.6: the compaction memo names the configured handoffPath", async () => {
  const h = makeHarness({ handoffPath: "/home/example/H.md" });
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_coord", [ev(9, "thread/compacted", T0)]);
  await h.wd.reconcile(); // seeds the cursor
  h.eventLog.set("thr_coord", [
    ev(9, "thread/compacted", T0),
    ev(10, "thread/compacted", T0 + 60_000),
  ]);
  await h.wd.reconcile();
  const msgs = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /сжат/.test(JSON.stringify(x.input)),
  );
  assert.equal(msgs.length, 1);
  assert.match(
    JSON.stringify(msgs[0]!.input),
    /Хендофф: \/home\/example\/H\.md/,
  );
});

test("§18.6: the compaction memo defaults to $BB_THREAD_STORAGE/HANDOFF.md", async () => {
  const h = makeHarness();
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_coord", [ev(9, "thread/compacted", T0)]);
  await h.wd.reconcile();
  h.eventLog.set("thr_coord", [
    ev(9, "thread/compacted", T0),
    ev(10, "thread/compacted", T0 + 60_000),
  ]);
  await h.wd.reconcile();
  const msgs = h.sends.filter(
    (x) => x.threadId === "thr_coord" && /сжат/.test(JSON.stringify(x.input)),
  );
  assert.equal(msgs.length, 1);
  assert.match(
    JSON.stringify(msgs[0]!.input),
    /Хендофф: \$BB_THREAD_STORAGE\/HANDOFF\.md/,
  );
});

test("PLUG-298: reissue matches chain index and used routes across aliases", async () => {
  const customPolicy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    firstResponseSeconds: 30,
    levels: {
      review: {
        role: "auditor",
        chain: ["review-new", "simple-alt"],
        autoFallback: true,
      },
    },
    routes: {
      "review-new": {
        preset: "simple",
        provider: "prov-x",
        quotaGroup: "tab",
      },
      "simple-alt": {
        preset: "simple-alt",
        provider: "agy",
      },
    },
    routeAliases: { "review-old": "review-new" },
  });
  const h = makeHarness({ policyText: customPolicy });
  // Row ran on legacy name "review-old" — an alias of "review-new".
  const row = h.insertActive({ threadId: "thr_e1", level: "review", route: "review-old" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const active = h.store.listActive();
  assert.equal(active.length, 1);
  // Reissued to next candidate in chain: "simple-alt", not restarting at review-new
  assert.equal(active[0]!.route, "simple-alt");
});

// §16.2 r33.10 (PLUG-158): `thread.active` on a FINISHED delegation —
// a `bb thread tell` rework — revives before the first `turn/started`.
test("PLUG-158: thread.active on a done row with a genuine request revives", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.store.setResultNotified(row.id, "plugin");
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  // The tell is queued (`client/turn/requested`) but the provider's
  // `turn/started` has not landed yet — the gap the fix covers.
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0 + 100, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
  ]);
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.revived_count, 1);
  assert.equal(fresh.result_notified_at, null, "delivery re-armed");
  assert.equal(fresh.turn_started_at, T0, "the §5.1 clock opens at once");
  assert.equal(fresh.first_response_at, null);
  assert.equal(fresh.last_seq, 6, "the consumed request leaves the cursor");
});

test("PLUG-158: a landed turn/started re-stamps the revived clock", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0 + 100, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
    ev(7, "turn/started", T0 + 200),
  ]);
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(
    fresh.turn_started_at,
    T0 + 200,
    "the turn's own start time wins",
  );
});

test("PLUG-158: a tracker-only wake on thread.active does not revive", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: fyi" }],
    }),
  ]);
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.revived_count, 0);
  assert.equal(fresh.last_seq, 5, "cursor stays for the turn/started pass");
  assert.deepEqual(h.stops, [], "the §16.2 silent stop owns the stop");
  // …and once the turn/started lands, the existing path silent-stops it.
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0, {
      input: [{ text: "New comment on task PLUG-1 from thr_x: fyi" }],
    }),
    ev(7, "turn/started", T0 + 100),
  ]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.deepEqual(h.stops, ["thr_e1"]);
});

test("PLUG-158: a request-less thread.active does not revive", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  // An unattributed wake (auto-retry resume) — the turn/started pass
  // decides, never this early path.
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  assert.equal(h.store.get(row.id)!.status, "done");
  assert.equal(h.store.get(row.id)!.revived_count, 0);
});

test("PLUG-158: a tell to a past round on thread.active is suppressed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  // A NEWER delegation owns the task — the old thread must not work.
  const newer = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e2" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.threadDtos.set("thr_e2", dto("thr_e2", "active"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(6, "client/turn/requested", T0 + 100, {
      input: [{ text: "[bb message from thread:thr_coord] доделай" }],
    }),
  ]);
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done", "a past round never revives");
  assert.equal(fresh.revived_count, 0);
  assert.deepEqual(h.stops, ["thr_e1"], "the rogue turn is stopped");
  assert.equal(
    h.sends.filter((x) => x.threadId === "thr_coord").length,
    1,
    "the coordinator hears one line",
  );
  assert.equal(h.store.get(newer.id)!.status, "running");
});

test("PLUG-158: an unreadable journal defers the revive-on-active check", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-1", threadId: "thr_e1" });
  h.store.setStatus(row.id, "done");
  h.store.advanceLastSeq(row.id, 5);
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventsBlocked.add("thr_e1");
  await h.wd.onThreadActive(dto("thr_e1", "active"));
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done", "unproven is not a revive");
  assert.equal(fresh.revived_count, 0);
});

// §2.3 r34.17 (PLUG-438): the reissue refused by the Devin preset contract.
test("PLUG-438: reissue refused by devin-preset-contract → one wd.reissueRefused, no hold, new row failed", async () => {
  const devinFallbackPolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    firstResponseSeconds: 30,
    levels: { simple: { chain: ["simple", "simple-alt"], autoFallback: true } },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen" },
      "simple-alt": { preset: "simple-alt", provider: "acp-devin" },
    },
  });
  const h = makeHarness({
    policyText: devinFallbackPolicy,
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show simple-alt"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "acp-devin",
              modelId: "swe-2",
              reasoningLevel: "max",
              permissionMode: "full",
              environmentKind: "project-default",
            },
          }),
        );
      if (key.startsWith("tasks threads"))
        return ok(JSON.stringify({ taskThreads: [] }));
      return undefined;
    },
  });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();

  assert.equal(h.store.get(row.id)!.status, "reissued");
  const children = h.store.listByStatuses(["failed"]);
  assert.equal(children.length, 1);
  assert.equal(children[0]!.reissue_of, row.id);
  assert.equal(children[0]!.route, "simple-alt");
  const texts = h.sends.map((s) => JSON.stringify(s.input));
  const refused = texts.filter((x) => /перевыпуск потерян/.test(x));
  assert.equal(refused.length, 1, "exactly one wd.reissueRefused report");
  assert.match(
    refused[0]!,
    /для acp-devin нужны modelId swe-2-1-medium с reasoningLevel max, swe-2-flash-medium с reasoningLevel medium или modelId claude-opus-5-5-medium с reasoningLevel high, xhigh или max, в пресете: swe-2\/max/,
  );
  assert.ok(!texts.some((x) => /не удался/.test(x)), "no wd.reissueFailed");
  assert.deepEqual(
    h.store.holds().map((x) => x.quota_group ?? (x as { group?: string }).group),
    [],
    "dispatchRefusalIsUnavailable did not hold the route",
  );
  assert.equal(h.spawnCalls.length, 0);
  assert.deepEqual(
    new Set(h.calls.filter((c) => c.slice(0, 3).join(" ") === "tasks preset show").map((c) => c[3])),
    new Set(["simple-alt"]),
    "read only the selected substitute preset",
  );
});

test("PLUG-438: reconcile drives reissue_of row whose preset violates Devin contract → wd.reissueDispatchLost, no hold, row failed", async () => {
  const h = makeHarness({
    policyText: JSON.stringify({
      ...JSON.parse(POLICY),
      routes: {
        ...JSON.parse(POLICY).routes,
        "simple-alt": { preset: "simple-alt", provider: "acp-devin" },
      },
    }),
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show simple-alt"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "acp-devin",
              modelId: "swe-2",
              reasoningLevel: "max",
              permissionMode: "full",
              environmentKind: "project-default",
            },
          }),
        );
      if (key.startsWith("tasks threads"))
        return ok(JSON.stringify({ taskThreads: [] }));
      return undefined;
    },
  });
  const old = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.store.setStatus(old.id, "stalled");
  const row2 = h.store.reissue(old.id, {
    route: "simple-alt",
    preset: "simple-alt",
    provider: "acp-devin",
  })!;
  h.db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
    T0 - 6 * 60_000,
    row2.id,
  );

  const summary = await h.wd.reconcile();
  const fresh = h.store.get(row2.id)!;
  assert.equal(fresh.status, "failed");
  const texts = h.sends.map((s) => JSON.stringify(s.input));
  const lost = texts.filter((x) => /перевыпуск потерян/.test(x));
  assert.equal(lost.length, 1, "exactly one wd.reissueDispatchLost report");
  assert.match(
    lost[0]!,
    /для acp-devin нужны modelId swe-2-1-medium с reasoningLevel max, swe-2-flash-medium с reasoningLevel medium или modelId claude-opus-5-5-medium с reasoningLevel high, xhigh или max/,
  );
  assert.deepEqual(
    h.store.holds().map((x) => x.quota_group ?? (x as { group?: string }).group),
    [],
    "dispatchRefusalIsUnavailable did not hold the route",
  );
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(summary.errors.length, 1);
  assert.match(summary.errors[0]!, /reissue dispatch failed/);
});


// ── PLUG-448 / ADR-0049 race matrix: dispatch-unknown и §16.1 ─────────

test("PLUG-448 race matrix: exact metadata match wins without any title fallback", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  h.setNow(T0 + 6 * 60_000);
  h.threadDtos.set(
    "thr_exact",
    dto("thr_exact", "active", {
      parentThreadId: "thr_coord",
      parentNotifications: "off",
      visibility: "hidden",
      title: "completely different title",
      createdAt: T0,
      originPluginId: "orchestrator",
    }),
  );
  h.pluginMeta.set("thr_exact", { delegationId: row.id });
  const summary = await h.wd.reconcile();
  assert.equal(summary.relinked, 1);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.thread_id, "thr_exact");
  assert.equal(fresh.status, "running");
});

test("PLUG-448 race matrix: exact match under coordinator-cancel-pending is stopped, never finalized", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  h.store.addSetupError(row.id, "coordinator-cancel-pending", "spawn refusal outcome unknown");
  h.threadDtos.set(
    "thr_part",
    dto("thr_part", "active", {
      parentThreadId: "thr_coord",
      visibility: "hidden",
      title: "PLUG-1 · do it",
      createdAt: T0,
      originPluginId: "orchestrator",
    }),
  );
  h.pluginMeta.set("thr_part", { delegationId: row.id });
  // First the queue cannot be proven empty: the row keeps the unique-index
  // holder and no stop is falsely confirmed.
  h.queues.set("thr_part", [{}]);
  await h.wd.reconcile();
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.equal(fresh.thread_id, "thr_part");
  assert.match(fresh.setup_errors, /coordinator-cancel-pending/);
  assert.equal(h.stops.length, 0);

  h.queues.set("thr_part", []);
  await h.wd.reconcile();
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.thread_id, "thr_part");
  assert.ok(!fresh.setup_errors.includes("coordinator-cancel-pending"));
  assert.deepEqual(h.stops, ["thr_part"]);
});

test("PLUG-448 race matrix: title-only candidate is NOT proof — exact negative is atomic thread-not-created", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  h.store.addSetupError(row.id, "coordinator-cancel-pending", "test");
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });
  // Same task-key title and right parentage, but no exact metadata label:
  // the old fallback would have stolen this thread; ADR-0049 must not.
  h.threadDtos.set(
    "thr_title_only",
    dto("thr_title_only", "active", {
      parentThreadId: "thr_coord",
      visibility: "hidden",
      title: "PLUG-1 · do it",
      createdAt: T0,
      originPluginId: "orchestrator",
    }),
  );
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.thread_id, null);
  assert.match(fresh.setup_errors, /thread-not-created/);
  assert.equal(h.store.getRelease(rel.id)!.status, "failed");
  assert.match(
    h.store.getRelease(rel.id)!.error ?? "",
    /не удалось запустить аудит выкладки/,
  );
});

test("PLUG-448 race matrix: metadata API outage is not thread-not-created", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  await assert.rejects(
    findExactDelegatedThreadId(row, {
      list: async () => {
        throw new Error("metadata down");
      },
      getPluginMetadata: async () => null,
    }),
    (e: unknown) => (e as { code?: string }).code === "metadata-api-unavailable",
  );
  assert.equal(h.store.get(row.id)!.status, "dispatching");
  assert.ok(!h.store.get(row.id)!.setup_errors.includes("thread-not-created"));
});

test("PLUG-448 race matrix: exact metadata search reads past the first page", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  const all = Array.from({ length: 201 }, (_, i) => ({
    id: `thr_page_${i}`,
    createdAt: T0,
  }));
  const metadata = new Map<string, Record<string, unknown>>([
    ["thr_page_200", { delegationId: row.id }],
  ]);
  const found = await findExactDelegatedThreadId(row, {
    list: async (args) =>
      all.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 200)),
    getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? null,
  });
  assert.equal(found, "thr_page_200");
});

test("PLUG-448 race matrix: queued message blocks reissue until the stop is fully confirmed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  // A malformed/un-deletable queue row makes the queue non-provable-empty;
  // the successor must not be inserted even if the thread can stop.
  h.queues.set("thr_e1", [{}]);
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "stalled");
  assert.match(fresh.setup_errors, /watchdog-stop/);
  assert.equal(h.store.listByStatuses(["reissued"]).length, 0);
  assert.equal(h.stops.length, 0, "stop is not attempted before queue cleanup");

  // Next reconcile can delete the well-formed row, stop, re-read empty
  // queue/retry state and only then insert the successor.
  h.queues.set("thr_e1", [{ id: "qm_1" }]);
  await h.wd.reconcile();
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "reissued");
  assert.equal(h.stops.length, 1);
  assert.equal((h.queues.get("thr_e1") ?? []).length, 0);
  const successor = h.store.listActive()[0]!;
  assert.equal(successor.reissue_of, row.id);
});

test("PLUG-448 race matrix: exact negative stays uncertain without atomic-spawn capability", async () => {
  const h = makeHarness({
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: false,
      immutablePluginMetadata: false,
      version: "0.49.0",
    }),
  });
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 10 * 60_000,
  });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "dispatching");
  assert.equal(fresh.thread_id, null);
  assert.match(fresh.setup_errors, /server-atomic-spawn-unsupported/);
  assert.ok(!fresh.setup_errors.includes('"step":"thread-not-created"'));
  assert.equal(h.store.getRelease(rel.id)!.status, "auditing");
});

test("PLUG-448 race matrix: transient metadata outages recover and relink exact thread", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 10 * 60_000,
  });
  const originalList = h.threads.list;
  let failures = 2;
  h.threads.list = async (args: Parameters<typeof originalList>[0]) => {
    if (failures > 0) {
      failures--;
      throw new Error("metadata down");
    }
    return originalList(args);
  };
  await h.wd.reconcile();
  await h.wd.reconcile();
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "dispatching");
  assert.match(fresh.setup_errors, /metadata-api-outage-count/);

  h.threadDtos.set(
    "thr_exact",
    dto("thr_exact", "active", {
      parentThreadId: "thr_coord",
      visibility: "hidden",
      createdAt: T0 + 1,
      originPluginId: "orchestrator",
    }),
  );
  h.pluginMeta.set("thr_exact", { delegationId: row.id });
  await h.wd.reconcile();
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.thread_id, "thr_exact");
  assert.ok(!fresh.setup_errors.includes("metadata-api-outage-count"));
  assert.ok(!fresh.setup_errors.includes("metadata-api-unavailable"));
});

test("PLUG-448 race matrix: tenth consecutive metadata outage fails release but keeps dispatching index", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0 - 10 * 60_000,
  });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/nonexistent-copy",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });
  h.threads.list = async () => {
    throw new Error("metadata down");
  };
  for (let i = 0; i < 9; i++) await h.wd.reconcile();
  assert.equal(h.store.getRelease(rel.id)!.status, "auditing");
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "dispatching");
  assert.match(fresh.setup_errors, /retry-exhausted:metadata-api-unavailable/);
  assert.equal(h.store.getRelease(rel.id)!.status, "failed");
  assert.throws(
    () =>
      h.store.insert({
        taskKey: "PLUG-1",
        coordinatorThreadId: "thr_coord",
        level: "release-audit",
        route: "ra1",
        preset: "ra1",
        provider: "p",
      }),
    /UNIQUE|unique/i,
  );
});

test("PLUG-448 race matrix: terminal release-audit reissue-pending recovery resumes pre-spawn unavailable refusal on fallback route", async () => {
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    levels: {
      "release-audit": { chain: ["simple", "simple-alt"], autoFallback: true },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen", trust: "trusted-cloud" },
      "simple-alt": { preset: "simple-alt", provider: "agy", trust: "trusted-cloud" },
    },
  });
  const releaseRepo = join(makeTempDir("wd-rel-"), "repo");
  mkdirSync(join(releaseRepo, ".git"), { recursive: true });
  const releaseOrigin = "https://example.test/repo.git";
  const h = makeHarness({
    policyText,
    cli: (args) => args.join(" ").startsWith("project list")
      ? ok(JSON.stringify([{ id: "proj_main", sources: [{ type: "local_path", path: releaseRepo, isDefault: true }] }]))
      : undefined,
  });
  (h.stepsDeps as { cmd?: unknown; localHostId?: unknown }).cmd = {
    run: async (_file: string, args: string[]) => {
      const key = args.join(" ");
      if (key.includes("remote get-url origin")) return ok(releaseOrigin);
      if (key.includes("rev-parse --git-common-dir")) return ok(".git");
      return { exitCode: 1, stdout: "", stderr: "unexpected git call" };
    },
  };
  (h.stepsDeps.threads as { get?: unknown }).get = async () => ({
    id: "thr_coord",
    projectId: "proj_main",
    environment: {
      id: "env_coord",
      projectId: "proj_main",
      hostId: "host_1",
      path: releaseRepo,
      isGitRepo: true,
      status: "ready",
    },
  });
  (h.stepsDeps as { cmd?: unknown; localHostId?: unknown }).localHostId = async () => "host_1";
  const row = h.insertActive({
    level: "release-audit",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
    threadId: null,
    status: "dispatching",
  });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: releaseRepo,
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });
  assert.equal(
    h.store.failReleaseAuditDispatchRefused(row.id, "model not found", "dispatch-failed"),
    true,
  );
  const crashed = h.store.get(row.id)!;
  assert.equal(crashed.status, "failed");
  assert.match(crashed.setup_errors, /reissue-pending/);
  assert.match(crashed.setup_errors, /dispatch-refused:dispatch-failed/);
  await h.wd.reconcile();
  const active = h.store.listActive().find((r) => r.level === "release-audit");
  assert.ok(active, "recovery inserted fallback successor");
  assert.equal(active!.route, "simple-alt");
  assert.equal(active!.status, "running");
  assert.equal(h.store.get(row.id)!.status, "reissued");
});

test("PLUG-448 race matrix: reissue spawn is refused closed without atomic-spawn capability", async () => {
  const h = makeHarness({
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: false,
      immutablePluginMetadata: true,
      version: "0.49.0",
    }),
  });
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
  });
  await assert.rejects(
    dispatchToRoute(row, { onDispatchFailure: "fail" }, h.stepsDeps),
    (e: unknown) => (e as OrchestratorError).code === "server-atomic-spawn-unsupported",
  );
  assert.equal(h.spawnCalls.length, 0);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "dispatching");
  assert.match(fresh.setup_errors, /server-atomic-spawn-unsupported/);
});

test("PLUG-448 race matrix: crash after thread_id write resumes dispatch finalization", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: "thr_part",
    status: "dispatching",
    createdAt: T0 - 10 * 60_000,
  });
  h.threadDtos.set(
    "thr_part",
    dto("thr_part", "active", {
      parentThreadId: "thr_coord",
      visibility: "hidden",
      originPluginId: "orchestrator",
    }),
  );
  await h.wd.reconcile();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.thread_id, "thr_part");
  assert.equal(fresh.status, "running");
});

test("PLUG-448 race matrix: live reissue pre-spawn unavailable refusal falls back without spawn", async () => {
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    firstResponseSeconds: 30,
    levels: {
      "release-audit": { chain: ["simple", "simple-alt", "strict"], autoFallback: true },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen", trust: "trusted-cloud" },
      "simple-alt": {
        preset: "simple-alt",
        provider: "agy",
        unavailablePatterns: ["no default machine"],
        trust: "trusted-cloud",
      },
      strict: { preset: "strict", provider: "acp-devin", trust: "trusted-cloud" },
    },
  });
  const releaseRepo2 = join(makeTempDir("wd-rel-"), "repo");
  mkdirSync(join(releaseRepo2, ".git"), { recursive: true });
  const releaseOrigin2 = "https://example.test/repo.git";
  const h = makeHarness({
    policyText,
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("project list")) {
        return ok(JSON.stringify([{ id: "proj_main", sources: [{ type: "local_path", path: releaseRepo2, isDefault: true }] }]));
      }
      if (key.startsWith("tasks preset show simple-alt")) {
        return ok(JSON.stringify({
          preset: {
            providerId: "agy",
            modelId: "m1",
            reasoningLevel: "medium",
            permissionMode: "auto",
            environmentKind: "new-worktree",
          },
        }));
      }
      return undefined;
    },
  });
  (h.stepsDeps as { cmd?: unknown; localHostId?: unknown }).cmd = {
    run: async (_file: string, args: string[]) => {
      const key = args.join(" ");
      if (key.includes("remote get-url origin")) return ok(releaseOrigin2);
      if (key.includes("rev-parse --git-common-dir")) return ok(".git");
      return { exitCode: 1, stdout: "", stderr: "unexpected git call" };
    },
  };
  (h.stepsDeps.threads as { get?: unknown }).get = async () => ({
    id: "thr_coord",
    projectId: "proj_main",
    environment: {
      id: "env_coord",
      projectId: "proj_main",
      hostId: "host_1",
      path: releaseRepo2,
      isGitRepo: true,
      status: "ready",
    },
  });
  (h.stepsDeps as { cmd?: unknown; localHostId?: unknown }).localHostId = async () => "host_1";
  const row = h.insertActive({
    level: "release-audit",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
    threadId: "thr_old_audit",
  });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: releaseRepo2,
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });
  h.threadDtos.set("thr_old_audit", dto("thr_old_audit", "active"));
  h.eventLog.set("thr_old_audit", [ev(1, "turn/started", T0)]);
  await h.wd.onThreadEvents({ thread: dto("thr_old_audit"), sequence: 1 });
  let hostReads = 0;
  h.stepsDeps.primaryHostId = async () => (hostReads++ === 0 ? "" : "host_1");
  h.setNow(T0 + 31_000);
  await h.wd.checkTimers();
  const active = h.store
    .listActive()
    .find((r) => r.level === "release-audit" && r.reissue_of != null);
  assert.ok(active, "strict fallback successor is active");
  assert.equal(active!.route, "strict");
  assert.equal(active!.status, "running");
  assert.equal(h.spawnCalls.length, 1, "only the strict fallback reached spawn");
  assert.equal(
    h.store.listByStatuses(["reissued"]).filter((r) => r.level === "release-audit").length,
    2,
    "original and refused simple-alt predecessors are reissued",
  );
});

test("PLUG-448: open background item waits and does not finalize delegation despite verdict in threads.output", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: 'итог\n{"verdict":"OK","blockers":0}',
    events: [
      ev(1, "turn/started", T0),
      ev(1.5 as never, "item/started", T0 + 5, {
        item: { type: "backgroundTask", id: "bt-1" },
      }),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  let fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running", "delegation remains running while background item is open");
  assert.equal(h.store.listEvents("review.verdict").length, 0, "no verdict emitted while background work is open");

  // After the background item completes, next idle cycle finalizes to done
  h.eventLog.set("thr_r", [
    ev(1, "turn/started", T0),
    ev(1.5 as never, "item/started", T0 + 5, {
      item: { type: "backgroundTask", id: "bt-1" },
    }),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ev(3, "item/backgroundTask/completed", T0 + 15, {
      item: { type: "backgroundTask", id: "bt-1" },
    }),
  ]);
  await idleOnce(h, "thr_r", 3);
  fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  const event = h.store.listEvents("review.verdict")[0];
  assert.ok(event, "review.verdict event emitted");
  const doc = JSON.parse(event.payload) as Record<string, unknown>;
  assert.equal(doc.verdict, "OK");
  assert.equal(doc.blockers, 0);
});

test("PLUG-448: valid verdict in threads.output finalizes delegation despite openBackgroundItem events.list failure", async () => {
  let bgCalls = 0;
  const h = makeHarness({
    eventsListFail: (args) => {
      if (args.order === "desc" && args.limit === "100" && !args.types) {
        bgCalls++;
        return bgCalls > 1;
      }
      return false;
    },
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: 'итог\n{"verdict":"OK","blockers":0}',
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  const event = h.store.listEvents("review.verdict")[0];
  assert.ok(event, "review.verdict event emitted");
  const doc = JSON.parse(event.payload) as Record<string, unknown>;
  assert.equal(doc.verdict, "OK");
  assert.equal(doc.blockers, 0);
});

test("PLUG-448: valid verdict in task comments finalizes delegation despite openBackgroundItem events.list failure", async () => {
  let bgCalls = 0;
  const h = makeHarness({
    cli: (args) =>
      args.join(" ").startsWith("tasks show")
        ? ok(
            JSON.stringify({
              comments: [
                {
                  kind: "agent",
                  threadId: "thr_r",
                  body: 'итог\n{"verdict":"OK","blockers":0}',
                  createdAt: "2026-01-01",
                },
              ],
            }),
          )
        : undefined,
    eventsListFail: (args) => {
      if (args.order === "desc" && args.limit === "100" && !args.types) {
        bgCalls++;
        return bgCalls > 1;
      }
      return false;
    },
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "сообщение без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  const event = h.store.listEvents("review.verdict")[0];
  assert.ok(event, "review.verdict event emitted");
  const doc = JSON.parse(event.payload) as Record<string, unknown>;
  assert.equal(doc.verdict, "OK");
  assert.equal(doc.blockers, 0);
});

test("PLUG-448: missing verdict with openBackgroundItem events.list failure sets readFailure and records verdict-read-failure", async () => {
  let bgCalls = 0;
  const h = makeHarness({
    eventsListFail: (args) => {
      if (args.order === "desc" && args.limit === "100" && !args.types) {
        bgCalls++;
        return bgCalls > 1;
      }
      return false;
    },
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_r",
    output: "сообщение без вердикта",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_r", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running");
  assert.match(fresh.setup_errors, /verdict-read-failure/);
});

test("PLUG-448: findExactDelegatedThreadId throws metadata-api-unavailable when candidate list mutates during control scan", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });
  let callCount = 0;
  await assert.rejects(
    findExactDelegatedThreadId(row, {
      list: async () => {
        callCount++;
        if (callCount === 1) {
          return [{ id: "thr_1", createdAt: T0 }];
        }
        return [
          { id: "thr_1", createdAt: T0 },
          { id: "thr_2", createdAt: T0 },
        ];
      },
      getPluginMetadata: async () => null,
    }),
    (e: unknown) =>
      (e as OrchestratorError).code === "metadata-api-unavailable" &&
      /metadata search candidate list changed between control reads/.test(
        (e as OrchestratorError).message,
      ),
  );
});

test("PLUG-448: reconcileUpstreamPass backfills terminal_at and unlinks audit packets older than 24h", async () => {
  const unlinked: string[] = [];
  const h = makeHarness({
    fs: {
      unlink: async (p: string) => {
        unlinked.push(p);
      },
    },
  });

  const nowMs = 100_000_000;
  h.setNow(nowMs);

  // 1. Release with terminal_at = null -> must be backfilled
  const relBackfill = h.store.insertRelease({
    taskKey: "PLUG-BF",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relBackfill.id, ["auditing"], "published");
  h.db
    .prepare("UPDATE releases SET terminal_at = NULL, updated_at = 2000, created_at = 1000 WHERE id = ?")
    .run(relBackfill.id);

  // 2. Published release older than 24h with audit packet
  const relPub = h.store.insertRelease({
    taskKey: "PLUG-PUB",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relPub.id, ["auditing"], "published");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 25 * 3600 * 1000, "/tmp/audit-pub.json", relPub.id);

  // 3. Failed release older than 24h with audit packet
  const relFail = h.store.insertRelease({
    taskKey: "PLUG-FAIL",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relFail.id, ["auditing"], "failed");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 26 * 3600 * 1000, "/tmp/audit-fail.json", relFail.id);

  // 4. Rejected release older than 24h with audit packet
  const relRej = h.store.insertRelease({
    taskKey: "PLUG-REJ",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relRej.id, ["auditing"], "rejected");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 30 * 3600 * 1000, "/tmp/audit-rej.json", relRej.id);

  // 5. Recent release (only 1 hour old) -> must NOT be cleaned
  const relRecent = h.store.insertRelease({
    taskKey: "PLUG-RECENT",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relRecent.id, ["auditing"], "published");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 1 * 3600 * 1000, "/tmp/audit-recent.json", relRecent.id);

  await h.wd.reconcileUpstream();

  // Assert backfill occurred
  const bf = h.store.getRelease(relBackfill.id)!;
  assert.equal(bf.terminal_at, 2000, "terminal_at backfilled to updated_at");

  // Assert unlinks for stale published/failed/rejected
  assert.deepEqual(unlinked.sort(), [
    "/tmp/audit-fail.json",
    "/tmp/audit-pub.json",
    "/tmp/audit-rej.json",
  ]);

  // Assert DB fields cleared for stale
  assert.equal(h.store.getRelease(relPub.id)!.audit_packet_path, null);
  assert.equal(h.store.getRelease(relFail.id)!.audit_packet_path, null);
  assert.equal(h.store.getRelease(relRej.id)!.audit_packet_path, null);

  // Assert recent release keeps its packet
  assert.equal(
    h.store.getRelease(relRecent.id)!.audit_packet_path,
    "/tmp/audit-recent.json",
  );
});

test("PLUG-448: reconcileUpstreamPass handles ENOENT (clears field) and EACCES (preserves field and logs)", async () => {
  const unlinked: string[] = [];
  const h = makeHarness({
    fs: {
      unlink: async (p: string) => {
        unlinked.push(p);
        if (p.includes("enoent")) {
          const err = new Error("ENOENT: no such file or directory");
          (err as any).code = "ENOENT";
          throw err;
        }
        if (p.includes("eacces")) {
          const err = new Error("EACCES: permission denied");
          (err as any).code = "EACCES";
          throw err;
        }
      },
    },
  });

  const nowMs = 100_000_000;
  h.setNow(nowMs);

  const relEnoent = h.store.insertRelease({
    taskKey: "PLUG-ENO",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relEnoent.id, ["auditing"], "published");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 25 * 3600 * 1000, "/tmp/enoent.json", relEnoent.id);

  const relEacces = h.store.insertRelease({
    taskKey: "PLUG-EAC",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(relEacces.id, ["auditing"], "failed");
  h.db
    .prepare(
      "UPDATE releases SET terminal_at = ?, audit_packet_path = ? WHERE id = ?",
    )
    .run(nowMs - 25 * 3600 * 1000, "/tmp/eacces.json", relEacces.id);

  await h.wd.reconcileUpstream();

  // ENOENT should clear field
  assert.equal(
    h.store.getRelease(relEnoent.id)!.audit_packet_path,
    null,
    "ENOENT clears audit_packet_path in DB",
  );

  // EACCES should preserve field for retry on next ticks
  assert.equal(
    h.store.getRelease(relEacces.id)!.audit_packet_path,
    "/tmp/eacces.json",
    "EACCES preserves audit_packet_path in DB",
  );

  // Warning logged
  assert.ok(
    h.warns.some((w) => w.includes("/tmp/eacces.json")),
    "warning logged for EACCES",
  );
});

test("PLUG-448: findExactDelegatedThreadId uses batch RPC (experimental_listPluginMetadata and listPluginMetadata) and falls back to getPluginMetadata", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });

  const candidates = [
    { id: "thr_1", createdAt: T0 },
    { id: "thr_2", createdAt: T0 },
    { id: "thr_3", createdAt: T0 },
  ];

  // 1. With experimental_listPluginMetadata
  let batchCalls = 0;
  let singleCalls = 0;
  const foundExp = await findExactDelegatedThreadId(row, {
    list: async () => candidates,
    experimental_listPluginMetadata: async ({ pluginId, threadIds }) => {
      batchCalls++;
      assert.equal(pluginId, "orchestrator");
      assert.deepEqual(threadIds, ["thr_1", "thr_2", "thr_3"]);
      return [
        { threadId: "thr_1", metadata: { other: 1 } },
        { threadId: "thr_2", metadata: { delegationId: row.id } },
        { threadId: "thr_3", metadata: { delegationId: 999 } },
      ];
    },
    getPluginMetadata: async () => {
      singleCalls++;
      return null;
    },
  });
  assert.equal(foundExp, "thr_2");
  assert.equal(batchCalls, 2, "called batch RPC once per control scan (2 total)");
  assert.equal(singleCalls, 0, "did not call getPluginMetadata when batch RPC was available");

  // 2. With listPluginMetadata
  let listBatchCalls = 0;
  const foundList = await findExactDelegatedThreadId(row, {
    list: async () => candidates,
    listPluginMetadata: async ({ pluginId, threadIds }) => {
      listBatchCalls++;
      assert.equal(pluginId, "orchestrator");
      assert.deepEqual(threadIds, ["thr_1", "thr_2", "thr_3"]);
      return {
        thr_1: { other: 1 },
        thr_2: { delegationId: row.id },
        thr_3: { delegationId: 999 },
      };
    },
  });
  assert.equal(foundList, "thr_2");
  assert.equal(listBatchCalls, 2);

  // 3. Fallback when neither batch RPC is available
  let fallbackCalls = 0;
  const foundFallback = await findExactDelegatedThreadId(row, {
    list: async () => candidates,
    getPluginMetadata: async ({ threadId }) => {
      fallbackCalls++;
      if (threadId === "thr_2") return { delegationId: String(row.id) };
      return null;
    },
  });
  assert.equal(foundFallback, "thr_2");
  assert.equal(fallbackCalls, 6, "called getPluginMetadata 3 candidates * 2 control scans = 6");
});

test("PLUG-448: outcomeAndMaybeReissue silently clears reissue-pending when release is already terminal", async () => {
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    levels: {
      "release-audit": { chain: ["simple", "simple-alt"], autoFallback: true },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode" },
      "simple-alt": { preset: "simple-alt", provider: "agy" },
    },
  });
  const h = makeHarness({ policyText });
  const row = h.insertActive({
    level: "release-audit",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
    threadId: "thr_aud",
    status: "running",
  });
  h.store.addSetupError(row.id, "reissue-pending", "quota");
  h.db.prepare("UPDATE delegations SET status = 'quota' WHERE id = ?").run(row.id);

  // Create a release for this task that is already TERMINAL ('published')
  const rel = h.store.insertRelease({
    taskKey: row.task_key,
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  h.store.transitionReleaseStatus(rel.id, ["auditing"], "published");
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
    auditPacketPath: "/etc/hosts",
    auditHeadSha: "f".repeat(40),
  });

  // Trigger outcome decision via watchdog reconcile
  await h.wd.reconcile();

  // The delegation should have finished reissue-pending
  const after = h.store.get(row.id)!;
  assert.equal(
    after.setup_errors.includes('"step":"reissue-pending"'),
    false,
    "reissue-pending cleared",
  );
  assert.equal(after.status, "quota");
  assert.ok(after.finished_at != null, "finished_at is set");

  // Verify SILENT completion: NO messages to coordinator, NO task comments
  assert.equal(h.sends.length, 0, "no coordinator messages sent");
  const taskComments = h.calls.filter(
    (c) => c[0] === "tasks" && c[1] === "comment",
  );
  assert.equal(taskComments.length, 0, "no task comments posted");
});

test("PLUG-448: findExactDelegatedThreadId chunks 201+ candidates into batches of <=200 and fails closed on any chunk error", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    level: "release-audit",
    threadId: null,
    status: "dispatching",
    createdAt: T0,
  });

  // 205 candidates: chunk 1 will have 200 items, chunk 2 will have 5 items
  const candidates = Array.from({ length: 205 }, (_, i) => ({
    id: `thr_${String(i).padStart(3, "0")}`,
    createdAt: T0,
  }));
  const targetId = "thr_202";

  // 1. Success path with batch RPC (experimental_listPluginMetadata)
  const batchCalls: { pluginId: string; threadIds: string[] }[] = [];
  const found = await findExactDelegatedThreadId(row, {
    list: async ({ offset = 0, limit = 200 }: { offset?: number; limit?: number } = {}) =>
      candidates.slice(offset, offset + limit),
    experimental_listPluginMetadata: async ({ pluginId, threadIds }) => {
      batchCalls.push({ pluginId, threadIds });
      assert.ok(threadIds.length <= 200, `chunk size ${threadIds.length} must be <= 200`);
      return threadIds.map((id) => ({
        threadId: id,
        metadata: id === targetId ? { delegationId: row.id } : null,
      }));
    },
  });
  assert.equal(found, targetId);
  // 2 scans * 2 chunks = 4 batch RPC calls
  assert.equal(batchCalls.length, 4, "2 control scans * 2 chunks = 4 batch RPC calls");
  assert.equal(batchCalls[0]?.threadIds.length, 200, "first chunk is 200");
  assert.equal(batchCalls[1]?.threadIds.length, 5, "second chunk is 5");
  assert.equal(batchCalls[2]?.threadIds.length, 200, "second scan first chunk is 200");
  assert.equal(batchCalls[3]?.threadIds.length, 5, "second scan second chunk is 5");

  // 2. Failure path: error in any chunk throws metadata-api-unavailable
  let callIndex = 0;
  await assert.rejects(
    findExactDelegatedThreadId(row, {
      list: async ({ offset = 0, limit = 200 }: { offset?: number; limit?: number } = {}) =>
        candidates.slice(offset, offset + limit),
      listPluginMetadata: async ({ threadIds }) => {
        callIndex++;
        if (threadIds.length === 5) {
          throw new Error("transient chunk error");
        }
        return Object.fromEntries(threadIds.map((id) => [id, null]));
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof OrchestratorError);
      assert.equal(err.code, "metadata-api-unavailable");
      assert.match(err.message, /transient chunk error/);
      return true;
    },
  );
});

test("PLUG-448: reviewerVerdict does not accept legacy journal verdict after output and comments read without verdict", async () => {
  const h = makeHarness({});
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_aud",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "item/completed", T0 + 10, {
        item: {
          type: "agentMessage",
          text: '{"verdict":"APPROVE","findings":[]}',
        },
      }),
      ev(3, "turn/completed", T0 + 20, { status: "completed" }),
    ],
    output: "отчёт готов, но json вердикта здесь нет",
  });
  // Output has no verdict, comments return empty:
  // Legacy journal fallback must NOT be used. First miss triggers nudge and remains running.
  await idleOnce(h, "thr_aud", 3);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "running", "must remain running under nudge, not done");
  assert.ok(fresh.verdict_nudged_at != null, "nudge recorded");
  assert.equal(h.store.releasesByStatuses(["published"]).length, 0, "not published from journal");
});

test("PLUG-448: watchdog sends single coordinator notification on review-verdict-unreadable without duplicates", async () => {
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    timing: { reviewVerdictMaxAttempts: 1 },
    levels: { review: { chain: ["simple"], autoFallback: false } },
    routes: { simple: { preset: "simple", provider: "p" } },
  });
  const h = makeHarness({
    policyText,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks show")) {
        throw new Error("tracker api unavailable");
      }
      return ok();
    },
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_rev",
    output: "no verdict json",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });

  // Pass 1: read failure (1 <= maxAttempts=1) -> remains running, no coordinator notification yet
  await idleOnce(h, "thr_rev", 2);
  let cur = h.store.get(row.id)!;
  assert.equal(cur.status, "running");
  assert.match(cur.setup_errors, /"step":"verdict-read-failure","message":"1"/);
  assert.equal(
    h.sends.filter((m) => m.threadId === "thr_coord").length,
    0,
    "no coordinator message on first read failure",
  );

  // Pass 2: count=2 > maxAttempts=1 -> transitions to failed, exactly one coordinator notification
  await idleOnce(h, "thr_rev", 2);
  cur = h.store.get(row.id)!;
  assert.equal(cur.status, "failed");
  assert.match(cur.setup_errors, /"step":"review-verdict-unreadable"/);
  const coordSends = h.sends.filter((m) => m.threadId === "thr_coord");
  assert.equal(coordSends.length, 1, "exactly one notification to coordinator");
  const msgText = JSON.stringify(coordSends[0]?.input ?? "");
  assert.match(
    msgText,
    /не удалось прочитать вердикт ревьюера из-за устойчивого сбоя API треда или трекера/,
  );

  // Pass 3: repeat idle evaluation -> no duplicate notification
  await idleOnce(h, "thr_rev", 2);
  const afterSends = h.sends.filter((m) => m.threadId === "thr_coord");
  assert.equal(afterSends.length, 1, "no duplicate notification on repeated pass");
});

test("PLUG-448: watchdog on release-audit unreadable delivers single release fail-closed notice without duplicate reviewVerdictUnreadable", async () => {
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    timing: { reviewVerdictMaxAttempts: 1 },
    levels: { "release-audit": { chain: ["simple"], autoFallback: true } },
    routes: { simple: { preset: "simple", provider: "p" } },
  });
  const h = makeHarness({
    policyText,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks show")) {
        throw new Error("tracker api unavailable");
      }
      return ok();
    },
  });
  const rel = h.store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
  });
  const row = reviewerRow(h, {
    level: "release-audit",
    threadId: "thr_audit",
    output: "no verdict json",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  h.store.updateRelease(rel.id, {
    auditDelegationId: row.id,
    auditRootDelegationId: row.id,
  });

  // Pass 1: read failure (1 <= 1) -> running, release remains auditing
  await idleOnce(h, "thr_audit", 2);
  let cur = h.store.get(row.id)!;
  assert.equal(cur.status, "running");
  assert.equal(h.store.getRelease(rel.id)!.status, "auditing");

  // Pass 2: count=2 > 1 -> delegation failed with review-verdict-unreadable, release failed rel.auditUnreadable
  await idleOnce(h, "thr_audit", 2);
  cur = h.store.get(row.id)!;
  assert.equal(cur.status, "failed");
  assert.match(cur.setup_errors, /"step":"review-verdict-unreadable"/);
  const freshRel = h.store.getRelease(rel.id)!;
  assert.equal(freshRel.status, "failed");
  assert.match(freshRel.error ?? "", /review-verdict-unreadable|вердикт аудита не читается/);

  // Exactly one release failure notice sent to coordinator, NO duplicate reviewVerdictUnreadable line
  const coordSends = h.sends.filter((m) => m.threadId === "thr_coord");
  assert.equal(coordSends.length, 1, "strictly one notice delivered to coordinator");
  const msgText = JSON.stringify(coordSends[0]?.input ?? "");
  assert.match(msgText, /отклонена fail-closed/);
  assert.ok(
    !msgText.includes("не удалось прочитать вердикт ревьюера из-за устойчивого сбоя"),
    "must not deliver duplicate reviewVerdictUnreadable message",
  );

  // Pass 3: repeat pass does not duplicate notice
  await idleOnce(h, "thr_audit", 2);
  assert.equal(
    h.sends.filter((m) => m.threadId === "thr_coord").length,
    1,
    "notice must not be duplicated on subsequent tick",
  );
});

test("PLUG-448: cancelReissuePending prevents store.reissue and preserves unique index until stop confirmed", async () => {
  const h = makeHarness();
  const row = h.insertActive({ taskKey: "PLUG-448-WD", threadId: "thr_wd" });
  h.store.setStatus(row.id, "stalled");
  h.store.addSetupError(row.id, "reissue-pending", "stalled");

  // Atomic cancel wins
  const won = h.store.cancelReissuePending(row.id, "thr_coord");
  assert.equal(won, true);

  const updated = h.store.get(row.id)!;
  assert.equal(updated.status, "running", "restores to running to hold index");
  assert.ok(!updated.setup_errors.includes('"step":"reissue-pending"'));
  assert.match(updated.setup_errors, /"step":"coordinator-cancel"/);
  assert.match(updated.setup_errors, /"step":"coordinator-cancel-pending"/);
  assert.equal(updated.result_notice, "self-cancel");

  // Reissue attempt fails
  const re = h.store.reissue(row.id, {
    route: "simple-alt",
    preset: "p",
    provider: "p",
  });
  assert.equal(re, undefined, "reissue must fail after cancelReissuePending");

  // Unique index is still occupied
  assert.ok(h.store.activeByTaskKey("PLUG-448-WD"));

  // Once stop is confirmed, completeCoordinatorCancel frees index
  h.store.completeCoordinatorCancel(row.id, "thr_coord");
  assert.equal(h.store.get(row.id)!.status, "cancelled");
  assert.equal(h.store.activeByTaskKey("PLUG-448-WD"), undefined, "index freed");
});

// ── Zero-Leak §3.2 п.1 / Б4: a recovered bwrap lifts an old sandbox hold ──

const POLICY_SANDBOX_REISSUE = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: { simple: { chain: ["simple", "simple-alt"], autoFallback: true } },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen", trust: "trusted-cloud" },
    "simple-alt": { preset: "simple-alt", provider: "agy", trust: "public" },
  },
});

test("Б4 reissue (snapshot-sandbox): an existing sandbox hold on the public reserve is re-probed live and lifted on the same attempt", async () => {
  const { setSandboxImplementedOverrideForTests } = await import("../src/zero-leak-gate.js");
  const { registerSandboxProber, recordSandboxProbe, SANDBOX_UNAVAILABLE_REASON_PREFIX } =
    await import("../src/zero-leak-sandbox.js");
  for (const recovered of [true, false]) {
    let probes = 0;
    setSandboxImplementedOverrideForTests(true);
    registerSandboxProber(async () => {
      probes++;
      return recovered
        ? { available: true }
        : { available: false, code: "sandbox-unavailable", reason: "userns restricted", stderr: "" };
    });
    try {
      // Б4: a project-default snapshot-sandbox launch needs a confirmed host
      // with a git source of the linked project (BB makes the managed
      // worktree from it) and a same-project coordinator in a git work tree.
      const source = join(makeTempDir("wd-src-"), "repo");
      mkdirSync(join(source, ".git"), { recursive: true });
      const h = makeHarness({
        policyText: POLICY_SANDBOX_REISSUE,
        cli: (args) => {
          if (args.join(" ") === "project list --json") {
            return ok(JSON.stringify([{ id: "proj_bb", sources: [{ type: "local_path", path: source, isDefault: true, hostId: "host_1" }] }]));
          }
          if (args.join(" ").startsWith("tasks show")) {
            return ok(JSON.stringify({
              task: { id: "t-1", key: args[2] ?? "PLUG-1", title: "do it", status: "todo" },
              project: { name: "p", linkedBbProjectId: "proj_bb" },
              subtasks: [],
              attachments: [],
              comments: [],
            }));
          }
          return undefined;
        },
      });
      (h.stepsDeps.threads as { get?: unknown }).get = async () => ({
        id: "thr_coord",
        projectId: "proj_bb",
        environment: { projectId: "proj_bb", hostId: "host_1", path: source, isGitRepo: true, status: "ready" },
      });
      (h.stepsDeps as { localHostId?: unknown }).localHostId = async () => "host_1";
      // A previous failed probe left a `sandbox` hold on the only reserve.
      h.store.hold(
        "simple-alt",
        h.getNow() + 60 * 60_000,
        `${SANDBOX_UNAVAILABLE_REASON_PREFIX} previous probe failed`,
        "sandbox",
      );
      const row = h.insertActive({ projectId: "proj_bb", threadId: "thr_e1", route: "simple" });
      h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
      h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
      await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
      h.setNow(T0 + 31_000);
      await h.wd.checkTimers();

      assert.ok(probes >= 1, "a live probe ran for the public candidate");
      const sandboxHolds = h.store.holds().filter((r) => r.quota_group === "simple-alt" && r.scope === "sandbox");
      if (recovered) {
        assert.equal(h.store.get(row.id)!.status, "reissued");
        const fresh = h.store.listActive()[0]!;
        assert.equal(fresh.route, "simple-alt", "the recovered public reserve is taken on this attempt");
        assert.equal(fresh.reissue_of, row.id);
        assert.equal(sandboxHolds.length, 0, "the old sandbox hold is lifted by the live probe");
      } else {
        assert.notEqual(h.store.get(row.id)!.status, "reissued");
        assert.equal(h.store.listActive().length, 0, "a still-broken bwrap never reaches the public reserve");
        assert.equal(sandboxHolds.length, 1, "the sandbox hold is renewed, not lifted");
      }
    } finally {
      registerSandboxProber(null);
      recordSandboxProbe(null);
      setSandboxImplementedOverrideForTests(undefined);
    }
  }
});

// ── §35.8: spec_review next step and spec-only code protection ─────────

const SPEC_HEAD = "1111111111111111111111111111111111111111";
const SPEC_BASE = "2222222222222222222222222222222222222222";

function specReviewRow(
  h: ReturnType<typeof makeHarness>,
  output: string,
): DelegationRow {
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_sr",
    output,
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  h.db.prepare(`UPDATE delegations SET attach = ? WHERE id = ?`).run(
    JSON.stringify({ kind: "spec_review", baseSha: SPEC_BASE, headSha: SPEC_HEAD }),
    row.id,
  );
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  return h.store.get(row.id)!;
}

test("§35.8 spec_review OK in shadow mode carries the implementation command", async () => {
  const h = makeHarness({ workGraphMode: () => "shadow" });
  specReviewRow(h, 'отчёт ревью\n{"verdict":"OK","blockers":0}');
  await idleOnce(h, "thr_sr", 2);
  await settleResults(h);
  const text = JSON.stringify(h.sends.map((m) => m.input));
  assert.match(text, new RegExp(`Следующий шаг: запусти реализацию — bb orchestrator delegate PLUG-1 --level simple --from ${SPEC_HEAD}`));
});

test("§35.8 strict spec_review OK points to automatic graph advancement without direct delegate", async () => {
  const h = makeHarness({ workGraphMode: () => "strict" });
  specReviewRow(h, 'отчёт ревью\n{"verdict":"OK","blockers":0}');
  await idleOnce(h, "thr_sr", 2);
  await settleResults(h);
  const text = JSON.stringify(h.sends.map((m) => m.input));
  assert.match(text, /Следующий шаг \(strict\): run-queue переведёт задачу PLUG-1 дальше автоматически/);
  assert.match(text, /bb orchestrator status PLUG-1/);
  assert.doesNotMatch(text, /запусти реализацию|delegate PLUG-1/);
});

test("§35.8 spec_review CHANGES in off mode carries amend and repeat-review commands", async () => {
  const h = makeHarness({ workGraphMode: () => "off" });
  specReviewRow(h, 'отчёт ревью\n{"verdict":"CHANGES","blockers":1}');
  await idleOnce(h, "thr_sr", 2);
  await settleResults(h);
  const text = JSON.stringify(h.sends.map((m) => m.input));
  assert.match(text, new RegExp(`delegate PLUG-1 --level spec --from ${SPEC_HEAD}`));
  assert.match(text, new RegExp(`--kind spec_review --base-sha ${SPEC_BASE} --from <новый-SHA>`));
});

test("§35.8 strict spec_review CHANGES uses graph wording; docs/cap fall back neutral", async () => {
  const h = makeHarness({ workGraphMode: () => "strict" });
  h.store.insertTask({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "simple",
    confirmationMode: "auto",
  });
  h.store.updateTask("PLUG-1", { node: "spec_review", status: "running", spec_review_rounds: 0 });
  specReviewRow(h, 'отчёт ревью\n{"verdict":"CHANGES","blockers":1}');
  await idleOnce(h, "thr_sr", 2);
  await settleResults(h);
  const featureText = JSON.stringify(h.sends.map((m) => m.input));
  assert.match(featureText, /run-queue обработает вердикт и вернёт PLUG-1 в spec/);
  assert.match(featureText, /reject PLUG-1 --target spec --reason/);
  assert.doesNotMatch(featureText, /resume PLUG-1|запусти реализацию/);

  const docsHarness = makeHarness({ workGraphMode: () => "strict" });
  docsHarness.store.insertTask({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "docs",
    level: "simple",
    confirmationMode: "auto",
  });
  docsHarness.store.updateTask("PLUG-1", { node: "spec_review", status: "running", spec_review_rounds: 0 });
  specReviewRow(docsHarness, 'отчёт ревью\n{"verdict":"CHANGES","blockers":1}');
  await idleOnce(docsHarness, "thr_sr", 2);
  await settleResults(docsHarness);
  const docsText = JSON.stringify(docsHarness.sends.map((m) => m.input));
  assert.match(docsText, /по правилам графа/);
  assert.match(docsText, /выход из blocked через resume — действие владельца/);
  assert.doesNotMatch(docsText, /reject PLUG-1|delegate PLUG-1|возьми resume|выполни resume/i);
});

test("§35.8 bbCarried spec_review still gets the compact next step without repeating the report", async () => {
  const h = makeHarness({ workGraphMode: () => "shadow" });
  specReviewRow(h, 'ДЛИННЫЙ_ОТЧЁТ_НЕ_ДУБЛИРОВАТЬ\n{"verdict":"OK","blockers":0}');
  h.eventLog.set("thr_coord", [childNotice(1, T0 + 20, "thr_sr")]);
  await idleOnce(h, "thr_sr", 2);
  await settleResults(h);
  const sent = h.sends.find((m) => m.threadId === "thr_coord");
  const text = JSON.stringify(sent?.input ?? []);
  assert.match(text, new RegExp(`--from ${SPEC_HEAD}`));
  assert.doesNotMatch(text, /ДЛИННЫЙ_ОТЧЁТ_НЕ_ДУБЛИРОВАТЬ/);
});

function makeSpecRepo(file: string) {
  const repo = makeTempDir("spec-round-");
  execFileSync("git", ["init", repo]);
  git(repo, ["config", "user.email", "a@b.c"]);
  git(repo, ["config", "user.name", "T"]);
  writeFileSync(join(repo, "base.txt"), "base");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  git(repo, ["checkout", "-b", "exec-branch"]);
  mkdirSync(join(repo, file.split("/").slice(0, -1).join("/") || "."), { recursive: true });
  writeFileSync(join(repo, file), "work");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec work"]);
  return repo;
}

async function runSpecRound(repo: string) {
  const h = makeHarness({ round: roundDeps(repo) });
  const row = h.insertActive({ threadId: "thr_spec", level: "spec", route: "simple" });
  h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_spec", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_spec", 2);
  return { h, row };
}

test("§35.8 spec executor with a code path fails without done, result_sha or autoFallback", async () => {
  const repo = makeSpecRepo("src/code.ts");
  const { h, row } = await runSpecRound(repo);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed");
  assert.equal(fresh.result_sha, null);
  assert.match(fresh.setup_errors ?? "", /spec-code-violation/);
  assert.equal(h.store.delegationsByTask("PLUG-1").length, 1, "no autoFallback reissue");
  const text = JSON.stringify(h.sends.map((m) => m.input));
  assert.match(text, /src\/code\.ts/);
});

test("§35.8 spec executor with a docs-only diff completes normally", async () => {
  const repo = makeSpecRepo("docs/specs/new.md");
  const { h, row } = await runSpecRound(repo);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(typeof fresh.result_sha, "string");
  assert.doesNotMatch(fresh.setup_errors ?? "", /spec-code-violation/);
});


test("PLUG-556: the spec gate sees the commit made after the reminder", async () => {
  const repo = makeSpecRepo("docs/specs/new.md");
  writeFileSync(join(repo, "code.ts"), "export const example = true;");
  const { h, row } = await runSpecRound(repo);
  assert.equal(h.store.get(row.id)?.status, "running");
  assert.match(JSON.stringify(h.sends), /1 из 2/);
  git(repo, ["add", "code.ts"]);
  git(repo, ["commit", "-m", "add forbidden code"]);
  h.eventLog.get("thr_spec")!.push(
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  );
  await idleOnce(h, "thr_spec", 4);
  assert.equal(h.store.get(row.id)?.status, "failed");
  assert.match(h.store.get(row.id)!.setup_errors, /spec-code-violation/);
});

test("PLUG-539 (CR5) a pinned local spec round reads HEAD once for the spec check and the gate", async () => {
  const repo = makeSpecRepo("docs/specs/new.md");
  const anchor = git(repo, ["rev-parse", "HEAD~1"]);
  const baseRound = roundDeps(repo);
  let headReads = 0;
  const h = makeHarness({
    round: {
      environment: baseRound.environment,
      git: async (r, args) => {
        if (args.length === 2 && args[0] === "rev-parse" && args[1] === "HEAD") headReads++;
        return baseRound.git(r, args);
      },
      gitResult: baseRound.gitResult,
    },
    rolePackGate: { env: gateEnv() },
  });
  const row = h.insertActive({ threadId: "thr_spec", level: "spec", route: "simple" });
  await pinRolePack(h, row.id, { extends: "executor", git: "docs-only" }, anchor);
  h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_spec", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_spec", 2);
  assert.equal(h.store.get(row.id)?.status, "done");
  assert.equal(headReads, 1);
});

test("§5.4/§15.2: failed on autoFallback=false writes chain-exhausted in the same UPDATE without reissue-decision-pending", async () => {
  const h = makeHarness();
  const row = h.insertActive({
    threadId: "thr_strict",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h.db.exec(`
    CREATE TEMP TABLE update_audit (status TEXT, setup_errors TEXT, finished_at INTEGER);
    CREATE TEMP TRIGGER watch_failed_update AFTER UPDATE ON delegations
    BEGIN
      INSERT INTO update_audit(status, setup_errors, finished_at)
      VALUES (NEW.status, NEW.setup_errors, NEW.finished_at);
    END;
  `);
  h.threadDtos.set("thr_strict", dto("thr_strict", "error"));
  await h.wd.onTurnFailed({ threadId: "thr_strict" });

  const updates = h.db
    .prepare(`SELECT status, setup_errors, finished_at FROM update_audit`)
    .all() as { status: string; setup_errors: string; finished_at: number | null }[];
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.status, "failed");
  assert.ok(updates[0]!.finished_at != null);
  assert.match(updates[0]!.setup_errors, /"step":"chain-exhausted","message":"auto-fallback-off@\d+"/);
  assert.doesNotMatch(updates[0]!.setup_errors, /reissue-decision-pending/);
});

test("§5.4/§15.2: review-verdict-unreadable on autoFallback=true writes excluded:review-verdict-unreadable in one UPDATE", async () => {
  const policyText = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
    timing: { reviewVerdictMaxAttempts: 1 },
    levels: { review: { chain: ["simple", "simple-alt"], autoFallback: true } },
    routes: {
      simple: { preset: "simple", provider: "p" },
      "simple-alt": { preset: "simple-alt", provider: "agy", trust: "public" },
    },
  });
  const h = makeHarness({
    policyText,
    cli: (args) => {
      if (args.join(" ").startsWith("tasks show")) {
        throw new Error("tracker api unavailable");
      }
      return ok();
    },
  });
  const row = reviewerRow(h, {
    level: "review",
    threadId: "thr_rev_af",
    output: "no verdict json",
    events: [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ],
  });
  await idleOnce(h, "thr_rev_af", 2);
  await idleOnce(h, "thr_rev_af", 2);
  const cur = h.store.get(row.id)!;
  assert.equal(cur.status, "failed");
  assert.ok(cur.finished_at != null);
  assert.match(cur.setup_errors, /"step":"chain-exhausted","message":"excluded:review-verdict-unreadable@\d+"/);
  assert.doesNotMatch(cur.setup_errors, /reissue-decision-pending/);
});

test("§5.4/§15.2: crash-before-reissue via setOutcomeStatus converges in reconcile (reissue or finalizeChain)", async () => {
  // Case A: next route available -> reconcile reissues and clears reissue-decision-pending
  const h1 = makeHarness({ dispatchThreadId: "thr_next" });
  const r1 = h1.insertActive({ threadId: "thr_e1", route: "simple" });
  h1.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  assert.equal(h1.store.setOutcomeStatus(r1.id, "stalled", T0 + 1000), true);
  let cur1 = h1.store.get(r1.id)!;
  assert.equal(cur1.status, "stalled");
  assert.equal(cur1.finished_at, T0 + 1000);
  assert.match(cur1.setup_errors, /"step":"reissue-decision-pending"/);
  await h1.wd.reconcile();
  cur1 = h1.store.get(r1.id)!;
  assert.equal(cur1.status, "reissued");
  assert.doesNotMatch(cur1.setup_errors, /reissue-decision-pending/);
  assert.equal(h1.store.listActive().length, 1);

  // Case B: no next route -> reconcile finalizes with chain-exhausted at decidedAt
  const h2 = makeHarness();
  const r2 = h2.insertActive({
    threadId: "thr_e2",
    route: "simple-alt",
    preset: "simple-alt",
    provider: "agy",
  });
  h2.threadDtos.set("thr_e2", dto("thr_e2", "idle"));
  assert.equal(h2.store.setOutcomeStatus(r2.id, "stalled", T0 + 1000), true);
  h2.setNow(T0 + 7_200_000);
  await h2.wd.reconcile();
  const cur2 = h2.store.get(r2.id)!;
  assert.equal(cur2.status, "stalled");
  assert.doesNotMatch(cur2.setup_errors, /reissue-decision-pending/);
  assert.match(
    cur2.setup_errors,
    new RegExp(`"step":"chain-exhausted","message":"no-next-route@${T0 + 7_200_000}"`),
  );

  // Case C: revived row with old chain-exhausted gets it stripped on new setOutcomeStatus
  h2.store.setStatus(r2.id, "running");
  assert.equal(h2.store.setOutcomeStatus(r2.id, "stalled", T0 + 8_000_000), true);
  const cur2Revived = h2.store.get(r2.id)!;
  assert.doesNotMatch(cur2Revived.setup_errors, /chain-exhausted/);
  assert.match(cur2Revived.setup_errors, /reissue-decision-pending/);
});

test("§5.4: a live reissue decision and a queued reconcile do not decide twice — one successor, no duplicate message", async () => {
  const h = makeHarness({ dispatchThreadId: "thr_next_live" });
  const row = h.insertActive({ threadId: "thr_live_dec", route: "simple" });
  h.threadDtos.set("thr_live_dec", dto("thr_live_dec", "error"));
  const origStop = h.threads.stop;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let gatedCalls = 0;
  h.threads.stop = async (a: { threadId: string }) => {
    if (a.threadId === "thr_live_dec" && gatedCalls++ === 0) await gate;
    return origStop(a);
  };
  // The live outcome path (awaiting the stop) and a reconcile tick arrive
  // together. Both go through the watchdog's serial queue, so here the
  // reconcile simply runs after the live decision; the in-flight guard
  // itself is exercised by the next test, which bypasses the queue.
  const live = h.wd.onThreadFailed(dto("thr_live_dec", "error"), "provider blew up");
  const rec = h.wd.reconcile();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([live, rec]);
  await h.wd.reconcile();
  // Exactly one successor: a second decision would add another row.
  assert.equal(h.store.listActive().length, 1);
  assert.equal(h.store.listActive()[0]!.reissue_of, row.id);
  assert.equal(h.store.listByStatuses(["reissued"]).length, 1);
  const cur = h.store.get(row.id)!;
  assert.equal(cur.status, "reissued");
  assert.doesNotMatch(cur.setup_errors, /reissue-decision-pending/);
  const texts = h.sends
    .filter((s) => s.threadId === row.coordinator_thread_id)
    .map((s) => JSON.stringify(s.input));
  assert.equal(new Set(texts).size, texts.length);
});

test("§5.4: decisionInFlight — a reconcile pass running concurrently with a live decision skips the row", async () => {
  // No serial queue: the reconcile pass really runs while the live
  // outcome path is parked inside its decision (awaiting the stop) with
  // `reissue-decision-pending` already in the row. Only the in-flight
  // guard keeps the pass from deciding the same row a second time.
  const h = makeHarness({
    dispatchThreadId: "thr_next_par",
    enqueue: <T>(fn: () => Promise<T>) => fn(),
  });
  const row = h.insertActive({ threadId: "thr_par_dec", route: "simple" });
  h.threadDtos.set("thr_par_dec", dto("thr_par_dec", "error"));
  const origStop = h.threads.stop;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let parked!: () => void;
  const parkedP = new Promise<void>((r) => (parked = r));
  let stopCalls = 0;
  h.threads.stop = async (a: { threadId: string }) => {
    if (a.threadId === "thr_par_dec") {
      stopCalls++;
      if (stopCalls === 1) {
        parked();
        await gate;
      }
    }
    return origStop(a);
  };
  const live = h.wd.onThreadFailed(dto("thr_par_dec", "error"), "provider blew up");
  await parkedP;
  // The live path is mid-decision: terminal status + pending marker.
  const mid = h.store.get(row.id)!;
  assert.equal(mid.status, "failed");
  assert.match(mid.setup_errors, /"step":"reissue-decision-pending"/);
  // The concurrent reconcile completes while the live path is parked —
  // and does not touch the row: no second stop, no successor yet.
  await h.wd.reconcile();
  assert.equal(stopCalls, 1);
  assert.equal(h.store.listActive().length, 0);
  assert.equal(h.store.get(row.id)!.status, "failed");
  release();
  await live;
  // The live decision alone produced exactly one successor.
  assert.equal(h.store.listActive().length, 1);
  assert.equal(h.store.listActive()[0]!.reissue_of, row.id);
  const cur = h.store.get(row.id)!;
  assert.equal(cur.status, "reissued");
  assert.doesNotMatch(cur.setup_errors, /reissue-decision-pending/);
  // A later pass (guard released) finds nothing left to decide.
  await h.wd.reconcile();
  assert.equal(h.store.listActive().length, 1);
  assert.equal(h.store.listByStatuses(["reissued"]).length, 1);
  const texts = h.sends
    .filter((s) => s.threadId === row.coordinator_thread_id)
    .map((s) => JSON.stringify(s.input));
  assert.equal(new Set(texts).size, texts.length);
});

test("PLUG-534 (H2) §16.5 compaction reminder includes recovery hint in ru and en once per compaction", async () => {
  for (const lang of ["ru", "en"] as const) {
    const t = createT(lang);
    const h = makeHarness({ t, handoffPath: "/x/h.md" });
    h.insertActive({ threadId: "thr_e1" });
    h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_coord", [ev(9, "thread/compacted", T0)]);
    await h.wd.reconcile(); // seeds cursor
    h.eventLog.set("thr_coord", [
      ev(9, "thread/compacted", T0),
      ev(10, "thread/compacted", T0 + 60_000),
    ]);
    await h.wd.reconcile();
    const matchRe = lang === "ru" ? /сжат/ : /compacted/;
    const msgs = h.sends.filter(
      (x) => x.threadId === "thr_coord" && matchRe.test(JSON.stringify(x.input)),
    );
    assert.equal(msgs.length, 1, `${lang}: one reminder per compaction`);
    const body = JSON.stringify(msgs[0]!.input);
    assert.ok(body.includes("/x/h.md"), `${lang}: includes configured handoff path`);
    assert.ok(body.includes("$BB_THREAD_STORAGE"), `${lang}: includes $BB_THREAD_STORAGE`);
    assert.ok(
      body.includes("bb thread messages --self --limit 10"),
      `${lang}: includes bb thread messages --self --limit 10`,
    );
    await h.wd.reconcile(); // dedup: still 1
    assert.equal(
      h.sends.filter((x) => x.threadId === "thr_coord" && matchRe.test(JSON.stringify(x.input))).length,
      1,
      `${lang}: no duplicate reminder on second pass`,
    );
  }
});

// ── PLUG-539: role packs at the round final (custom-roles §8 п.4, §10.3) ──



// ── PLUG-539 CR5: the pinned remote final through finalizeRemoteRolePackRound ──

function makeBundle(repo: string, anchor: string): { path: string; bytes: Buffer; sha256: string } {
  const path = join(makeTempDir("remote-bundle-"), "round.bundle");
  git(repo, ["bundle", "create", path, "HEAD", `^${anchor}`]);
  const bytes = readFileSync(path);
  return { path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function fakeRemotePullHost(input: { headSha: string; bundle?: { bytes: Buffer; sha256: string }; dirty?: boolean }) {
  const methods: string[] = [];
  const client = {
    call: async (method: string, payload?: { offset?: number; maxBytes?: number }) => {
      methods.push(method);
      if (method === "worker-pool.pullSnapshot") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          hasBundle: Boolean(input.bundle),
          pullId: "pull-test",
          headSha: input.headSha,
          branchName: "bb/round",
          bundleRef: "HEAD",
          dirty: Boolean(input.dirty),
          dirtyFiles: [],
          dirtyTruncated: false,
          ...(input.bundle
            ? { totalBytes: input.bundle.bytes.length, totalSha256: input.bundle.sha256 }
            : {}),
          sandboxBootId: "boot-test",
        };
      }
      if (method === "worker-pool.pullBundleChunk") {
        const offset = payload?.offset ?? 0;
        const maxBytes = payload?.maxBytes ?? 64 * 1024;
        const bytes = input.bundle?.bytes ?? Buffer.alloc(0);
        const chunk = bytes.subarray(offset, offset + maxBytes);
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          offset,
          dataBase64: chunk.toString("base64"),
          eof: offset + chunk.length >= bytes.length,
        };
      }
      if (method === "worker-pool.pullBundleClose") return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, closed: true };
      // fence/cleanup are best-effort in the final path.
      return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, fenced: true, killedPids: [], cleaned: true };
    },
  };
  return { client, methods };
}

function fakeWorkerPool(hostClient: unknown, cacheRoot: string): WatchdogDeps["workerPoolHealth"] {
  return {
    getHostClient: () => hostClient,
    getNodeByHostId: () => ({
      node: { id: "node_w", hostId: "host_w", cacheRoot },
      state: "healthy",
      sandboxBootId: "boot-test",
    }),
    getConfig: () => ({ enabled: true, bundleMaxBytes: 8 << 20 }),
    reportNodeFailure: () => {},
    releaseDelegateSlot: () => {},
    getMonotonicNowMs: () => 0,
  } as never;
}

async function insertPinnedRemoteRow(
  h: ReturnType<typeof makeHarness>,
  input: { anchor: string; fm: { extends: string; git: string; allowedPaths?: string[] }; threadId?: string },
) {
  const row = h.insertActive({ threadId: input.threadId ?? "thr_e1", route: "simple" });
  h.store.allocateRemoteEpoch({
    taskKey: row.task_key,
    delegationId: row.id,
    hostId: "host_w",
    nodeId: "node_w",
    baseSha: input.anchor,
    workspacePath: "/remote/work",
    bootId: "boot-test",
  });
  const revId = await pinRolePack(h, row.id, input.fm, input.anchor);
  return { row: h.store.get(row.id)!, revId };
}

function idleRemoteFinalEvents(h: ReturnType<typeof makeHarness>, threadId = "thr_e1") {
  h.threadDtos.set(threadId, dto(threadId, "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set(threadId, [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
}

test("PLUG-539 (CR5) remote docs-only final with a new bundle passes end-to-end and records the promoted round", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "remote.md"), "remote docs\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "remote docs"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  const bundle = makeBundle(repo, anchor);
  const host = fakeRemotePullHost({ headSha, bundle });
  const h = makeHarness({
    workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("remote-cache-")),
    resolveRepoRoot: async () => repo,
    rolePackGate: { env: gateEnv() },
  });
  const { row } = await insertPinnedRemoteRow(h, {
    anchor,
    fm: { extends: "executor", git: "docs-only" },
  });
  h.outputs.set("thr_e1", "remote report");
  idleRemoteFinalEvents(h);
  await idleOnce(h, "thr_e1", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_sha, headSha);
  assert.equal(fresh.result_commits, 1);
  assert.equal(fresh.result_branch, "bb/plug-1-thr_e1/a1");
  assert.equal(git(repo, ["rev-parse", fresh.result_branch!]), headSha);
  assert.ok(host.methods.includes("worker-pool.pullBundleChunk"));
  assert.ok(host.methods.includes("worker-pool.pullBundleClose"));
});

test("PLUG-539 (CR5) remote docs-only final without a bundle refuses a broken checkpoint through the final path", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "broken.ts"), "export {};\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "broken checkpoint"]);
  const brokenSha = git(repo, ["rev-parse", "HEAD"]);
  const host = fakeRemotePullHost({ headSha: brokenSha });
  const h = makeHarness({
    workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("remote-cache-")),
    resolveRepoRoot: async () => repo,
    rolePackGate: { env: gateEnv() },
  });
  const { row } = await insertPinnedRemoteRow(h, {
    anchor,
    fm: { extends: "executor", git: "docs-only" },
  });
  const promotedBranch = "bb/plug-1-thr_e1/a1";
  git(repo, ["update-ref", `refs/heads/${promotedBranch}`, brokenSha]);
  h.db.prepare("UPDATE task_remote_epochs SET last_pulled_sha = ?, promoted_branch = ? WHERE task_key = ?")
    .run(brokenSha, promotedBranch, row.task_key);
  idleRemoteFinalEvents(h);
  await idleOnce(h, "thr_e1", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed");
  assert.match(fresh.setup_errors ?? "", /excluded:role-path-violation/);
  assert.match(fresh.setup_errors ?? "", /broken\.ts/);
  assert.equal(fresh.result_sha ?? null, null);
  assert.equal(h.store.delegationsByTask(row.task_key).length, 1, "no reissue");
  assert.ok(!host.methods.includes("worker-pool.pullBundleChunk"), "no new bundle is requested or consumed");
});

async function pinRolePack(
  h: ReturnType<typeof makeHarness>,
  rowId: number,
  fm: { extends: string; git: string; allowedPaths?: string[] },
  anchor: string,
) {
  const { compileRolePackFiles, installRolePackRevision } = await import("../src/role-packs.js");
  const md = `---\n${JSON.stringify({ id: "syn-pack", name: "Syn", description: "Synthetic", ...fm })}\n---\nBody.\n`;
  const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
  assert.ok(compiled.ok, JSON.stringify(!compiled.ok && compiled.issues));
  const { revId } = installRolePackRevision(h.store, compiled.compiled, { scope: "*", sourceKind: "test" });
  h.db
    .prepare("UPDATE delegations SET role_pack = 'syn-pack', role_pack_rev = ?, role_pack_base_sha = ? WHERE id = ?")
    .run(revId, anchor, rowId);
  return revId;
}

const gateEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return env;
};

async function runPinnedRound(
  h: ReturnType<typeof makeHarness>,
  rowId: number,
  output?: string,
) {
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  if (output !== undefined) h.outputs.set("thr_e1", output);
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  await idleOnce(h, "thr_e1", 2);
  return h.store.get(rowId)!;
}

test("PLUG-539 (CR5) a local final with a path violation: failed excluded:role-path-violation, no result, one line, no reissue", async () => {
  const repo = makeExecutorRepo({ commits: 1 });
  const anchor = git(repo, ["rev-parse", "HEAD~1"]);
  const h = makeHarness({ round: roundDeps(repo), rolePackGate: { env: gateEnv() } });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  await pinRolePack(h, row.id, { extends: "executor", git: "docs-only" }, anchor);
  const fresh = await runPinnedRound(h, row.id);
  await settleResults(h);
  assert.equal(fresh.status, "failed");
  assert.match(fresh.setup_errors, /excluded:role-path-violation/);
  assert.match(fresh.setup_errors, /w0\.txt/);
  assert.equal(fresh.result_sha ?? null, null);
  assert.equal(h.store.delegationsByTask("PLUG-1").length, 1, "no reissue");
  const lines = h.sends.filter((s) => /нарушил ограничение путей/.test(JSON.stringify(s.input)));
  assert.equal(lines.length, 1);
});

test("PLUG-539 (CR5) a passing local final records the verified SHA even if HEAD moves right after the gate", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "x.md"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "docs"]);
  const verified = git(repo, ["rev-parse", "HEAD"]);
  const { defaultGateGitRunner } = await import("../src/role-pack-gate.js");
  let moved = false;
  const h = makeHarness({
    round: roundDeps(repo),
    rolePackGate: {
      env: gateEnv(),
      git: async (args, opts) => {
        const res = await defaultGateGitRunner(args, opts);
        const ci = args.indexOf("-C");
        if (!moved && ci >= 0 && args[ci + 2] === "diff") {
          moved = true;
          writeFileSync(join(repo, "evil.ts"), "x\n");
          git(repo, ["add", "."]);
          git(repo, ["commit", "-m", "late forbidden commit"]);
        }
        return res;
      },
    },
  });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
  await pinRolePack(h, row.id, { extends: "executor", git: "docs-only" }, anchor);
  const fresh = await runPinnedRound(h, row.id);
  assert.ok(moved, "HEAD moved after the gate");
  assert.notEqual(git(repo, ["rev-parse", "HEAD"]), verified);
  assert.equal(fresh.status, "done");
  assert.equal(fresh.result_sha, verified);
  assert.equal(fresh.result_commits, 1);
});

test("PLUG-539 (CR4) the pinned extends decides the verdict: auditor pack on an executor level needs and counts it", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  const h = makeHarness({ round: roundDeps(repo), rolePackGate: { env: gateEnv() } });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple", level: "simple" });
  await pinRolePack(h, row.id, { extends: "auditor", git: "none" }, anchor);
  const fresh = await runPinnedRound(h, row.id, 'итог\n{"verdict":"OK","blockers":0}');
  assert.equal(fresh.status, "done");
  const verdicts = h.store.listEvents("review.verdict");
  assert.equal(verdicts.length, 1);
  assert.equal(JSON.parse(verdicts[0]!.payload).verdict, "OK");
  assert.ok(h.warns.some((w) => /role-pack-level-drift/.test(w)), "drift journaled");
});

test("PLUG-539 (CR4) an executor pack on an auditor level needs no verdict", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  const h = makeHarness({ round: roundDeps(repo), rolePackGate: { env: gateEnv() } });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple", level: "review" });
  await pinRolePack(h, row.id, { extends: "executor", git: "docs-only" }, anchor);
  const fresh = await runPinnedRound(h, row.id, "просто отчёт, вердикта нет");
  assert.equal(fresh.status, "done");
  assert.equal(h.store.listEvents("review.verdict").length, 0);
});

test("PLUG-539 (CR5) a local git:none final on the anchor with a deleted revision row is unverifiable, not a pass", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  const h = makeHarness({ round: roundDeps(repo), rolePackGate: { env: gateEnv() } });
  const row = h.insertActive({ threadId: "thr_e1", route: "simple", level: "review" });
  const revId = await pinRolePack(h, row.id, { extends: "auditor", git: "none" }, anchor);
  h.db.prepare("DELETE FROM role_pack_files WHERE rev_id = ?").run(revId);
  h.db.prepare("DELETE FROM role_packs WHERE active_rev = ?").run(revId);
  h.db.prepare("DELETE FROM role_pack_revisions WHERE id = ?").run(revId);
  const fresh = await runPinnedRound(h, row.id, 'итог\n{"verdict":"OK","blockers":0}');
  assert.equal(fresh.status, "failed");
  assert.match(fresh.setup_errors, /unverifiable/);
  assert.equal(h.store.listEvents("review.verdict").length, 0, "verdict not counted");
});

test("PLUG-540 (CR7) the watchdog requires the ordinary JSON verdict for a pinned security-auditor", async () => {
  const { ROLE_PRESETS_DIR, validateRolePackDir, installRolePackRevision } = await import("../src/role-packs.js");
  const preset = await validateRolePackDir(join(ROLE_PRESETS_DIR, "security-auditor"), "*");
  assert.ok(preset.ok);
  for (const withVerdict of [false, true]) {
    const repo = makeExecutorRepo({ commits: 0 });
    const h = makeHarness({ round: roundDeps(repo), rolePackGate: { env: gateEnv() } });
    const row = h.insertActive({ threadId: "thr_e1", route: "simple", level: "review" });
    const { revId } = installRolePackRevision(h.store, preset.compiled, { scope: "*", sourceKind: "preset" });
    h.db.prepare("UPDATE delegations SET role_pack = ?, role_pack_rev = ?, role_pack_base_sha = ? WHERE id = ?")
      .run("security-auditor", revId, git(repo, ["rev-parse", "HEAD"]), row.id);
    const done = await runPinnedRound(h, row.id, withVerdict ? '{"verdict":"OK","blockers":0}' : "Report without a verdict");
    const events = h.store.listEvents("review.verdict");
    if (withVerdict) {
      assert.equal(done.status, "done");
      assert.deepEqual(events.map((event) => JSON.parse(event.payload).verdict), ["OK"]);
    } else {
      assert.equal(events.length, 0);
      assert.notEqual(done.status, "done");
    }
  }
});

test("PLUG-540 (CR6) a quota or first-response timeout reissue copies the complete role-pack pin", async () => {
  for (const reason of ["quota", "timeout"] as const) {
    const repo = makeExecutorRepo({ commits: 0 });
    const sha = git(repo, ["rev-parse", "HEAD"]);
    const h = makeHarness();
    const row = h.insertActive({ threadId: "thr_e1", route: "simple" });
    const rev = await pinRolePack(h, row.id, { extends: "executor", git: "docs-only" }, sha);
    const target = "https://example.invalid/repository.git";
    h.db.prepare("UPDATE delegations SET role_pack_target_url = ?, role_pack_target_branch = ? WHERE id = ?")
      .run(target, "main", row.id);
    if (reason === "quota") {
      h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
      await h.wd.onTurnFailed({ threadId: "thr_e1", errorInfo: { category: "rate-limit" } });
    } else {
      h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
      h.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
      await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
      h.setNow(T0 + 31_000);
      await h.wd.checkTimers();
    }
    assert.equal(h.store.get(row.id)?.status, "reissued", reason);
    const fresh = h.store.listActive()[0]!;
    assert.equal(fresh.reissue_of, row.id);
    assert.deepEqual([
      fresh.role_pack, fresh.role_pack_rev, fresh.role_pack_base_sha,
      fresh.role_pack_target_url, fresh.role_pack_target_branch,
    ], ["syn-pack", rev, sha, target, "main"], reason);
  }
});

test("PLUG-555 §44.5: автоперевыпуск сторожа на --level spec при quota проходит без договора, уровень кода отказывает wd.reissueRefused, паритет с ручной delegate", async () => {
  const specPolicyText = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    firstResponseSeconds: 30,
    maxRunSeconds: 300,
    levels: {
      spec: { chain: ["spec-primary", "spec-backup"], autoFallback: true },
      simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    },
    routes: {
      "spec-primary": { preset: "simple", provider: "acp-opencode", quotaGroup: "qg-a" },
      "spec-backup": { preset: "simple-alt", provider: "agy", quotaGroup: "qg-b" },
      simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen" },
      "simple-alt": { preset: "simple-alt", provider: "agy" },
    },
  });

  const manualCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show ")) {
        const pn = args[3];
        return ok(
          JSON.stringify({
            preset: {
              providerId: pn === "simple-alt" ? "agy" : "acp-opencode",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      }
      if (key.startsWith("tasks show ")) {
        const taskKey = args[2] ?? "DEMO-2";
        return ok(
          JSON.stringify({
            task: { id: `id_${taskKey}`, key: taskKey, title: "spec task", status: "todo" },
            project: { name: "p", linkedBbProjectId: "proj_main" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      }
      if (key.startsWith("tasks threads")) {
        return ok(JSON.stringify({ taskThreads: [] }));
      }
      return ok("{}");
    },
  };

  // 1) --level spec without spec contract hits quota -> watchdog reissues cleanly onto backup route
  {
    const h = makeHarness({
      policyText: specPolicyText,
      workGraphMode: () => "strict",
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      level: "spec",
      route: "spec-primary",
      preset: "simple",
      provider: "acp-opencode",
      threadId: "thr_spec_1",
    });
    h.threadDtos.set("thr_spec_1", dto("thr_spec_1", "error"));
    await h.wd.onTurnFailed({
      threadId: "thr_spec_1",
      errorInfo: { category: "rate-limit" },
    });

    const updated = h.store.get(row.id)!;
    assert.equal(updated.status, "reissued");
    const setupErrs: Array<{ step: string }> = updated.setup_errors
      ? JSON.parse(updated.setup_errors)
      : [];
    assert.equal(
      setupErrs.some((e) => e.step === "spec-before-code-gate"),
      false,
      "spec level reissue must not record spec-before-code-gate error",
    );
    const active = h.store.listActive();
    assert.equal(active.length, 1);
    assert.equal(active[0]!.reissue_of, row.id);
    assert.equal(active[0]!.level, "spec");
    assert.equal(active[0]!.route, "spec-backup");
    assert.equal(h.spawnCalls.length, 1);
  }

  // 2) Same task on code level (simple) without contract hits quota -> wd.reissueRefused + spec-before-code-gate
  {
    const h = makeHarness({
      policyText: specPolicyText,
      workGraphMode: () => "strict",
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "acp-opencode",
      threadId: "thr_code_1",
    });
    h.threadDtos.set("thr_code_1", dto("thr_code_1", "error"));
    await h.wd.onTurnFailed({
      threadId: "thr_code_1",
      errorInfo: { category: "rate-limit" },
    });

    const updated = h.store.get(row.id)!;
    assert.equal(updated.status, "quota");
    const setupErrs: Array<{ step: string; error: string }> = updated.setup_errors
      ? JSON.parse(updated.setup_errors)
      : [];
    assert.ok(
      setupErrs.some((e) => e.step === "spec-before-code-gate"),
      "code level reissue without contract must fail spec-before-code-gate",
    );
    assert.equal(h.store.listActive().length, 0);
    assert.equal(h.spawnCalls.length, 0);
    const texts = h.sends.map((s) => JSON.stringify(s.input));
    assert.ok(texts.some((x) => /перевыпуск потерян/.test(x)));
  }

  // 3) Manual runDelegate --level spec on the same fixture passes identically to watchdog reissue
  {
    const h = makeHarness({
      policyText: specPolicyText,
      workGraphMode: () => "strict",
    });
    const spawned: unknown[] = [];
    const manualRes = await runDelegate(
      {
        taskKey: "DEMO-2",
        level: "spec",
        route: "spec-backup",
        caller: {
          threadId: "thr_coord",
          parentThreadId: null,
          title: "coordinator",
          originPluginId: null,
          projectId: "proj_bb",
        },
      },
      {
        store: h.store,
        bbCli: manualCli,
        loadPolicy: async () => parsePolicy(specPolicyText, PRESETS),
        workGraphMode: () => "strict",
        approvalMode: "auto",
        probes: {
          roleByThreadId: (id) => (id === "thr_coord" ? "orchestrator" : undefined),
          delegationByThreadId: () => undefined,
          hasFreshDispatching: () => false,
        },
        serverCapabilities: async () => ({
          atomicThreadSpawnMetadata: true,
          immutablePluginMetadata: true,
          version: "0.50.0",
        }),
        threads: {
          spawn: async (a) => {
            spawned.push(a);
            return { id: "thr_manual_spec" };
          },
          list: async () => [],
          update: async () => ({}),
          stop: async () => ({}),
        },
        primaryHostId: async () => "host_1",
        now: () => T0,
      },
    );
    assert.equal(manualRes.level, "spec");
    assert.equal(manualRes.route, "spec-backup");
    assert.equal(spawned.length, 1);
  }
});

test("PLUG-564 (§36.4а HANDOFF п.3): the delegation result line carries the keepalive HANDOFF reminder, confirmed after delivery", async () => {
  const calls: string[] = [];
  let accepted = 0;
  const h = makeHarness({
    round: ROUND_FAKE,
    handoffReminder: (threadId, text) => {
      calls.push(threadId);
      return { text: `${text}\nUpdate HANDOFF.md before the turn ends`, accepted: () => { accepted++; } };
    },
  });
  h.insertActive({ threadId: "thr_e1" });
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0 - 1000),
    ev(2, "turn/completed", T0 - 100, { status: "completed" }),
  ]);
  await h.wd.onThreadIdle(dto("thr_e1", "idle"));
  await settleResults(h);
  const msgs = h.sends.filter((x) => x.threadId === "thr_coord" && /\[orchestrator\] PLUG-1.*: done/.test(JSON.stringify(x.input)));
  assert.equal(msgs.length, 1, "one result line, no separate turn");
  assert.ok(JSON.stringify(msgs[0]!.input).includes("Update HANDOFF.md before the turn ends"));
  assert.ok(calls.includes("thr_coord"));
  assert.ok(accepted >= 1);
});

test("PLUG-564 (§36.4а HANDOFF п.3): only the result reports of the watchdog carry the HANDOFF reminder", async () => {
  const REM = "Update HANDOFF.md before the turn ends";
  const reminder: WatchdogDeps["handoffReminder"] = (_threadId, text) => ({ text: `${text}\n${REM}`, accepted: () => {} });
  // The failure report is a delegation result → the reminder line.
  const f = makeHarness({ handoffReminder: reminder });
  f.insertActive({ threadId: "thr_e1", level: "strict", route: "strict", preset: "strict", provider: "acp-devin" });
  f.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  f.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await f.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  await f.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const failed = f.sends.map((s) => JSON.stringify(s.input)).filter((x) => /завершился с ошибкой/.test(x));
  assert.equal(failed.length, 1);
  assert.ok(failed[0]!.includes(REM), "failure report: reminder");
  // A reissue refusal is not a result → no reminder line.
  const r = makeHarness({
    handoffReminder: reminder,
    policyText: JSON.stringify({
      version: 1,
      publicProjects: ["proj_bb", "proj_main"],
      firstResponseSeconds: 30,
      levels: { simple: { chain: ["simple", "simple-alt"], autoFallback: true } },
      routes: {
        simple: { preset: "simple", provider: "acp-opencode", quotaGroup: "zen" },
        "simple-alt": { preset: "simple-alt", provider: "acp-devin" },
      },
    }),
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks preset show simple-alt")) {
        return ok(JSON.stringify({ preset: { providerId: "acp-devin", modelId: "swe-2", reasoningLevel: "max", permissionMode: "full", environmentKind: "project-default" } }));
      }
      if (key.startsWith("tasks threads")) return ok(JSON.stringify({ taskThreads: [] }));
      return undefined;
    },
  });
  r.insertActive({ threadId: "thr_e1", route: "simple" });
  r.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  r.eventLog.set("thr_e1", [ev(1, "turn/started", T0)]);
  await r.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 1 });
  r.setNow(T0 + 31_000);
  await r.wd.checkTimers();
  const refused = r.sends.map((s) => JSON.stringify(s.input)).filter((x) => /перевыпуск потерян/.test(x));
  assert.equal(refused.length, 1);
  assert.ok(!refused[0]!.includes(REM), "reissue refusal: no reminder");
  assert.ok(!r.sends.some((s) => JSON.stringify(s.input).includes(REM)), "no watchdog report carries the reminder");
});

// ── PLUG-608 (§50): a result without its base is not accepted ──────────

const LICENSE_REFUSAL =
  "⚠ You do not have a valid license of this product. Contact your administrator. (#3501)";

const POLICY_608 = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: {
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    strict: { chain: ["strict"], autoFallback: false },
    writer: { role: "spec", chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["simple", "simple-alt"], autoFallback: true },
    "deep-check": { role: "auditor", chain: ["simple"], autoFallback: false },
    "release-audit": { chain: ["simple", "simple-alt"], autoFallback: true },
    research: { role: "researcher", chain: ["simple"], autoFallback: true },
    architect: { role: "architect", chain: ["simple"], autoFallback: true },
  },
  routes: {
    simple: { preset: "simple", provider: "acp-opencode", unavailablePatterns: ["route is gone"] },
    "simple-alt": { preset: "simple-alt", provider: "agy" },
    strict: { preset: "strict", provider: "acp-devin" },
  },
});

/** `prev` carries the base; `exec-branch` starts at `master` plus `mainAhead`
 * foreign commits, and gets the base only with `onBase`. */
function makeBaseRepo(opts: { mainAhead?: number; onBase?: boolean } = {}) {
  const repo = makeExecutorRepo({ commits: 0 });
  git(repo, ["checkout", "-q", "-b", "prev"]);
  const base = commitIn(repo, "base-round");
  git(repo, ["checkout", "-q", opts.onBase ? "-B" : "-", ...(opts.onBase ? ["exec-branch"] : [])]);
  for (let i = 0; i < (opts.mainAhead ?? 0); i++) commitIn(repo, `main-${i}`);
  return { repo, base, tip: git(repo, ["rev-parse", "HEAD"]) };
}

function commitIn(repo: string, name: string): string {
  writeFileSync(join(repo, `${name}.txt`), name);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", name]);
  return git(repo, ["rev-parse", "HEAD"]);
}

type Harness608 = ReturnType<typeof makeHarness>;

function startBaseRound(
  h: Harness608,
  input: {
    base?: string | null;
    ref?: string;
    pin?: boolean;
    level?: string;
    noCode?: boolean;
    output?: string | null;
  },
) {
  const row = h.insertActive({
    threadId: "thr_e1",
    level: input.level,
    route: input.level === "strict" ? "strict" : "simple",
    preset: input.level === "strict" ? "strict" : "simple",
    provider: input.level === "strict" ? "acp-devin" : "acp-opencode",
    noCode: input.noCode,
  });
  if (input.base) {
    h.store.setContinueFrom(row.id, input.ref ?? input.base);
    if (input.pin !== false) h.store.setAttach(row.id, withContinueBase(row.attach, input.base));
  }
  if (input.output !== undefined) h.outputs.set("thr_e1", input.output);
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
  h.eventLog.set("thr_e1", [
    ev(1, "turn/started", T0),
    ev(2, "turn/completed", T0 + 10, { status: "completed" }),
  ]);
  return row;
}

const taskComments = (h: Harness608) =>
  h.calls.filter((c) => c[0] === "tasks" && c[1] === "comment").map((c) => c.at(-1)!);
/** Dispatch of a reissue comments on the task itself («Раздано: …»). */
const outcomeComments = (h: Harness608) =>
  taskComments(h).filter((c) => !c.startsWith("Раздано"));
const diagnostics = (h: Harness608) => taskComments(h).filter((c) => /Итог захода не принят/.test(c));
const sendsTo = (h: Harness608, threadId: string) => h.sends.filter((s) => s.threadId === threadId);
const holdsOf = (h: Harness608) =>
  h.db.prepare("SELECT * FROM route_holds").all() as Record<string, unknown>[];
const stepOf = (h: Harness608, id: number, step: string) =>
  h.store.findSetupError(h.store.get(id)!, step)?.message;

function assertNoResult(row: DelegationRow) {
  assert.deepEqual(
    [row.result_sha, row.result_branch, row.result_commits, row.result_dirty].map((v) => v ?? null),
    [null, null, null, null],
  );
}

test("PLUG-608 (§50.6 п.2а, 2б): a tip without the base is reissued, not done", async () => {
  for (const mainAhead of [16, 0]) {
    const { repo, base, tip } = makeBaseRepo({ mainAhead });
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo), dispatchThreadId: "thr_e2" });
    const row = startBaseRound(h, { base, output: null });
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "reissued");
    assertNoResult(fresh);
    assert.equal(stepOf(h, row.id, "result-base-missing"), `base ${base}, tip ${tip}`);
    assert.equal(stepOf(h, row.id, "result-base-missing-opt-out"), undefined);
    const next = h.store.listActive()[0]!;
    assert.equal(next.route, "simple-alt");
    assert.equal(next.round, row.round);
    assert.equal(next.continue_from, base);
    assert.equal(JSON.parse(next.attach!).continue_base_sha, base, "the reissue inherits the base");
    assert.equal(holdsOf(h).length, 0);
    assert.equal(sendsTo(h, "thr_e1").length, 0, "no reminder to the executor");
    assert.equal(sendsTo(h, "thr_coord").length, 1, "one line to the coordinator");
    assert.equal(outcomeComments(h).length, 2, "the diagnosis and the outcome line");
    assert.equal(diagnostics(h).length, 1);
    assert.match(diagnostics(h)[0]!, new RegExp(`exec-branch[^]*${tip}[^]*${base}[^]*правки: нет[^]*без ответа`));
    assert.equal(h.store.listEvents("delegation.done").length, 0);
    assert.equal(h.store.listEvents("delegation.result").length, 0);
  }
});

test("PLUG-608 (§50.2 п.5): the same tip evaluated again adds no second diagnosis", async () => {
  const { repo, base, tip } = makeBaseRepo({ mainAhead: 1 });
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const row = startBaseRound(h, { base });
  h.store.addSetupError(row.id, "result-base-missing", `base ${base}, tip ${tip}`);
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(diagnostics(h).length, 0);
});

test("PLUG-608 (§50.6 п.2в, 2з): own work without the base is refused, the copy stays, autoFallback off fails", async () => {
  const { repo, base } = makeBaseRepo();
  const own = commitIn(repo, "own-work");
  writeFileSync(join(repo, "draft.txt"), "draft");
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const secret = `ghp_${"a1B2".repeat(9)}`;
  const row = startBaseRound(h, { base, level: "strict", output: `сделал правку, токен ${secret}` });
  await idleOnce(h, "thr_e1", 2);
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.status, "failed");
  assertNoResult(fresh);
  assert.match(stepOf(h, row.id, "chain-exhausted")!, /^auto-fallback-off/);
  assert.equal(sendsTo(h, "thr_coord").length, 1);
  assert.match(diagnostics(h)[0]!, new RegExp(`${own}[^]*правки: есть[^]*сделал правку`));
  assert.ok(!diagnostics(h)[0]!.includes(secret), "the answer is redacted");
  assert.equal(git(repo, ["rev-parse", "exec-branch"]), own);
  assert.match(git(repo, ["status", "--porcelain"]), /draft\.txt/);
});

test("PLUG-608 (§50.6 п.2г): no commits on the own base stays done", async () => {
  const { repo, base } = makeBaseRepo({ onBase: true });
  assert.equal(git(repo, ["rev-parse", "HEAD"]), base);
  for (const noCode of [true, false]) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, { base, noCode, output: "Без коммита: менять нечего" });
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done");
    assert.equal(fresh.result_sha, base);
    assert.equal(fresh.result_commits, 0);
    assert.equal(diagnostics(h).length, 0);
  }
});

test("PLUG-608 (§50.6 п.2д): researcher and architect are done without a recorded tip", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 2 });
  for (const level of ["research", "architect"]) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, { base, level, output: "отчёт" });
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", level);
    assertNoResult(h.store.get(row.id)!);
    assert.equal(stepOf(h, row.id, "result-base-missing"), undefined);
    assert.ok(h.warns.some((w) => w.includes("does not contain base")));
  }
  // The spec role is an executor here.
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const row = startBaseRound(h, { base, level: "writer" });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.status, "reissued");
});

test("PLUG-608 (§50.6 п.2е): cancellation and revival never record a tip without the base", async () => {
  const { repo, base, tip } = makeBaseRepo({ onBase: true });
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const row = startBaseRound(h, { base, noCode: true, output: "Итог без кода: ответ" });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.result_sha, tip);
  // The revived round loses the base: the accepted result stays.
  git(repo, ["checkout", "-q", "-B", "exec-branch", "master"]);
  h.eventLog.get("thr_e1")!.push(ev(3, "turn/started", T0 + 5000));
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
  assert.equal(h.store.get(row.id)!.status, "running");
  h.eventLog.get("thr_e1")!.push(
    ev(4, "system/thread/interrupted", T0 + 5010, { reason: "manual-stop" }),
  );
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await idleOnce(h, "thr_e1", 4);
  assert.equal(h.store.get(row.id)!.status, "cancelled");
  assert.equal(h.store.get(row.id)!.result_sha, tip);

  const fresh = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const cancelled = startBaseRound(fresh, { base });
  fresh.eventLog.get("thr_e1")!.push(
    ev(3, "system/thread/interrupted", T0 + 20, { reason: "manual-stop" }),
  );
  await idleOnce(fresh, "thr_e1", 3);
  assert.equal(fresh.store.get(cancelled.id)!.status, "cancelled");
  assertNoResult(fresh.store.get(cancelled.id)!);
});

test("PLUG-608 (§50.6 п.2ж): a failed base check is done without a result and without a reminder", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  const broken = {
    ...roundDeps(repo),
    gitResult: async () => ({ exitCode: 128, stdout: "", stderr: "fatal" }),
  };
  for (const input of [{ base }, { base, ref: "HEAD", pin: false }]) {
    const h = makeHarness({ policyText: POLICY_608, round: broken });
    const row = startBaseRound(h, input);
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done");
    assertNoResult(fresh);
    assert.match(stepOf(h, row.id, "round-result")!, /не удалось проверить/);
    assert.equal(sendsTo(h, "thr_e1").length, 0);
    assert.equal(diagnostics(h).length, 0);
  }
});

test("PLUG-608 (§50.6 п.2к): a pending reminder is a barrier before the probe", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  let probes = 0;
  let journalDown = false;
  const h = makeHarness({
    policyText: POLICY_608,
    round: {
      ...roundDeps(repo),
      environment: async () => {
        probes++;
        return roundDeps(repo).environment();
      },
    },
    eventsListFail: (a) => journalDown && a.types?.[0] === "turn/started" && a.limit === "1",
  });
  const row = startBaseRound(h, { base });
  h.store.setSetupError(row.id, "prefinish-nudge", "1:2");
  await idleOnce(h, "thr_e1", 2);
  journalDown = true;
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.status, "running");
  assert.equal(probes, 0);
  journalDown = false;
  h.eventLog.get("thr_e1")!.push(
    ev(3, "turn/started", T0 + 20),
    ev(4, "turn/completed", T0 + 30, { status: "completed" }),
  );
  await idleOnce(h, "thr_e1", 4);
  assert.equal(h.store.get(row.id)!.status, "reissued");
});

test("PLUG-608 (§50.6 п.2л): a cancellation under way outranks both refusals", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  for (const mark of ["coordinator-cancel", "coordinator-cancel-pending"]) {
    for (const [level, output] of [["simple", null], ["simple", LICENSE_REFUSAL], ["research", null]] as const) {
      const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
      const row = startBaseRound(h, { base, level, output });
      h.store.addSetupError(row.id, mark, "cli");
      await idleOnce(h, "thr_e1", 2);
      assert.equal(h.store.get(row.id)!.status, "running", `${mark} ${level}`);
      assert.equal(h.store.list().length, 1);
      assert.equal(taskComments(h).length, 0);
      assert.equal(holdsOf(h).length, 0);
    }
  }
});

test("PLUG-608 (§50.6 п.2м): auditors are known by role — the base is not checked", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  let baseChecks = 0;
  for (const [level, output] of [
    ["deep-check", '{"verdict":"OK","blockers":0}'],
    ["release-audit", '{"verdict":"APPROVE","findings":[]}'],
  ] as const) {
    const h = makeHarness({
      policyText: POLICY_608,
      round: {
        ...roundDeps(repo),
        gitResult: async (r, args) => {
          baseChecks++;
          return realGitResult(r, args);
        },
      },
    });
    const row = startBaseRound(h, { base, pin: false, level, output });
    assert.equal(h.store.threadRole("thr_e1"), undefined, "no stored thread role");
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", level);
    assertNoResult(h.store.get(row.id)!);
  }
  assert.equal(baseChecks, 0);
});

test("PLUG-608 (§50.6 п.2н): an absent base object keeps the snapshot and never counts", async () => {
  const { repo, tip } = makeBaseRepo({ mainAhead: 1 });
  writeFileSync(join(repo, "draft.txt"), "draft");
  const counted: string[][] = [];
  const h = makeHarness({
    policyText: POLICY_608,
    round: {
      ...roundDeps(repo),
      git: async (r, args) => {
        if (args[0] === "rev-list") counted.push(args);
        return git(r, args);
      },
    },
  });
  const row = startBaseRound(h, { base: "1".repeat(40) });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.equal(counted.length, 0);
  assert.match(diagnostics(h)[0]!, new RegExp(`exec-branch[^]*${tip}[^]*правки: есть`));
});

test("PLUG-608 (§50.6 п.2о): an opt-out answer without the base is a final failure with the question kept", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 3 });
  const question = "конфликт слияния с базой в a.txt, чью правку оставить?";
  const cases = [
    { output: `Без коммита: ${question}` },
    { output: `No commit: ${question}` },
    { output: `Отчёт.\nПроверил файлы.\nБез коммита: ${question}` },
    { output: `${"длинный отчёт ".repeat(200)}\nБез коммита: ${question}` },
    { output: `Без коммита: ${question}`, noCode: true },
  ];
  for (const input of cases) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, { base, ...input });
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "failed");
    assertNoResult(fresh);
    assert.match(stepOf(h, row.id, "chain-exhausted")!, /^excluded:result-base-missing-opt-out@/);
    assert.ok(stepOf(h, row.id, "result-base-missing"));
    assert.equal(stepOf(h, row.id, "reissue-decision-pending"), undefined);
    assert.equal(h.store.list().length, 1, "no new dispatch");
    assert.equal(h.spawnCalls.length, 0);
    assert.equal(holdsOf(h).length, 0);
    const lines = sendsTo(h, "thr_coord");
    assert.equal(lines.length, 1);
    assert.match(JSON.stringify(lines[0]!.input), /завершился с ошибкой.*итог не содержит базу.*комментарии задачи/);
    assert.equal(taskComments(h).length, 2);
    assert.ok(diagnostics(h)[0]!.includes(question));
    // A later reconcile pass does not reopen the decision.
    await h.wd.reconcile();
    assert.equal(h.store.list().length, 1);
  }
  // The marker mid-line, or an unreadable answer — the ordinary reissue.
  for (const mode of ["mid-line", "unreadable"]) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, { base, output: "Итог — Без коммита: нет" });
    if (mode === "unreadable") {
      h.threads.output = async () => { throw new Error("output down"); };
    }
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "reissued", mode);
  }
});

test("PLUG-608 (review note 1): the reissue pass keeps the opt-out exclusion", async () => {
  const h = makeHarness({ policyText: POLICY_608 });
  const row = startBaseRound(h, {});
  h.eventLog.set("thr_e1", []); // nothing to revive on
  h.store.addSetupError(row.id, "result-base-missing-opt-out", "mark");
  h.store.setOutcomeStatus(row.id, "failed", T0);
  await h.wd.reconcile();
  assert.equal(h.store.get(row.id)!.status, "failed");
  assert.equal(h.store.list().length, 1);
  assert.match(stepOf(h, row.id, "chain-exhausted")!, /^excluded:result-base-missing-opt-out/);
});

test("PLUG-608 (§50.6 п.2п): the coordinator's answer revives the round and clears both marks", async () => {
  for (const outcome of ["merged", "errors", "asks-again"] as const) {
    const { repo, base } = makeBaseRepo({ mainAhead: 1 });
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo), dispatchThreadId: "thr_e2" });
    const row = startBaseRound(h, { base, output: "Без коммита: конфликт" });
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "failed");
    h.eventLog.get("thr_e1")!.push(ev(3, "turn/started", T0 + 5000));
    h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
    await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 3 });
    assert.equal(h.store.get(row.id)!.status, "running");
    assert.equal(stepOf(h, row.id, "result-base-missing"), undefined);
    assert.equal(stepOf(h, row.id, "result-base-missing-opt-out"), undefined);
    h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
    const log = h.eventLog.get("thr_e1")!;
    if (outcome === "merged") {
      git(repo, ["merge", "-q", "-m", "merge base", base]);
      h.outputs.set("thr_e1", "влил базу");
      log.push(ev(4, "turn/completed", T0 + 5010, { status: "completed" }));
      await idleOnce(h, "thr_e1", 4);
      const fresh = h.store.get(row.id)!;
      assert.equal(fresh.status, "done");
      assert.equal(fresh.result_sha, git(repo, ["rev-parse", "HEAD"]));
    } else if (outcome === "errors") {
      log.push(ev(4, "provider/error", T0 + 5010, { message: "backend hiccup" }));
      await idleOnce(h, "thr_e1", 4);
      assert.equal(h.store.get(row.id)!.status, "running");
      log.push(
        ev(5, "turn/started", T0 + 6000),
        ev(6, "provider/error", T0 + 6010, { message: "backend hiccup" }),
      );
      await idleOnce(h, "thr_e1", 6);
      assert.equal(h.store.get(row.id)!.status, "reissued");
    } else {
      log.push(ev(4, "turn/completed", T0 + 5010, { status: "completed" }));
      await idleOnce(h, "thr_e1", 4);
      assert.equal(h.store.get(row.id)!.status, "failed");
      assert.equal(diagnostics(h).length, 2, "a new question gets its own comment");
    }
  }
});

test("PLUG-608 (§50.6 п.3): commits are counted from the base", async () => {
  const { repo, base } = makeBaseRepo({ onBase: true });
  commitIn(repo, "own-1");
  commitIn(repo, "own-2");
  git(repo, ["checkout", "-q", "master"]);
  for (let i = 0; i < 16; i++) commitIn(repo, `foreign-${i}`);
  git(repo, ["checkout", "-q", "exec-branch"]);
  const count = async () => {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    // `prev` moves on after the dispatch — the pinned SHA still counts.
    const row = startBaseRound(h, { base, ref: "prev", output: "готово" });
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done");
    return h.store.get(row.id)!.result_commits;
  };
  git(repo, ["branch", "-f", "prev", "master"]);
  assert.equal(await count(), 2);
  git(repo, ["merge", "-q", "-m", "merge main", "master"]);
  assert.equal(await count(), 2 + 16 + 1);
});

test("PLUG-608 (§50.6 п.4): the license refusal as the whole answer is an unavailable route", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  const bare = LICENSE_REFUSAL.slice(2);
  const cases = [
    { level: "simple", base, output: LICENSE_REFUSAL },
    { level: "simple", base: null, output: `⚠\uFE0F ${bare}` },
    { level: "simple", base, output: `\n\n${bare}\n` },
    { level: "review", base: null, output: LICENSE_REFUSAL },
  ];
  for (const input of cases) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, input);
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "reissued");
    assertNoResult(fresh);
    assert.equal(h.store.listActive()[0]!.route, "simple-alt");
    const holds = holdsOf(h);
    assert.equal(holds.length, 1);
    assert.ok(Object.values(holds[0]!).includes("simple"), "the ROUTE is held, not the quota group");
    assert.ok(Object.values(holds[0]!).includes(T0 + 15 * 60_000));
    assert.equal(sendsTo(h, "thr_e1").length, 0, "no reminder of any kind");
    assert.match(JSON.stringify(sendsTo(h, "thr_coord")), /отказал по лицензии \(#3501\)/);
    assert.equal(diagnostics(h).length, 0);
  }
});

test("PLUG-608 (§50.6 п.4): release-audit refused on license grounds goes to the next route", async () => {
  const h = makeHarness({ policyText: POLICY_608 });
  const row = startBaseRound(h, { level: "release-audit", output: LICENSE_REFUSAL });
  await idleOnce(h, "thr_e1", 2);
  assert.notEqual(h.store.get(row.id)!.status, "done");
  assert.equal(h.store.get(row.id)!.verdict_nudged_at, null);
  assert.equal(sendsTo(h, "thr_e1").length, 0);
  assert.equal(holdsOf(h).length, 1);
});

test("PLUG-608 (§50.6 п.4): a quoted refusal and error patterns in an answer change nothing", async () => {
  const { repo, base } = makeBaseRepo({ onBase: true });
  commitIn(repo, "own");
  const bare = LICENSE_REFUSAL.slice(2);
  const answers = [
    `Разобрал отказ: ${LICENSE_REFUSAL} — это лицензия.`,
    `«${LICENSE_REFUSAL}»`,
    `"${bare}"`,
    `\`\`\`\n${LICENSE_REFUSAL}\n\`\`\``,
    `${LICENSE_REFUSAL}\nЭто ответ провайдера.`,
    "⚠ You do not have a valid license of this product.",
    `You do not have a valid license of this product ${"x".repeat(600)} (#3501)`,
    "model not found",
    "route is gone",
  ];
  for (const output of answers) {
    const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
    const row = startBaseRound(h, { base, output });
    await idleOnce(h, "thr_e1", 2);
    assert.equal(h.store.get(row.id)!.status, "done", output.slice(0, 60));
    assert.equal(h.store.get(row.id)!.result_commits, 1);
    assert.equal(holdsOf(h).length, 0);
  }
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo) });
  const row = startBaseRound(h, { base });
  h.threads.output = async () => { throw new Error("output down"); };
  await idleOnce(h, "thr_e1", 2);
  assert.equal(h.store.get(row.id)!.status, "done", "an unreadable answer is not a refusal");
});

test("PLUG-608 (§50.6 п.4): a turn failed on the license holds the route on the first error", async () => {
  const texts = [LICENSE_REFUSAL, "You do not have a valid license of this product"];
  const paths = ["idle", "turn-failed", "thread-failed", "thread-error"] as const;
  for (const text of texts) {
    for (const path of paths) {
      const h = makeHarness({ policyText: POLICY_608 });
      const row = startBaseRound(h, { output: null });
      h.eventLog.set("thr_e1", [
        ev(1, "turn/started", T0),
        ev(2, "provider/error", T0 + 10, { message: text }),
      ]);
      if (path === "idle") {
        await idleOnce(h, "thr_e1", 2);
      } else if (path === "turn-failed") {
        await h.wd.onTurnFailed({ threadId: "thr_e1" });
      } else {
        h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
        if (path === "thread-failed") await h.wd.onThreadFailed(dto("thr_e1", "error"), text);
        else await h.wd.reconcile();
      }
      const fresh = h.store.get(row.id)!;
      assert.equal(fresh.status, "reissued", path);
      assert.equal(h.store.listActive()[0]!.route, "simple-alt", path);
      const holds = holdsOf(h);
      assert.ok(Object.values(holds[0]!).includes(T0 + 15 * 60_000), path);
      assert.equal(sendsTo(h, "thr_e1").length, 0, `${path}: no «continue the task»`);
      assert.equal(fresh.resume_count, 0);
      assert.doesNotMatch(fresh.setup_errors, /resume-await|errored-resume-sent/);
    }
  }
});

test("PLUG-608 (§50.6 п.4): a dispatch refused on license grounds holds the route", async () => {
  let refused = false;
  const h = makeHarness({
    policyText: JSON.stringify({
      ...JSON.parse(POLICY_608),
      levels: { simple: { chain: ["simple", "simple-alt", "strict"], autoFallback: true } },
    }),
    spawnThrow: () => {
      if (refused) return Object.assign(new Error("HTTP 400: later refusal"), { status: 400, code: "invalid_params" });
      refused = true;
      return Object.assign(new Error(`HTTP 400: ${LICENSE_REFUSAL}`), { status: 400, code: "invalid_params" });
    },
  });
  startBaseRound(h, { output: null });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "provider blew up");
  const held = JSON.stringify(holdsOf(h));
  assert.match(held, /simple-alt/);
  assert.ok(h.store.list().some((r) => r.route === "strict"), "the chain goes on");
});

// ── PLUG-608: the remote final ─────────────────────────────────────────

/** Remote base = `master`, the round's base = `prev` on top of it. */
function makeRemoteBaseRound(opts: {
  tip: "without-base" | "with-base";
  bundle?: boolean;
  fenced?: boolean;
  output?: string | null;
  base?: string | null;
  pin?: boolean;
  headSha?: string;
  deps?: Partial<WatchdogDeps>;
}) {
  const made = makeBaseRepo({ onBase: opts.tip === "with-base" });
  const { repo, base } = made;
  const remoteBase = git(repo, ["rev-parse", "master"]);
  const headSha = opts.headSha ?? commitIn(repo, "remote-work");
  const input = {
    headSha,
    dirty: false,
    ...(opts.bundle === false ? {} : { bundle: makeBundle(repo, remoteBase) }),
  };
  const host = fakeRemotePullHost(input);
  const call = host.client.call;
  host.client.call = async (method, payload) => {
    const res = await call(method, payload);
    return method === "worker-pool.fenceDelegation" && opts.fenced === false
      ? { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, fenced: false, killedPids: [], sandboxBootId: "boot-test" } as never
      : res;
  };
  const nodeFailures: string[] = [];
  const released: number[] = [];
  const h = makeHarness({
    policyText: POLICY_608,
    workerPoolHealth: {
      ...(fakeWorkerPool(host.client, makeTempDir("plug608-cache-")) as object),
      reportNodeFailure: (_id: string, reason: string) => nodeFailures.push(reason),
      releaseDelegateSlot: (id: number) => released.push(id),
    } as never,
    resolveRepoRoot: async () => repo,
    ...(opts.deps ? { deps: opts.deps } : {}),
  });
  const row = startBaseRound(h, {
    base: opts.base === undefined ? base : opts.base,
    ...(opts.pin === false ? { pin: false } : {}),
    output: opts.output ?? null,
  });
  h.store.allocateRemoteEpoch({
    taskKey: row.task_key,
    delegationId: row.id,
    hostId: "host_w",
    nodeId: "node_w",
    baseSha: remoteBase,
    workspacePath: "/remote/work",
    bootId: "boot-test",
  });
  const pull = (final: boolean) =>
    pullRemoteDelegationIntoQuarantine({
      store: h.store,
      hostClient: host.client as never,
      repoPath: repo,
      delegationId: row.id,
      taskKey: row.task_key,
      threadId: "thr_e1",
      hostId: "host_w",
      nodeId: "node_w",
      epoch: 1,
      baseSha: remoteBase,
      continueFromSha: base,
      bundleMaxBytes: 8 << 20,
      final,
      isSpecOnly: false,
    });
  return { h, row, repo, base, remoteBase, headSha, input, host, nodeFailures, released, pull };
}

test("PLUG-608 (§50.6 п.6а): a remote tip without the base advances nothing and is reissued", async () => {
  for (const bundle of [true, false]) {
    const r = makeRemoteBaseRound({ tip: "without-base", bundle });
    const checkpoint = await r.pull(false);
    assert.ok(!checkpoint.ok && checkpoint.kind === "result-base-missing");
    assert.equal(r.h.store.getRemoteEpoch(r.row.task_key)!.last_pulled_sha, null);
    assertNoResult(r.h.store.get(r.row.id)!);
    assert.equal(git(r.repo, ["for-each-ref", "refs/bb-incoming", "refs/heads/bb"]), "");
    await idleOnce(r.h, "thr_e1", 2);
    const fresh = r.h.store.get(r.row.id)!;
    assert.equal(fresh.status, "reissued");
    assertNoResult(fresh);
    assert.equal(stepOf(r.h, r.row.id, "result-base-missing"), `base ${r.base}, tip ${r.headSha}`);
    assert.equal(diagnostics(r.h).length, 1);
    assert.match(diagnostics(r.h)[0]!, /bb\/round/);
    assert.deepEqual(r.nodeFailures, []);
    assert.equal(stepOf(r.h, r.row.id, "remote-lease-failover"), undefined);
  }
});

test("PLUG-608 (§50.2 п.5): an unconfirmed fence re-evaluates the row without a second diagnosis", async () => {
  const r = makeRemoteBaseRound({ tip: "without-base", fenced: false });
  await idleOnce(r.h, "thr_e1", 2);
  await idleOnce(r.h, "thr_e1", 2);
  assert.equal(r.h.store.get(r.row.id)!.status, "running", "waits for the node gate");
  assert.ok(stepOf(r.h, r.row.id, "remote-lease-quarantine"));
  assert.equal(diagnostics(r.h).length, 1);
  await r.h.wd.stopAllRemoteLeases();
});

test("PLUG-608 (§50.6 п.6б): a head the node never delivered stays an integrity refusal", async () => {
  const r = makeRemoteBaseRound({ tip: "without-base", bundle: false, headSha: "2".repeat(40) });
  await idleOnce(r.h, "thr_e1", 2);
  assert.equal(r.h.store.get(r.row.id)!.status, "failed");
  assert.match(stepOf(r.h, r.row.id, "remote-pull-failed")!, /^quarantine-tip-mismatch/);
  assert.equal(stepOf(r.h, r.row.id, "result-base-missing"), undefined);
});

test("PLUG-608 (§50.6 п.6в): a base that is set but not determined never falls back to remote_base_sha", async () => {
  // «Без коммита:» is not read here: the absence of the base is not proven.
  const r = makeRemoteBaseRound({
    tip: "with-base", base: "no-such-branch", pin: false, output: "Без коммита: вопрос",
  });
  await idleOnce(r.h, "thr_e1", 2);
  const fresh = r.h.store.get(r.row.id)!;
  assert.equal(fresh.status, "reissued");
  assertNoResult(fresh);
  assert.match(stepOf(r.h, r.row.id, "outcome-detail")!, /result-base-unknown/);
  assert.ok(!r.host.methods.includes("worker-pool.pullSnapshot"));
  assert.equal(diagnostics(r.h).length, 0);
  assert.deepEqual(r.nodeFailures, []);

  const none = makeRemoteBaseRound({ tip: "with-base", base: null });
  await idleOnce(none.h, "thr_e1", 2);
  assert.equal(none.h.store.get(none.row.id)!.status, "done");
  assert.equal(none.h.store.get(none.row.id)!.result_commits, 2, "counted from remote_base_sha");
  const based = makeRemoteBaseRound({ tip: "with-base" });
  await idleOnce(based.h, "thr_e1", 2);
  assert.equal(based.h.store.get(based.row.id)!.result_commits, 1, "counted from the base");
});

test("PLUG-608 (§50.6 п.6д): history rewritten after an accepted checkpoint keeps the accepted result", async () => {
  const r = makeRemoteBaseRound({ tip: "with-base" });
  assert.ok((await r.pull(false)).ok);
  assert.equal(r.h.store.get(r.row.id)!.result_sha, r.headSha);
  git(r.repo, ["checkout", "-q", "-B", "exec-branch", "master"]);
  r.input.headSha = commitIn(r.repo, "rewritten");
  (r.input as { bundle?: unknown }).bundle = makeBundle(r.repo, r.remoteBase);
  await idleOnce(r.h, "thr_e1", 2);
  const fresh = r.h.store.get(r.row.id)!;
  assert.equal(fresh.status, "reissued");
  assert.equal(fresh.result_sha, r.headSha);
  assert.match(stepOf(r.h, r.row.id, "result-base-missing")!, new RegExp(r.input.headSha));
});

test("PLUG-608 (§50.6 п.6е): a remote opt-out is final at once, whatever the fence answered", async () => {
  for (const fenced of [true, false]) {
    const r = makeRemoteBaseRound({ tip: "without-base", fenced, output: "Без коммита: конфликт с базой" });
    await idleOnce(r.h, "thr_e1", 2);
    const fresh = r.h.store.get(r.row.id)!;
    assert.equal(fresh.status, "failed");
    assert.match(stepOf(r.h, r.row.id, "chain-exhausted")!, /^excluded:result-base-missing-opt-out@/);
    assert.equal(r.h.store.list().length, 1);
    assert.equal(stepOf(r.h, r.row.id, "remote-lease-quarantine"), undefined);
    assert.ok(r.host.methods.includes("worker-pool.fenceDelegation"));
    assert.ok(r.host.methods.includes("worker-pool.cleanupDelegation"), "the remote copy is cleaned up");
    assert.ok(r.released.includes(r.row.id));
    assert.equal(r.h.store.getRemoteEpoch(r.row.task_key)!.active_delegation_id, null);
    assert.deepEqual(r.nodeFailures, []);
    assert.match(diagnostics(r.h)[0]!, /конфликт с базой/);
    assert.equal(sendsTo(r.h, "thr_coord").length, 1);
  }
});

// ── PLUG-591 (§52): a quota group is held until its limit resets ───────

const MIN_591 = 60_000;
const DAY_591 = 24 * 60 * MIN_591;
const PI_429 =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. " +
  "Upgrade or wait for it to reset.";
const POLICY_591 = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: { simple: { chain: ["pi", "pi-two", "spare"], autoFallback: true } },
  routes: {
    pi: { preset: "simple", provider: "acp-opencode", trust: "trusted-cloud", quotaGroup: "ultra" },
    "pi-two": { preset: "simple", provider: "acp-opencode", trust: "trusted-cloud", quotaGroup: "ultra" },
    spare: { preset: "simple-alt", provider: "agy" },
  },
});
type Harness591 = ReturnType<typeof makeHarness>;
type HarnessOpts591 = NonNullable<Parameters<typeof makeHarness>[0]>;
const ultra = (h: Harness591) => h.store.getHold("ultra", h.getNow(), "quota");
const LONG_591 = { kind: "long", until: T0 + DAY_591 + 60 * MIN_591, probe_at: T0 + DAY_591 };
const termOf = (row: ReturnType<typeof ultra>) =>
  row && { kind: row.kind, until: row.until, probe_at: row.probe_at };
/** Let the background refine step run to its end. */
const drain591 = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const start591 = (h: Harness591, extra: Parameters<Harness591["insertActive"]>[0] = {}) => {
  const row = h.insertActive({ threadId: "thr_e1", route: "pi", ...extra });
  h.threadDtos.set("thr_e1", dto("thr_e1", "error"));
  return row;
};
const quotaEvents = (text: string | null, at = T0) => [
  ev(1, "turn/started", at - 1000),
  ev(2, "provider/error", at, {
    ...(text === null ? {} : { message: text }),
    errorInfo: { category: "rate-limit" },
  }),
];

test("PLUG-591 (§52.2): the refusal text reaches the hold on every path", async () => {
  const typed = { threadId: "thr_e1", errorInfo: { category: "rate-limit" } };
  const paths: Record<string, (h: Harness591) => Promise<unknown>> = {
    "provider/error": (h) => h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 }),
    "turn.failed": (h) => h.wd.onTurnFailed(typed),
    "thread.failed": (h) => {
      h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 - 1000)]);
      return h.wd.onThreadFailed(dto("thr_e1", "error"), PI_429);
    },
    "thread.error": (h) => {
      h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 - 1000), ev(2, "provider/error", T0, { message: PI_429 })]);
      return h.wd.reconcile();
    },
  };
  for (const [path, fire] of Object.entries(paths)) {
    const h = makeHarness({ policyText: POLICY_591 });
    const row = start591(h);
    h.eventLog.set("thr_e1", quotaEvents(PI_429));
    await fire(h);
    assert.deepEqual(termOf(ultra(h)), LONG_591, path);
    const typedPath = path === "provider/error" || path === "turn.failed";
    assert.ok(
      ultra(h)!.reason.startsWith(`${path}: ${typedPath ? "rate-limit — " : ""}429 You've reached`),
      ultra(h)!.reason,
    );
    assert.equal(ultra(h)!.probe_route, "pi", path);
    assert.equal(h.store.get(row.id)!.status, "reissued", path);
    assert.equal(h.store.listActive()[0]!.route, "spare", `${path}: no other route of the group`);
    assert.match(h.store.findSetupError(h.store.get(row.id)!, "outcome-detail")!.message, /monthly/, path);
  }
});

test("PLUG-591 (§52.2 п.2): a typed refusal without a text re-reads the journal once", async () => {
  const run = async (before: (h: Harness591) => void, later: (h: Harness591) => void) => {
    const waits: number[] = [];
    let wake = () => {};
    const h = makeHarness({
      policyText: POLICY_591,
      deps: { sleep: (ms) => { waits.push(ms); return new Promise<void>((r) => { wake = r; }); } },
    });
    start591(h);
    before(h);
    await h.wd.onTurnFailed({ threadId: "thr_e1", errorInfo: { category: "rate-limit" } });
    const first = termOf(ultra(h));
    later(h);
    wake();
    await drain591();
    return { first, last: termOf(ultra(h)), waits };
  };
  const short = { kind: "short", until: T0 + 15 * MIN_591, probe_at: null };
  const nothing = () => {};
  const withText = (h: Harness591) => void h.eventLog.set("thr_e1", quotaEvents(PI_429));
  assert.deepEqual(await run(nothing, withText), { first: short, last: LONG_591, waits: [5000] });
  assert.deepEqual(await run(nothing, nothing), { first: short, last: short, waits: [5000] });
  const textless = await run((h) => void h.eventLog.set("thr_e1", quotaEvents(null)), nothing);
  assert.deepEqual(textless, { first: short, last: short, waits: [5000] });
  const unreadable = await run((h) => { withText(h); h.eventsBlocked.add("thr_e1"); }, nothing);
  assert.deepEqual(unreadable, { first: short, last: short, waits: [5000] });
  assert.deepEqual(await run(withText, nothing), { first: LONG_591, last: LONG_591, waits: [] });
});

test("PLUG-591 (§52.2 п.1): a reset time past the 200th character, counted from the event", async () => {
  const text = `Individual quota reached. ${"x".repeat(300)} Resets in 2h2m2s.`;
  const until = T0 + (2 * 60 + 2) * MIN_591 + 2000 + MIN_591;
  for (const path of ["event", "thread.failed"]) {
    const h = makeHarness({ policyText: POLICY_591 });
    start591(h);
    h.setNow(T0 + 60 * MIN_591);
    h.eventLog.set("thr_e1", path === "event"
      ? quotaEvents(text)
      : [ev(1, "turn/started", T0 - 1000), ev(2, "provider/error", T0, { message: text })]);
    if (path === "event") await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
    else await h.wd.onThreadFailed(dto("thr_e1", "error"), text);
    assert.deepEqual(termOf(ultra(h)), { kind: "reset", until, probe_at: null }, path);
  }
});

test("PLUG-591 (§52.2 п.1): the full text survives the lease quarantine of a remote round", async () => {
  const r = makeRemoteBaseRound({ tip: "without-base", fenced: false, deps: { remoteLeaseExpireMs: 300 } });
  const text = `Individual quota reached. ${"x".repeat(300)} Resets in 2h.`;
  r.h.eventLog.set("thr_e1", quotaEvents(text, T0 + 5));
  await r.h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  assert.ok(stepOf(r.h, r.row.id, "remote-lease-quarantine"));
  assert.equal(r.h.store.listHolds(r.h.getNow(), "quota").length, 0, "held only after the barrier");
  r.h.setNow(T0 + 30 * MIN_591);
  for (let i = 0; i < 100 && r.h.store.get(r.row.id)!.status === "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const holds = r.h.store.listHolds(r.h.getNow(), "quota");
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.kind, "reset");
  assert.equal(holds[0]!.until, T0 + 5 + 121 * MIN_591);
  await r.h.wd.stopAllRemoteLeases();
});

test("PLUG-591 (§52.1 п.3): a route's own long pattern is a quota outcome by itself; `public` gets no probe", async () => {
  const policy = JSON.parse(POLICY_591);
  policy.routes.pi.longQuotaPatterns = ["plan cap hit"];
  delete policy.routes.pi.trust;
  policy.timing = { longQuotaHoldMinutes: 120 };
  const h = makeHarness({ policyText: JSON.stringify(policy) });
  start591(h);
  h.eventLog.set("thr_e1", [ev(1, "turn/started", T0 - 1000), ev(2, "provider/error", T0, { message: "Plan CAP hit" })]);
  await h.wd.onThreadFailed(dto("thr_e1", "error"), "Plan CAP hit");
  assert.deepEqual(termOf(ultra(h)), { kind: "long", until: T0 + 120 * MIN_591, probe_at: null });
});

test("PLUG-591 (§52.3 п.3): `unavailable` on a route named like its group leaves the long hold", async () => {
  const policy = JSON.parse(POLICY_591);
  delete policy.routes.pi.quotaGroup;
  const h = makeHarness({ policyText: JSON.stringify(policy) });
  const other = h.insertActive({ taskKey: "PLUG-2", threadId: "thr_e2", route: "pi" });
  h.threadDtos.set("thr_e2", dto("thr_e2", "error"));
  start591(h);
  h.eventLog.set("thr_e1", quotaEvents(PI_429));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await h.wd.onThreadFailed(dto("thr_e2", "error"), "model not found");
  assert.notEqual(h.store.get(other.id)!.status, "running");
  assert.deepEqual(termOf(h.store.getHold("pi", T0, "quota")), LONG_591);
});

// §52.1 п.5: usage.

const usage591 = (windows: { usedPercent: number; hours: number; model?: string }[], status = "ok") => ({
  "acp-opencode": {
    status,
    windows: windows.map((w) => ({
      label: "weekly",
      usedPercent: w.usedPercent,
      resetsAt: new Date(T0 + w.hours * 60 * MIN_591).toISOString(),
      ...(w.model ? { model: w.model } : {}),
    })),
  },
}) as never;

const refuse591 = async (
  text: string,
  usageLimits: NonNullable<WatchdogDeps["usageLimits"]>,
  policyText = POLICY_591,
) => {
  const h = makeHarness({ policyText, deps: { usageLimits, sleep: async () => {} } });
  const row = start591(h);
  h.eventLog.set("thr_e1", quotaEvents(text));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await drain591();
  return { h, row };
};

test("PLUG-591 (§52.1 п.5): an exhausted usage window turns the hold into `reset` and re-plans the probe", async () => {
  const publicPolicy = JSON.parse(POLICY_591);
  delete publicPolicy.routes.pi.trust;
  const cases: [string, number, string, number | null][] = [
    [PI_429, 72, POLICY_591, T0 + DAY_591],
    ["429 slow down", 72, POLICY_591, T0 + DAY_591],
    [PI_429, 5, POLICY_591, null],
    ["429 slow down", 5, POLICY_591, null],
    [PI_429, 72, JSON.stringify(publicPolicy), null],
  ];
  for (const [text, hours, policy, probe_at] of cases) {
    const { h } = await refuse591(text, async () => usage591([{ usedPercent: 100, hours }]), policy);
    const until = T0 + hours * 60 * MIN_591 + MIN_591;
    assert.deepEqual(termOf(ultra(h)), { kind: "reset", until, probe_at }, `${text} ${hours}`);
    assert.equal(ultra(h)!.set_at, T0);
  }
});

test("PLUG-591 (§52.1 п.5): usage that proves nothing leaves the term", async () => {
  const answers: Record<string, NonNullable<WatchdogDeps["usageLimits"]>> = {
    "99 %": async () => usage591([{ usedPercent: 99, hours: 72 }]),
    "status error": async () => usage591([{ usedPercent: 100, hours: 72 }], "error"),
    "no provider": async () => ({}),
    "throws": async () => { throw new Error("usage down"); },
    "another model": async () => usage591([{ usedPercent: 100, hours: 72, model: "sonnet" }]),
  };
  for (const [name, usage] of Object.entries(answers)) {
    assert.deepEqual(termOf(ultra((await refuse591(PI_429, usage)).h)), LONG_591, name);
  }
});

test("PLUG-591 (§52.1 п.5): usage is given 15 seconds, then aborted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const { h } = await refuse591(PI_429, (a) => {
    signal = a!.signal;
    return new Promise(() => {});
  });
  t.mock.timers.tick(14_999);
  assert.equal(signal!.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal!.aborted, true);
  await drain591();
  assert.deepEqual(termOf(ultra(h)), LONG_591);
});

test("PLUG-591 (§52.1 п.5): the reissue does not wait for usage; a newer hold is not touched; one request a minute", async () => {
  let answer!: (v: never) => void;
  let asked = 0;
  const { h, row } = await refuse591(PI_429, () => {
    asked++;
    return new Promise((resolve) => { answer = resolve as never; });
  });
  assert.equal(h.store.get(row.id)!.status, "reissued");
  assert.deepEqual(termOf(ultra(h)), LONG_591);
  h.setNow(T0 + 30_000);
  const refuse = async (thread: string, message: string, extra: Parameters<Harness591["insertActive"]>[0]) => {
    h.insertActive({ threadId: thread, ...extra });
    h.threadDtos.set(thread, dto(thread, "error"));
    h.eventLog.set(thread, quotaEvents(message, T0 + 30_000));
    await h.wd.onThreadEvents({ thread: dto(thread), sequence: 2 });
  };
  await refuse("thr_e2", "Resets in 100h", { taskKey: "PLUG-2", route: "pi" });
  const newer = termOf(ultra(h));
  assert.equal(newer!.kind, "reset");
  // A second `short`/`long` refusal within the minute shares the request.
  await refuse("thr_e3", "429", { taskKey: "PLUG-3", route: "spare", preset: "simple-alt", provider: "agy" });
  answer(usage591([{ usedPercent: 100, hours: 72 }]));
  await drain591();
  assert.deepEqual(termOf(ultra(h)), newer);
  assert.equal(asked, 1);
});

test("PLUG-591 (§52.1 п.5): a remote round never asks usage", async () => {
  let asked = 0;
  const r = makeRemoteBaseRound({
    tip: "without-base",
    deps: { usageLimits: async () => { asked++; return {}; } },
  });
  r.h.eventLog.set("thr_e1", quotaEvents("429 slow down", T0 + 5));
  await r.h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 2 });
  await drain591();
  assert.equal(r.h.store.listHolds(r.h.getNow(), "quota").length, 1);
  assert.equal(asked, 0);
  await r.h.wd.stopAllRemoteLeases();
});

// §52.4: the probe.

const PROBE_THREAD = "thr_probe";
function probeHarness(opts: {
  policy?: string;
  kind?: "long" | "reset";
  until?: number;
  route?: string;
  groups?: string[];
  cli?: HarnessOpts591["cli"];
  preset?: Record<string, unknown> | null;
  /** The database of a previous instance — its holds are kept. */
  db?: import("better-sqlite3").Database;
} = {}) {
  /** Cleanup calls in order. */
  const cleanup: string[] = [];
  const h = makeHarness({
    policyText: opts.policy ?? POLICY_591,
    ...(opts.db ? { db: opts.db } : {}),
    cli: (args) => {
      const key = args.join(" ");
      if (key.startsWith("environment delete")) cleanup.push(key);
      const custom = opts.cli?.(args);
      if (custom) return custom;
      if (key === "project list --include-personal --json") {
        return ok(JSON.stringify([{ id: "proj_std", kind: "standard" }, { id: "proj_mine", kind: "personal" }]));
      }
      if (key.startsWith("tasks preset show") && opts.preset !== undefined) {
        return opts.preset === null
          ? { exitCode: 1, stdout: "", stderr: "preset not found" }
          : ok(JSON.stringify({ preset: opts.preset }));
      }
      if (key.startsWith("thread spawn")) {
        h.threadDtos.set(PROBE_THREAD, dto(PROBE_THREAD, "starting"));
        // The spawn answer has no environment yet (§52.7).
        return ok(JSON.stringify({ id: PROBE_THREAD, environmentId: null }));
      }
      return undefined;
    },
  });
  (h.threads as WatchdogDeps["threads"]).archive = async ({ threadId }) => {
    cleanup.push(`archive ${threadId}`);
    h.threadDtos.get(threadId)!.archivedAt = h.getNow();
  };
  if (!opts.db) {
    for (const group of opts.groups ?? ["ultra"]) {
      h.store.hold(group, opts.until ?? LONG_591.until, "monthly", "quota", {
        now: T0, kind: opts.kind ?? "long", token: "t0", probeAt: T0 + DAY_591, probeRoute: opts.route ?? "pi",
      });
    }
  }
  h.setNow(P0);
  return {
    h,
    cleanup,
    spawns: () => h.calls.filter((c) => c[0] === "thread" && c[1] === "spawn"),
    /** The probe's thread as BB shows it at the next tick. */
    answer: (status: string, events: WatchdogThreadEvent[], output: string | null = null) => {
      h.threadDtos.set(PROBE_THREAD, dto(PROBE_THREAD, status, { environmentId: "env_probe" }));
      h.eventLog.set(PROBE_THREAD, events);
      h.outputs.set(PROBE_THREAD, output);
    },
    tick: async (minutes = 1) => {
      h.setNow(h.getNow() + minutes * MIN_591);
      await h.wd.probeQuotaHolds();
    },
    /** Everything a probe must leave untouched. */
    trace: () => ({
      delegations: h.db.prepare(`SELECT count(*) n, max(round) r FROM delegations`).get(),
      events: h.db.prepare(`SELECT count(*) n FROM events`).get(),
      comments: h.calls.filter((c) => c[0] === "tasks" && c[1] === "comment").length,
      sends: h.sends.length,
    }),
  };
}
const P0 = T0 + DAY_591;
const CLEANUP_591 = [`archive ${PROBE_THREAD}`, "environment delete env_probe"];
const turn591 = (...tail: WatchdogThreadEvent[]) => [ev(1, "turn/started", P0 + 1000), ...tail];
const DONE_591 = turn591(ev(2, "turn/completed", P0 + 2000, { status: "completed" }));

test("PLUG-591 (§52.4 п.2, п.5): the probe waits for its term and starts exactly once", async () => {
  const p = probeHarness();
  p.h.setNow(P0 - 1);
  await p.h.wd.probeQuotaHolds();
  assert.equal(p.spawns().length, 0);
  p.h.setNow(P0);
  await Promise.all([p.h.wd.probeQuotaHolds(), p.h.wd.probeQuotaHolds()]);
  await p.h.wd.probeQuotaHolds();
  assert.equal(p.spawns().length, 1);
  const args = p.spawns()[0]!;
  assert.deepEqual(args, [
    "thread", "spawn", "--project", "proj_mine", "--new-environment", "personal",
    "--visibility", "hidden", "--title", "Quota probe", "--provider", "acp-opencode",
    "--model", "m1", "--reasoning-level", "medium", "--permission-mode", "auto",
    "--prompt", "Reply with OK. Do not use tools.", "--json",
  ]);
  assert.deepEqual(p.h.cliOpts.get(args)?.unsetEnv, ["BB_THREAD_ID"]);
  assert.ok(p.h.store.heldGroups(p.h.getNow(), "quota").has("ultra"), "closed while the probe runs");
  assert.equal(ultra(p.h)!.probe_thread_id, PROBE_THREAD);
});

test("PLUG-591 (§52.4 п.5): a finished turn with an answer opens the group and cleans up", async () => {
  for (const opts of [{}, { kind: "reset" as const, until: T0 + 57 * 60 * MIN_591 }]) {
    const p = probeHarness(opts);
    const before = p.trace();
    await p.h.wd.probeQuotaHolds();
    p.answer("active", DONE_591, "OK");
    await p.tick();
    assert.ok(ultra(p.h), "`turn/completed` on a thread not idle yet is no outcome");
    p.answer("idle", DONE_591, null);
    await p.tick();
    assert.ok(ultra(p.h), "an unread answer is no outcome");
    p.answer("idle", DONE_591, "OK");
    p.h.retryPendingRows.set(PROBE_THREAD, [{}]);
    await p.tick();
    assert.equal(ultra(p.h), undefined);
    assert.deepEqual(p.h.retryCancels, [PROBE_THREAD]);
    assert.deepEqual(p.h.stops, [], "an idle thread needs no stop");
    assert.deepEqual(p.cleanup, CLEANUP_591);
    assert.deepEqual(p.trace(), before);
    assert.equal(p.spawns().length, 1);
  }
});

test("PLUG-591 (§52.4 п.5): a quota refusal of the probe is read at the next tick, from any signal", async () => {
  const at = P0 + 2000;
  const now = P0 + MIN_591;
  type Signal = { name: string; status: string; events: WatchdogThreadEvent[]; dto?: Record<string, unknown> };
  const signals = (text: string): Signal[] => [
    { name: "turn", status: "idle", events: turn591(ev(2, "turn/completed", at, { status: "failed", error: { message: text } })) },
    { name: "rejected", status: "idle", events: [ev(1, "client/turn/rejected", at, { message: text, reason: "provider" })] },
    { name: "thread", status: "error", events: [], dto: { error: text } },
  ];
  const run = async (signal: Signal, opts: Parameters<typeof probeHarness>[0]) => {
    const p = probeHarness(opts);
    const before = p.trace();
    await p.h.wd.probeQuotaHolds();
    p.answer(signal.status, signal.events);
    Object.assign(p.h.threadDtos.get(PROBE_THREAD)!, signal.dto ?? {});
    await p.tick();
    assert.deepEqual(p.cleanup, CLEANUP_591);
    assert.deepEqual(p.trace(), before);
    assert.equal(ultra(p.h)!.probe_started_at, null);
    return termOf(ultra(p.h));
  };
  const reset = { kind: "reset" as const, until: T0 + 57 * 60 * MIN_591 };
  for (const signal of signals(PI_429)) {
    assert.deepEqual(
      await run(signal, {}),
      { kind: "long", until: now + DAY_591 + 60 * MIN_591, probe_at: now + DAY_591 }, signal.name,
    );
    assert.deepEqual(await run(signal, reset), { ...reset, probe_at: P0 + DAY_591 }, signal.name);
  }
  for (const signal of signals("Individual quota reached. Resets in 3h.")) {
    // Without a journal event the refusal is dated by the read itself.
    const from = signal.name === "thread" ? now : at;
    const want = { kind: "reset", until: from + 181 * MIN_591, probe_at: null };
    assert.deepEqual(await run(signal, {}), want, signal.name);
    assert.deepEqual(await run(signal, reset), want, signal.name);
  }
});

test("PLUG-591 (§52.4 п.5): any other end leaves the hold and is not repeated within the step", async () => {
  const LICENSE = "You do not have a valid license of this product. Contact us (#3501)";
  const cases: Record<string, (p: ReturnType<typeof probeHarness>) => void> = {
    "other error": (p) => p.answer("error", turn591(ev(2, "provider/error", P0 + 2000, { message: "boom" }))),
    "rejected": (p) => p.answer("idle", [ev(1, "client/turn/rejected", P0, { message: "bad model" })]),
    "interrupted": (p) => p.answer("idle", turn591(
      ev(2, "system/thread/interrupted", P0 + 1500, { reason: "manual-stop" }),
      ev(3, "turn/completed", P0 + 2000, { status: "interrupted" }),
    ), "OK"),
    "refusal answer": (p) => p.answer("idle", DONE_591, LICENSE),
    "timeout": (p) => {
      p.answer("active", turn591());
      p.h.setNow(P0 + 10 * MIN_591);
    },
    "thread gone": (p) => {
      p.answer("idle", DONE_591, "OK");
      p.h.threadDtos.get(PROBE_THREAD)!.deletedAt = P0;
    },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const p = probeHarness();
    const before = p.trace();
    await p.h.wd.probeQuotaHolds();
    arrange(p);
    await p.tick();
    assert.equal(ultra(p.h)!.until, LONG_591.until, name);
    assert.equal(ultra(p.h)!.kind, "long", name);
    assert.equal(ultra(p.h)!.probe_started_at, null, name);
    assert.deepEqual(p.cleanup, CLEANUP_591, name);
    assert.deepEqual(p.h.stops, name === "timeout" ? [PROBE_THREAD] : [], name);
    await p.tick(5);
    await p.tick(30);
    assert.equal(p.spawns().length, 1, name);
    assert.deepEqual(p.trace(), before, name);
    p.h.setNow(LONG_591.until);
    assert.equal(ultra(p.h), undefined, `${name}: the ordinary dispatch decides next`);
  }
});

test("PLUG-591 (§52.4 п.5): a transient read failure is not an outcome", async () => {
  const p = probeHarness();
  await p.h.wd.probeQuotaHolds();
  p.answer("idle", DONE_591, "OK");
  p.h.eventsBlocked.add(PROBE_THREAD);
  await p.tick();
  assert.ok(ultra(p.h)!.probe_started_at);
  p.h.eventsBlocked.clear();
  await p.tick();
  assert.equal(ultra(p.h), undefined);
});

test("PLUG-591 (§52.4 п.3): the route and its trust are checked again right before the launch", async () => {
  const changed = (edit: (routes: Record<string, Record<string, unknown>>) => void) => {
    const doc = JSON.parse(POLICY_591);
    edit(doc.routes);
    if (!doc.routes.pi) doc.levels.simple.chain = ["pi-two", "spare"];
    return JSON.stringify(doc);
  };
  const refused: Record<string, Parameters<typeof probeHarness>[0]> = {
    "became public": { policy: changed((r) => { r.pi!.trust = "public"; }) },
    "removed": { policy: changed((r) => { delete r.pi; }) },
    "preset moved to another provider": { preset: { providerId: "acp-web-gemini", modelId: "m" } },
    "preset gone": { preset: null },
    "one-off on a public provider": { route: "preset:once", preset: { providerId: "acp-opencode", modelId: "m" } },
    "one-off preset gone": { route: "preset:once", preset: null },
    "no personal project": { cli: (a) => (a[0] === "project" ? ok("[]") : undefined) },
    "spawn failed": { cli: (a) => (a[1] === "spawn" ? { exitCode: 1, stdout: "", stderr: "no" } : undefined) },
  };
  for (const [name, opts] of Object.entries(refused)) {
    const p = probeHarness(opts);
    await p.h.wd.probeQuotaHolds();
    await p.tick(5);
    assert.equal(p.spawns().length, name === "spawn failed" ? 1 : 0, name);
    assert.equal(ultra(p.h)!.until, LONG_591.until, name);
    assert.equal(ultra(p.h)!.probe_started_at, null, name);
  }
});

test("PLUG-591 (§52.4 п.3–4): a trusted one-off is probed by its preset, once for all its groups", async () => {
  const p = probeHarness({
    route: "preset:once",
    groups: ["preset:once", "ultra"],
    preset: { providerId: "agy", modelId: "gem", reasoningLevel: null, permissionMode: "full", serviceTier: "fast" },
  });
  await p.h.wd.probeQuotaHolds();
  assert.equal(p.spawns().length, 1);
  assert.match(
    p.spawns()[0]!.join(" "),
    /--provider agy --model gem --permission-mode full --service-tier fast --prompt/,
  );
  assert.ok(p.h.calls.some((c) => c.join(" ") === "tasks preset show once --json"));
  p.answer("idle", DONE_591, "OK");
  await p.tick();
  assert.equal(p.h.store.listHolds(p.h.getNow(), "quota").length, 0);
});

test("PLUG-591 (§52.4 п.5): a failed cleanup changes nothing about the outcome", async () => {
  const p = probeHarness({
    cli: (a) => (a[0] === "environment" ? { exitCode: 1, stdout: "", stderr: "threads are live" } : undefined),
  });
  await p.h.wd.probeQuotaHolds();
  p.answer("idle", DONE_591, "OK");
  await p.tick();
  await p.tick();
  assert.equal(ultra(p.h), undefined);
  assert.equal(p.h.warns.filter((w) => w.includes("environment delete")).length, 1);
  assert.deepEqual(p.cleanup, CLEANUP_591, "no retry");
});

test("PLUG-591 (§52.4 п.6): a restart neither loses nor repeats the probe", async () => {
  const first = probeHarness();
  await first.h.wd.probeQuotaHolds();
  const second = probeHarness({ db: first.h.db });
  second.answer("idle", DONE_591, "OK");
  await second.tick();
  assert.equal(ultra(second.h), undefined);
  assert.equal(second.spawns().length, 0);
  assert.deepEqual(second.cleanup, CLEANUP_591);

  // Crashed between the claim and the thread id.
  const crashed = probeHarness();
  crashed.h.store.claimProbe({ now: P0, stepMs: DAY_591, minHoldMs: 15 * MIN_591, token: "dead" });
  const after = probeHarness({ db: crashed.h.db });
  await after.tick();
  await after.tick(5);
  assert.equal(after.spawns().length, 0);
  assert.equal(ultra(after.h)!.until, LONG_591.until);
  assert.equal(ultra(after.h)!.probe_started_at, null);
});

test("PLUG-591 (§52.4): a hold set during the probe outlives its success", async () => {
  const p = probeHarness();
  await p.h.wd.probeQuotaHolds();
  p.h.store.hold("ultra", P0 + 5 * DAY_591, "fresh", "quota", { now: P0, kind: "reset", token: "new" });
  p.answer("idle", DONE_591, "OK");
  await p.tick();
  assert.equal(ultra(p.h)!.reason, "fresh");
  assert.deepEqual(p.cleanup, CLEANUP_591, "the probe thread is still cleaned up");
});

// ── §53.5–53.6 (r34.81, PLUG-631): the no-code executor's final report ──

const NO_CODE_POLICY_631 = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: {
    simple: { chain: ["simple"] },
    review: { role: "auditor", chain: ["simple"] },
    research: { role: "researcher", chain: ["simple"] },
    architect: { role: "architect", chain: ["simple"] },
  },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});
const CUT_SHORT_631 = "Шаг 3 из 6 в работе, жду таймер.";
const CLOSED_631 = /раздача закрыта окончательно.*новых сообщений и таймеров от него не будет.*Следующий шаг за тобой\./;

const startNoCode = (
  output: string | null,
  opts: Parameters<typeof makeHarness>[0] = {},
  level = "simple",
) => {
  const h = makeHarness({ policyText: NO_CODE_POLICY_631, ...opts });
  return { h, row: startBaseRound(h, { level, noCode: true, output }) };
};
const nextTurn631 = async (h: Harness608, seq: number, output: string) => {
  h.outputs.set("thr_e1", output);
  await finishExecutorTurn(h, seq);
};
const textOf = (send: { input: unknown[] }) => (send.input[0] as { text: string }).text;
const statusOf = (h: Harness608, id: number) => h.store.get(id)!.status;

test("PLUG-631 §53.5 (N19, N20): a turn cut short goes back to the same thread, the marked report closes it", async () => {
  const { h, row } = startNoCode(CUT_SHORT_631, { round: roundDeps(makeExecutorRepo({ commits: 0 })) });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(statusOf(h, row.id), "running");
  assert.equal(sendsTo(h, "thr_e1").length, 1);
  const nudge = textOf(sendsTo(h, "thr_e1")[0]!);
  assert.match(nudge, /итогового отчёта нет.*«Итог без кода:».*«Без коммита:».*Напоминание 1 из 2/);
  assert.equal(sendsTo(h, "thr_coord").length, 1);
  assert.match(textOf(sendsTo(h, "thr_coord")[0]!), /PLUG-1: исполнитель закончил ход без итогового отчёта.*Раздача ещё идёт/);
  assert.equal(stepOf(h, row.id, "prefinish-nudge"), "1:2");

  // The same turn seen again: nothing is decided twice.
  await idleOnce(h, "thr_e1", 2);
  await h.wd.reconcile();
  assert.equal(sendsTo(h, "thr_e1").length, 1);
  assert.equal(statusOf(h, row.id), "running");

  await nextTurn631(h, 3, "Готово.\n\nИтог без кода: шесть шагов проверены");
  assert.equal(statusOf(h, row.id), "done");
  assert.equal(stepOf(h, row.id, "round-problems"), undefined);
  await settleResults(h);
  const lines = sendsTo(h, "thr_coord").slice(1).map(textOf);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, CLOSED_631);
  assert.doesNotMatch(lines[0]!, /сомнителен/);
});

test("PLUG-631 §53.5 (N21): two reminders, then `done` with the doubt — whatever the snapshot", async () => {
  const unknownBase = makeBaseRepo({ mainAhead: 1 });
  const cases: [string, Parameters<typeof makeHarness>[0], string | null][] = [
    ["clean copy", { round: roundDeps(makeExecutorRepo({ commits: 0 })) }, null],
    ["dirty copy", { round: roundDeps(makeExecutorRepo({ commits: 0, dirty: true })) }, null],
    ["no snapshot", {}, null],
    ["base unknown", {
      round: {
        ...roundDeps(unknownBase.repo),
        gitResult: async () => ({ exitCode: 128, stdout: "", stderr: "fatal" }),
      },
    }, unknownBase.base],
  ];
  for (const [name, opts, base] of cases) {
    const h = makeHarness({ policyText: NO_CODE_POLICY_631, ...opts });
    const row = startBaseRound(h, { base, noCode: true, output: CUT_SHORT_631 });
    await idleOnce(h, "thr_e1", 2);
    await nextTurn631(h, 3, CUT_SHORT_631);
    assert.equal(statusOf(h, row.id), "running", name);
    await nextTurn631(h, 5, CUT_SHORT_631);
    assert.equal(statusOf(h, row.id), "done", name);
    assert.deepEqual(
      sendsTo(h, "thr_e1").map((s) => /Напоминание (\d) из 2/.exec(textOf(s))![1]), ["1", "2"], name,
    );
    assert.match(stepOf(h, row.id, "round-problems")!, /итогового отчёта нет; напоминаний исполнителю: 2$/, name);
    assert.equal(stepOf(h, row.id, "round-problems")!.match(/напоминаний исполнителю/g)!.length, 1, name);
    await settleResults(h);
    const lines = sendsTo(h, "thr_coord").map(textOf);
    assert.equal(lines.length, 2, `${name}: one «still running», one result`);
    assert.match(lines[1]!, /итогового отчёта нет; напоминаний исполнителю: 2/, name);
    assert.match(lines[1]!, CLOSED_631, name);
  }
});

test("PLUG-631 §53.5 п.3 (N22): what counts as the final marker", async () => {
  for (const report of [
    "**Итог без кода:** всё проверено",
    "**Итог без кода**: всё проверено",
    "## Итог без кода: всё проверено",
    "No-code result: all checked",
    "Проверил шесть шагов.\n\n> Итог без кода: всё хорошо, жду дальнейших задач",
    "Без коммита: какой стенд брать?",
  ]) {
    const { h, row } = startNoCode(report);
    await idleOnce(h, "thr_e1", 2);
    assert.equal(statusOf(h, row.id), "done", report);
    assert.equal(sendsTo(h, "thr_e1").length, 0, report);
    assert.equal(stepOf(h, row.id, "round-problems"), undefined, report);
  }
  for (const report of ["Скоро пришлю Итог без кода: ждите", "Итог без кода будет позже", null]) {
    const { h, row } = startNoCode(report);
    await idleOnce(h, "thr_e1", 2);
    assert.equal(statusOf(h, row.id), "running", String(report));
    assert.equal(sendsTo(h, "thr_e1").length, 1, String(report));
  }
});

test("PLUG-631 §53.5 п.4 (N23, N24): an open background tool is a wait, not a missing report", async () => {
  const background = ev(3, "item/started", T0 + 5, { item: { type: "backgroundTask", id: "bg_1" } });
  const { h, row } = startNoCode(CUT_SHORT_631);
  h.eventLog.get("thr_e1")!.push(background);
  await idleOnce(h, "thr_e1", 3);
  await h.wd.reconcile();
  assert.equal(statusOf(h, row.id), "running");
  assert.equal(h.sends.length, 0);
  // Closed without a new turn: the ordinary pass takes it up.
  h.eventLog.get("thr_e1")!.push(
    ev(4, "item/completed", T0 + 50, { item: { type: "backgroundTask", id: "bg_1" } }),
  );
  await h.wd.reconcile();
  assert.equal(statusOf(h, row.id), "running");
  assert.equal(sendsTo(h, "thr_e1").length, 1);

  // A forgotten server does not hold a finished report.
  const done = startNoCode("Итог без кода: сервер поднят");
  done.h.eventLog.get("thr_e1")!.push(background);
  await idleOnce(done.h, "thr_e1", 3);
  assert.equal(statusOf(done.h, done.row.id), "done");
});

test("PLUG-631 §53.5 п.4: an unreadable journal decides nothing, an unreadable answer is the old path", async () => {
  let journalDown = true;
  const { h, row } = startNoCode(CUT_SHORT_631, {
    // The background check alone reads 100 untyped events.
    eventsListFail: (a) => journalDown && a.threadId === "thr_e1" && a.limit === "100" && a.order === "desc" && !a.types,
  });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(statusOf(h, row.id), "running");
  assert.equal(h.sends.length, 0);
  journalDown = false;
  await h.wd.reconcile();
  assert.equal(sendsTo(h, "thr_e1").length, 1);

  const mute = startNoCode(CUT_SHORT_631);
  mute.h.threads.output = async () => { throw new Error("output failed (test)"); };
  await idleOnce(mute.h, "thr_e1", 2);
  assert.equal(statusOf(mute.h, mute.row.id), "done");
  assert.equal(sendsTo(mute.h, "thr_e1").length, 0);
});

test("PLUG-631 §53.5 п.1 (N25, N26): reviewers, researchers, architects, code and older rounds keep the old path", async () => {
  for (const level of ["review", "research", "architect"]) {
    const { h, row } = startNoCode(
      level === "review" ? '{"verdict":"OK","blockers":0}' : CUT_SHORT_631, {}, level,
    );
    await idleOnce(h, "thr_e1", 2);
    assert.equal(statusOf(h, row.id), "done", level);
    assert.equal(sendsTo(h, "thr_e1").length, 0, level);
  }
  const code = makeHarness({
    policyText: NO_CODE_POLICY_631, round: roundDeps(makeExecutorRepo({ commits: 1 })),
  });
  const codeRow = startBaseRound(code, { output: CUT_SHORT_631 });
  await idleOnce(code, "thr_e1", 2);
  assert.equal(statusOf(code, codeRow.id), "done");

  // Started before the epoch: its instructions never named the marker.
  const old = startNoCode(CUT_SHORT_631);
  old.h.db.prepare("UPDATE delegations SET created_at = ? WHERE id = ?").run(T0 - 1, old.row.id);
  await idleOnce(old.h, "thr_e1", 2);
  assert.equal(statusOf(old.h, old.row.id), "done");
  const noEpoch = startNoCode(CUT_SHORT_631);
  noEpoch.h.store.metaSet("step_guard_since", "soon");
  await idleOnce(noEpoch.h, "thr_e1", 2);
  assert.equal(statusOf(noEpoch.h, noEpoch.row.id), "done");
});

test("PLUG-631 §53.5 п.1 (N25 б): a remote no-code round has no such brake", async () => {
  const repo = makeExecutorRepo({ commits: 0 });
  const anchor = git(repo, ["rev-parse", "HEAD"]);
  const host = fakeRemotePullHost({ headSha: anchor });
  const { h, row } = startNoCode(CUT_SHORT_631, {
    workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("plug631-remote-")),
    resolveRepoRoot: async () => repo,
  });
  h.store.allocateRemoteEpoch({
    taskKey: row.task_key, delegationId: row.id, hostId: "host_w", nodeId: "node_w",
    baseSha: anchor, workspacePath: "/remote/work", bootId: "boot-test",
  });
  await idleOnce(h, "thr_e1", 2);
  assert.equal(statusOf(h, row.id), "done");
  assert.equal(sendsTo(h, "thr_e1").length, 0);
});

test("PLUG-631 §53.5 п.4: a tip without the base is refused before the report is looked at", async () => {
  const { repo, base } = makeBaseRepo({ mainAhead: 1 });
  const h = makeHarness({ policyText: POLICY_608, round: roundDeps(repo), dispatchThreadId: "thr_e2" });
  const row = startBaseRound(h, { base, noCode: true, output: CUT_SHORT_631 });
  await idleOnce(h, "thr_e1", 2);
  assert.notEqual(statusOf(h, row.id), "running");
  assert.equal(h.store.get(row.id)!.result_sha, null);
  assert.equal(sendsTo(h, "thr_e1").length, 0, "no reminder about the report");
});

test("PLUG-631 §53.5: a revived round's accepted report drops the earlier doubt", async () => {
  const { h, row } = startNoCode(CUT_SHORT_631);
  await idleOnce(h, "thr_e1", 2);
  await nextTurn631(h, 3, CUT_SHORT_631);
  await nextTurn631(h, 5, CUT_SHORT_631);
  assert.ok(stepOf(h, row.id, "round-problems"));
  h.eventLog.get("thr_e1")!.push(ev(7, "turn/started", T0 + 5000));
  h.threadDtos.set("thr_e1", dto("thr_e1", "active"));
  await h.wd.onThreadEvents({ thread: dto("thr_e1"), sequence: 7 });
  assert.equal(statusOf(h, row.id), "running");
  h.outputs.set("thr_e1", "Итог без кода: доделал");
  h.eventLog.get("thr_e1")!.push(ev(8, "turn/completed", T0 + 5100, { status: "completed" }));
  h.threadDtos.set("thr_e1", dto("thr_e1", "idle"));
  await idleOnce(h, "thr_e1", 8);
  assert.equal(statusOf(h, row.id), "done");
  assert.equal(stepOf(h, row.id, "round-problems"), undefined);
});

test("PLUG-631 §53.6 (N16): BB carried the report — exactly one closing line, no body", async () => {
  const report = "Итог без кода: шесть шагов\nподробности отчёта";
  const { h, row } = startNoCode(report);
  h.eventLog.set("thr_coord", [childNotice(11, T0 + 20, "thr_e1")]);
  await idleOnce(h, "thr_e1", 2);
  await settleResults(h);
  await h.wd.reconcile();
  h.setNow(h.getNow() + 600_000);
  await h.wd.reconcile();
  const lines = sendsTo(h, "thr_coord").map(textOf);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\[orchestrator\] PLUG-1 \(simple, тред thr_e1\): done, /);
  assert.match(lines[0]!, CLOSED_631);
  assert.doesNotMatch(lines[0]!, /\n|шесть шагов|подробности/);
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
});

test("PLUG-631 §53.6 (N17): no BB notice — the line with the body; a failed send is retried once", async () => {
  const { h, row } = startNoCode("Итог без кода: шесть шагов", { sendFails: 1 });
  await idleOnce(h, "thr_e1", 2);
  await settleResults(h);
  assert.equal(h.store.get(row.id)!.result_notice, null, "the failed send leaves the row pending");
  await h.wd.reconcile();
  await h.wd.reconcile();
  const lines = sendsTo(h, "thr_coord").map(textOf);
  assert.equal(lines.length, 1);
  const [head, body] = lines[0]!.split("\n");
  assert.match(head!, CLOSED_631);
  assert.equal(body, "Итог без кода: шесть шагов");
  assert.equal(h.store.get(row.id)!.result_notice, "plugin");
});

test("PLUG-631 §53.6 (N17): a restart before and after the send still gives one line", async () => {
  const { h } = startNoCode("Итог без кода: шесть шагов");
  h.eventLog.set("thr_coord", [childNotice(11, T0 + 20, "thr_e1")]);
  await idleOnce(h, "thr_e1", 2);
  await h.wd.reconcile();
  const restart = () => {
    const again = makeHarness({ policyText: NO_CODE_POLICY_631, db: h.db });
    for (const [id, thread] of h.threadDtos) again.threadDtos.set(id, thread);
    for (const [id, log] of h.eventLog) again.eventLog.set(id, log);
    for (const [id, text] of h.outputs) again.outputs.set(id, text);
    again.setNow(h.getNow() + 121_000);
    return again;
  };
  const before = restart();
  await before.wd.reconcile();
  assert.equal(sendsTo(before, "thr_coord").length, 1);
  const after = restart();
  await after.wd.reconcile();
  assert.equal(sendsTo(after, "thr_coord").length, 0);
});

test("PLUG-631 §53.6 п.5 (N18): code, review, research and a cancelled step keep `bb`", async () => {
  for (const [level, noCode] of [["simple", false], ["review", true], ["research", true]] as const) {
    const h = makeHarness({ policyText: NO_CODE_POLICY_631 });
    const row = startBaseRound(h, { level, noCode, output: 'Отчёт\n{"verdict":"OK","blockers":0}' });
    h.eventLog.set("thr_coord", [childNotice(11, T0 + 20, "thr_e1")]);
    await idleOnce(h, "thr_e1", 2);
    await settleResults(h);
    assert.equal(statusOf(h, row.id), "done", level);
    assert.equal(h.store.get(row.id)!.result_notice, "bb", level);
    assert.equal(sendsTo(h, "thr_coord").length, 0, level);
  }
  const { h, row } = startNoCode(CUT_SHORT_631);
  h.eventLog.get("thr_e1")!.push(ev(3, "system/thread/interrupted", T0 + 20, { reason: "manual-stop" }));
  h.eventLog.set("thr_coord", [childNotice(11, T0 + 30, "thr_e1", "child-interrupted")]);
  await idleOnce(h, "thr_e1", 3);
  await settleResults(h);
  assert.equal(statusOf(h, row.id), "cancelled");
  assert.equal(sendsTo(h, "thr_coord").filter((s) => CLOSED_631.test(textOf(s))).length, 0);
});

test("PLUG-631 §53.6: the English catalog", async () => {
  const { h } = startNoCode("still working, waiting for a timer", { t: createT("en") });
  await idleOnce(h, "thr_e1", 2);
  assert.match(textOf(sendsTo(h, "thr_e1")[0]!), /“No-code result:”.*“No commit:”.*Reminder 1 of 2/);
  await nextTurn631(h, 3, "No-code result: done");
  await settleResults(h);
  assert.match(textOf(sendsTo(h, "thr_coord").at(-1)!), /closed for good.*The next step is yours\./);
});

// ── PLUG-623 §55.5 (R1–R8, R10–R11): rejected turn after clean turn ─────

const POLICY_623 = parsePolicy(
  JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["simple"], autoFallback: false } },
    routes: { simple: { preset: "simple", provider: "codex", quotaGroup: "codex" } },
  }),
).policy!;

const desc = (...events: WatchdogThreadEvent[]): WatchdogThreadEvent[] =>
  [...events].sort((a, b) => b.seq - a.seq);

const cleanTurn623 = (at = T0, seqStart = 1): WatchdogThreadEvent[] => [
  ev(seqStart, "turn/started", at),
  ev(seqStart + 1, "turn/completed", at + 10, { status: "completed" }),
];

const rejection623 = (
  seqStart: number,
  at: number,
  opts: {
    requestId?: string;
    reason?: string;
    message?: string;
    detail?: string;
    sysCode?: string;
    sysAt?: number;
  } = {},
): WatchdogThreadEvent[] => [
  ev(seqStart, "client/turn/requested", at, {
    ...(opts.requestId !== undefined ? { requestId: opts.requestId } : {}),
  }),
  ev(seqStart + 1, "client/turn/rejected", at, {
    ...(opts.requestId !== undefined ? { requestId: opts.requestId } : {}),
    reason: opts.reason ?? "rejected",
    message: opts.message ?? "send failed",
  }),
  ev(seqStart + 2, "system/error", opts.sysAt ?? at, {
    code: opts.sysCode ?? "thread_command_failed",
    message: "Thread command failed",
    detail: opts.detail ?? opts.message ?? "send failed",
  }),
];

test("PLUG-623 §55.5 (R1): rejection with provider/error after system/error yields rate-limit error", () => {
  const at = T0 + 100;
  const verdict = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, at, { requestId: "req-1", message: "provider refused" }),
      ev(6, "provider/error", at, { errorInfo: { category: "rate-limit" } }),
    ),
  );
  assert.deepEqual(verdict, {
    text: "provider refused",
    at,
    category: "rate-limit",
  });
});

test("PLUG-623 §55.5 (R2): rejection with provider/error before client/turn/rejected yields same error", () => {
  const at = T0 + 100;
  const verdict = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ev(3, "provider/error", at, { errorInfo: { category: "rate-limit" } }),
      ...rejection623(4, at, { requestId: "req-1", message: "provider refused" }),
    ),
  );
  assert.deepEqual(verdict, {
    text: "provider refused",
    at,
    category: "rate-limit",
  });
});

test("PLUG-623 §55.5 (R3): rejection without provider/error category uses text, detail diff, or reason fallback", () => {
  const at = T0 + 100;
  // (a) non-quota reason, quota word in message, detail equals message -> not doubled, no category
  const vSame = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, at, {
        requestId: "req-1",
        reason: "provider_error",
        message: "weekly usage quota has been exhausted",
        detail: "weekly usage quota has been exhausted",
      }),
    ),
  );
  assert.deepEqual(vSame, {
    text: "weekly usage quota has been exhausted",
    at,
  });
  assert.equal("category" in vSame, false);
  assert.equal(
    isCoordinatorQuotaError("text" in vSame ? vSame.text : null, "category" in vSame ? vSame.category : null, "codex", POLICY_623),
    true,
  );

  // (a) detail differs -> appended with ": "
  const vDiff = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, at, {
        requestId: "req-1",
        reason: "provider_error",
        message: "weekly usage quota has been exhausted",
        detail: "reset pending",
      }),
    ),
  );
  assert.deepEqual(vDiff, {
    text: "weekly usage quota has been exhausted: reset pending",
    at,
  });
  assert.equal("category" in vDiff, false);

  // (b) reason: "rate_limited" and "rate-limit", non-quota text -> category: "rate-limit"
  for (const reason of ["rate_limited", "rate-limit"] as const) {
    const vReason = turnTailVerdict(
      desc(
        ...cleanTurn623(T0, 1),
        ...rejection623(3, at, {
          requestId: "req-1",
          reason,
          message: "command refused",
        }),
      ),
    );
    assert.deepEqual(vReason, {
      text: "command refused",
      at,
      category: "rate-limit",
    });
    assert.equal(
      isCoordinatorQuotaError("text" in vReason ? vReason.text : null, "category" in vReason ? vReason.category : null, "codex", POLICY_623),
      true,
    );
  }

  // (c) provider/error without errorInfo.category still falls back to reason
  const vNoCat = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, at, {
        requestId: "req-1",
        reason: "rate_limited",
        message: "command refused",
      }),
      ev(6, "provider/error", at, { message: "upstream refused" }),
    ),
  );
  assert.deepEqual(vNoCat, {
    text: "command refused",
    at,
    category: "rate-limit",
  });

  // Empty message and detail -> placeholder "client/turn/rejected"
  const vEmpty = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, at, {
        requestId: "req-1",
        reason: "other",
        message: "",
        detail: "",
      }),
    ),
  );
  assert.deepEqual(vEmpty, { text: "client/turn/rejected", at });
});

test("PLUG-623 §55.5 (R4): bare provider/error with rate-limit after clean turn stays clean completed", () => {
  const verdict = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ev(3, "provider/error", T0 + 20, { errorInfo: { category: "rate-limit" } }),
    ),
  );
  assert.deepEqual(verdict, {
    clean: true,
    completed: true,
    interrupted: false,
    at: T0 + 10,
  });
});

test("PLUG-623 §55.5 (R5): client/turn/rejected without matching newer thread_command_failed stays clean completed", () => {
  const expected = {
    clean: true,
    completed: true,
    interrupted: false,
    at: T0 + 10,
  };
  // Without system/error
  assert.deepEqual(
    turnTailVerdict(
      desc(
        ...cleanTurn623(T0, 1),
        ev(3, "client/turn/requested", T0 + 20, { requestId: "req-1" }),
        ev(4, "client/turn/rejected", T0 + 20, { requestId: "req-1", message: "late" }),
      ),
    ),
    expected,
  );
  // system/error older than rejected in journal order (even with equal createdAt)
  assert.deepEqual(
    turnTailVerdict(
      desc(
        ...cleanTurn623(T0, 1),
        ev(3, "system/error", T0 + 20, { code: "thread_command_failed", detail: "old" }),
        ev(4, "client/turn/rejected", T0 + 20, { requestId: "req-1", message: "late" }),
      ),
    ),
    expected,
  );
  // system/error with another code
  assert.deepEqual(
    turnTailVerdict(
      desc(
        ...cleanTurn623(T0, 1),
        ...rejection623(3, T0 + 20, { requestId: "req-1", sysCode: "other_error" }),
      ),
    ),
    expected,
  );
});

test("PLUG-623 §55.5 (R6): rejection superseded by a later clean turn returns clean completed with new at", () => {
  const verdict = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, T0 + 20, { requestId: "req-1", reason: "rate_limited" }),
      ...cleanTurn623(T0 + 50, 6),
    ),
  );
  assert.deepEqual(verdict, {
    clean: true,
    completed: true,
    interrupted: false,
    at: T0 + 60,
  });
});

test("PLUG-623 §55.5 (R7): newer client/turn/requested is in flight unless rejected", () => {
  const firstAt = T0 + 20;
  // (a) no outcome yet -> completed: false (no at)
  const vInFlight = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, firstAt, { requestId: "req-1", message: "first refusal" }),
      ev(6, "client/turn/requested", firstAt + 5, { requestId: "req-2" }),
    ),
  );
  assert.deepEqual(vInFlight, { clean: true, completed: false, interrupted: false });

  // (a) newer rejected only for a foreign requestId (without system/error) -> still in flight
  const vForeignRejected = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, firstAt, { requestId: "req-1", message: "first refusal" }),
      ev(6, "client/turn/requested", firstAt + 5, { requestId: "req-2" }),
      ev(7, "client/turn/rejected", firstAt + 6, { requestId: "req-3", message: "foreign" }),
    ),
  );
  assert.deepEqual(vForeignRejected, { clean: true, completed: false, interrupted: false });

  // (b) rejected with same requestId (without system/error) -> first refusal wins
  const vSameRejected = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, firstAt, { requestId: "req-1", message: "first refusal" }),
      ev(6, "client/turn/requested", firstAt + 5, { requestId: "req-2" }),
      ev(7, "client/turn/rejected", firstAt + 6, { requestId: "req-2", message: "retry rejected" }),
    ),
  );
  assert.deepEqual(vSameRejected, { text: "first refusal", at: firstAt });

  // (c) empty requestId rejected by any newer client/turn/rejected (without system/error) -> first refusal wins
  const vEmptyRejected = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, firstAt, { requestId: "req-1", message: "first refusal" }),
      ev(6, "client/turn/requested", firstAt + 5, {}),
      ev(7, "client/turn/rejected", firstAt + 6, { requestId: "req-3", message: "any reject" }),
    ),
  );
  assert.deepEqual(vEmptyRejected, { text: "first refusal", at: firstAt });
});

test("PLUG-623 §55.5 (R8): two consecutive paired rejections return the newest verdict", () => {
  const verdict = turnTailVerdict(
    desc(
      ...cleanTurn623(T0, 1),
      ...rejection623(3, T0 + 20, { requestId: "req-1", message: "older refusal" }),
      ...rejection623(6, T0 + 40, { requestId: "req-2", message: "newer refusal" }),
    ),
  );
  assert.deepEqual(verdict, { text: "newer refusal", at: T0 + 40 });
});

test("PLUG-623 §55.5 (R10): executor rejection inside or past turn_started_at is errored, never done", async () => {
  // Case 1: clean turn inside turn_started_at + rejection after it
  const h1 = makeHarness();
  const row1 = h1.insertActive({ threadId: "thr_demo_exec", route: "simple" });
  h1.store.setTurnStarted(row1.id, T0);
  h1.threadDtos.set("thr_demo_exec", dto("thr_demo_exec", "idle"));
  h1.eventLog.set("thr_demo_exec", [
    ...cleanTurn623(T0, 1),
    ...rejection623(3, T0 + 20, { requestId: "req-1", message: "rejected turn" }),
  ]);
  await h1.wd.onThreadIdle(dto("thr_demo_exec", "idle"));
  assert.notEqual(h1.store.get(row1.id)!.status, "done");
  assert.equal(h1.store.get(row1.id)!.status, "running");
  assert.equal(h1.sends.filter((s) => s.threadId === "thr_demo_exec").length, 1);

  // Case 2: previous clean turn older than turn_started_at boundary
  const h2 = makeHarness();
  const row2 = h2.insertActive({ threadId: "thr_demo_exec", route: "simple" });
  h2.store.setTurnStarted(row2.id, T0 + 15);
  h2.threadDtos.set("thr_demo_exec", dto("thr_demo_exec", "idle"));
  h2.eventLog.set("thr_demo_exec", [
    ...cleanTurn623(T0, 1),
    ...rejection623(3, T0 + 20, { requestId: "req-1", message: "rejected turn" }),
  ]);
  await h2.wd.onThreadIdle(dto("thr_demo_exec", "idle"));
  assert.notEqual(h2.store.get(row2.id)!.status, "done");
  assert.equal(h2.store.get(row2.id)!.status, "running");
  assert.equal(h2.sends.filter((s) => s.threadId === "thr_demo_exec").length, 1);
});

test("PLUG-623 §55.5 (R11): executor idle quota via category after stream read vs non-quota resume", async () => {
  // Subcase 1: provider/error with rate-limit arrives after stream read (order: "asc")
  const h1 = makeHarness();
  const row1 = h1.insertActive({
    threadId: "thr_demo_exec",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h1.store.setTurnStarted(row1.id, T0);
  h1.threadDtos.set("thr_demo_exec", dto("thr_demo_exec", "idle"));
  h1.eventLog.set("thr_demo_exec", [
    ...cleanTurn623(T0, 1),
    ...rejection623(3, T0 + 20, {
      requestId: "req-1",
      reason: "rejected",
      message: "upstream refused",
    }),
  ]);
  const origList = h1.threads.events.list;
  let injected = false;
  h1.threads.events.list = async (args) => {
    if (args.order === "desc" && !injected) {
      injected = true;
      h1.eventLog.get("thr_demo_exec")!.push(
        ev(6, "provider/error", T0 + 20, { errorInfo: { category: "rate-limit" } }),
      );
    }
    return origList(args);
  };
  await h1.wd.onThreadIdle(dto("thr_demo_exec", "idle"));
  assert.equal(injected, true);
  assert.equal(h1.store.get(row1.id)!.status, "quota");
  assert.ok(h1.store.heldGroups(h1.getNow()).has("strict"));
  assert.equal(h1.sends.filter((s) => s.threadId === "thr_demo_exec").length, 0);

  // Subcase 2: no category and non-quota reason -> resume sent once
  const h2 = makeHarness();
  const row2 = h2.insertActive({
    threadId: "thr_demo_exec",
    level: "strict",
    route: "strict",
    preset: "strict",
    provider: "acp-devin",
  });
  h2.store.setTurnStarted(row2.id, T0);
  h2.threadDtos.set("thr_demo_exec", dto("thr_demo_exec", "idle"));
  h2.eventLog.set("thr_demo_exec", [
    ...cleanTurn623(T0, 1),
    ...rejection623(3, T0 + 20, {
      requestId: "req-1",
      reason: "other",
      message: "upstream refused",
    }),
  ]);
  await h2.wd.onThreadIdle(dto("thr_demo_exec", "idle"));
  assert.equal(h2.store.get(row2.id)!.status, "running");
  assert.equal(h2.sends.filter((s) => s.threadId === "thr_demo_exec").length, 1);
});

// ── §56.6 п.2 (PLUG-579): watchdog local & remote spec-round own-code ──

function makeSpecOriginRepos(targetBranch = "main") {
  const root = makeTempDir("wd-579-");
  const origin = join(root, "origin.git");
  const maint = join(root, "maint");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", targetBranch, origin]);
  execFileSync("git", ["clone", "-q", origin, maint]);
  git(maint, ["config", "user.name", "Maint"]);
  git(maint, ["config", "user.email", "maint@example.invalid"]);
  mkdirSync(join(maint, "docs/specs"), { recursive: true });
  mkdirSync(join(maint, "src"), { recursive: true });
  writeFileSync(join(maint, "docs/specs/demo.md"), "# v0\n");
  writeFileSync(join(maint, "src/base.ts"), "export const b = 1;\n");
  git(maint, ["add", "."]);
  git(maint, ["commit", "-qm", "init"]);
  git(maint, ["push", "-q", "origin", targetBranch]);

  execFileSync("git", ["clone", "-q", origin, work]);
  git(work, ["config", "user.name", "Writer"]);
  git(work, ["config", "user.email", "writer@example.invalid"]);

  const advanceTarget = (rel: string, content: string, msg: string) => {
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    if (dir) mkdirSync(join(maint, dir), { recursive: true });
    writeFileSync(join(maint, rel), content);
    git(maint, ["add", "."]);
    git(maint, ["commit", "-qm", msg]);
    git(maint, ["push", "-q", "origin", targetBranch]);
    return git(maint, ["rev-parse", "HEAD"]);
  };
  return { root, origin, maint, work, targetBranch, advanceTarget };
}

test("PLUG-579 (§56.6 п.2, R1, R2, R7, R16, R26, R30): evaluateIdle local spec round with merged target, writer code, env.mergeBaseBranch, cmd fetch & fallback, target.branch priority", async () => {
  const SPEC_POLICY_579 = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    firstResponseSeconds: 30,
    maxRunSeconds: 300,
    levels: {
      spec: { role: "spec", chain: ["simple", "simple-alt"], autoFallback: true },
      simple: { chain: ["simple"], autoFallback: false },
    },
    routes: {
      simple: { preset: "simple", provider: "acp-opencode" },
      "simple-alt": { preset: "simple-alt", provider: "agy" },
    },
  });

  // R1 + R26 (fetch via deps.cmd with timeoutMs: 30_000 & GIT_TERMINAL_PROMPT=0):
  {
    const f = makeSpecOriginRepos("main");
    git(f.work, ["checkout", "-qb", "demo-1-r1"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# v1\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r1"]);
    const prevBase = git(f.work, ["rev-parse", "HEAD"]);
    const targetTip = f.advanceTarget("src/main-added.ts", "export const m = 1;\n", "main code");
    git(f.work, ["fetch", "-q", "origin"]);
    git(f.work, ["merge", "-q", "--no-edit", "origin/main"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# v2\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r2 docs"]);
    const head = git(f.work, ["rev-parse", "HEAD"]);

    const cmdCalls: Array<{ file: string; args: string[]; opts: any }> = [];
    const infos: string[] = [];
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      round: roundDeps(f.work),
      deps: {
        cmd: {
          run: async (file, args, opts) => {
            cmdCalls.push({ file, args, opts });
            const res = spawnSync(file, args, { encoding: "utf8", env: { ...process.env, ...opts?.env } });
            return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
          },
        },
        log: { info: (m) => infos.push(m), warn: () => {} },
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_spec",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_spec", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_spec", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", "R1 must complete as done");
    assert.equal(fresh.result_sha, head, "R1 must record result_sha");
    assert.equal(cmdCalls.length, 1, "R26 fetch must go via deps.cmd once");
    assert.equal(cmdCalls[0]!.file, "git");
    assert.deepEqual(cmdCalls[0]!.args, [
      "-C",
      f.work,
      "fetch",
      "--no-tags",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
    assert.equal(cmdCalls[0]!.opts?.timeoutMs, 30_000);
    assert.equal(cmdCalls[0]!.opts?.env?.GIT_TERMINAL_PROMPT, "0");
    assert.ok(
      infos.some((m) => m.includes(`orchestrator: spec round #${row.id}: 1 code paths came from origin/main @${targetTip.slice(0, 7)}`)),
      `expected info log, got: ${infos.join(" | ")}`,
    );
  }

  // R7 + R26 fallback (without deps.cmd -> fetch runs via deps.round.gitResult):
  {
    const f = makeSpecOriginRepos("main");
    git(f.work, ["checkout", "-qb", "demo-1-r7"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# v1\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r1"]);
    const prevBase = git(f.work, ["rev-parse", "HEAD"]);
    f.advanceTarget("src/main-only.ts", "export const m = 1;\n", "main code");
    git(f.work, ["fetch", "-q", "origin"]);
    git(f.work, ["merge", "-q", "--no-edit", "origin/main"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# v2\n");
    writeFileSync(join(f.work, "src/writer-only.ts"), "export const w = 1;\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r2 with writer code"]);

    const baseRound = roundDeps(f.work);
    const gitResultCalls: string[][] = [];
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      round: {
        ...baseRound,
        gitResult: async (repo, args) => {
          gitResultCalls.push(args);
          return baseRound.gitResult(repo, args);
        },
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_spec",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_spec", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_spec", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "failed", "R7 must fail");
    assert.equal(fresh.result_sha, null);
    assert.equal(h.store.delegationsByTask("DEMO-1").length, 1, "no autoFallback reissue");
    assert.match(fresh.setup_errors ?? "", /spec-code-violation/);
    assert.match(fresh.setup_errors ?? "", /src\/writer-only\.ts/);
    assert.doesNotMatch(fresh.setup_errors ?? "", /src\/main-only\.ts/);
    assert.ok(
      gitResultCalls.some((a) => a[0] === "fetch" && a.includes("+refs/heads/main:refs/remotes/origin/main")),
      "without deps.cmd, fetch must fall back to deps.round.gitResult",
    );
  }

  // R2: fresh copy from new origin/main with previous base S merged in, docs only -> done
  {
    const f = makeSpecOriginRepos("main");
    git(f.work, ["checkout", "-qb", "prev-round"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# r1\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r1"]);
    const prevBase = git(f.work, ["rev-parse", "HEAD"]);
    f.advanceTarget("src/main-r2.ts", "export const r2 = 1;\n", "main r2");
    git(f.work, ["fetch", "-q", "origin"]);
    git(f.work, ["checkout", "-qb", "demo-1-r2", "origin/main"]);
    git(f.work, ["merge", "-q", "--no-edit", prevBase]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# r2\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r2 docs"]);
    const head = git(f.work, ["rev-parse", "HEAD"]);

    const h = makeHarness({ policyText: SPEC_POLICY_579, round: roundDeps(f.work) });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_spec",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_spec", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_spec", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done");
    assert.equal(fresh.result_sha, head);
  }

  // R16: env.mergeBaseBranch pointing to writer's branch must NOT forgive writer's code
  {
    const f = makeSpecOriginRepos("main");
    git(f.work, ["checkout", "-qb", "writer-branch"]);
    writeFileSync(join(f.work, "src/sneaky.ts"), "export const s = 1;\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "sneaky code"]);
    git(f.work, ["push", "-q", "origin", "writer-branch"]);
    git(f.work, ["fetch", "-q", "origin"]);

    const baseRound = roundDeps(f.work);
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      round: {
        ...baseRound,
        environment: async () => ({
          id: "env_w",
          path: f.work,
          branchName: "writer-branch",
          mergeBaseBranch: "writer-branch",
        }),
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_spec",
      level: "spec",
      route: "simple",
    });
    h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_spec", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_spec", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "failed", "R16 env.mergeBaseBranch must not forgive code");
    assert.match(fresh.setup_errors ?? "", /spec-code-violation/);
    assert.match(fresh.setup_errors ?? "", /src\/sneaky\.ts/);
  }

  // R30: project target.branch ("dev") outranks project mergeBaseBranch ("other")
  {
    const f = makeSpecOriginRepos("dev");
    git(f.work, ["checkout", "-qb", "demo-1-dev"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# dev r1\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r1"]);
    const prevBase = git(f.work, ["rev-parse", "HEAD"]);
    f.advanceTarget("src/dev-code.ts", "export const d = 1;\n", "dev code");
    git(f.work, ["fetch", "-q", "origin"]);
    git(f.work, ["merge", "-q", "--no-edit", "origin/dev"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# dev r2\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r2"]);
    const head = git(f.work, ["rev-parse", "HEAD"]);

    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      round: roundDeps(f.work),
      deps: {
        resolveProject: () => ({ target: { action: "pr", branch: "dev" }, mergeBaseBranch: "other" } as never),
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_spec",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.threadDtos.set("thr_spec", dto("thr_spec", "idle"));
    h.threadDtos.set("thr_coord", dto("thr_coord", "idle"));
    h.eventLog.set("thr_spec", [
      ev(1, "turn/started", T0),
      ev(2, "turn/completed", T0 + 10, { status: "completed" }),
    ]);
    await idleOnce(h, "thr_spec", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", "R30 target.branch=dev must take precedence over mergeBaseBranch");
    assert.equal(fresh.result_sha, head);
  }
});

test("PLUG-579 (§56.6 п.2): all 3 remote pullRemoteDelegationIntoQuarantine calls in watchdog pass targetBranch and log", async () => {
  const SPEC_POLICY_579 = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    firstResponseSeconds: 30,
    maxRunSeconds: 300,
    levels: {
      spec: { role: "spec", chain: ["simple"], autoFallback: false },
      simple: { chain: ["simple"], autoFallback: false },
    },
    routes: { simple: { preset: "simple", provider: "acp-opencode" } },
  });

  // Build primary repo with non-main targetBranch "dev" and a bundle merging origin/dev + docs edit.
  const makeRemoteDevRepo = () => {
    const f = makeSpecOriginRepos("dev");
    git(f.work, ["checkout", "-qb", "prev"]);
    writeFileSync(join(f.work, "docs/specs/demo.md"), "# r1\n");
    git(f.work, ["add", "."]);
    git(f.work, ["commit", "-qm", "r1"]);
    const prevBase = git(f.work, ["rev-parse", "HEAD"]);
    const devTip = f.advanceTarget("src/dev-remote.ts", "export const d = 1;\n", "dev code");
    git(f.work, ["fetch", "-q", "origin"]);
    // Build worker branch in a separate clone so primary repo doesn't already have the merge commit
    const worker = join(f.root, "worker");
    execFileSync("git", ["clone", "-q", f.work, worker]);
    git(worker, ["config", "user.name", "Worker"]);
    git(worker, ["config", "user.email", "worker@example.invalid"]);
    git(worker, ["checkout", "-qb", "bb/demo-1-d1/a1", prevBase]);
    git(worker, ["fetch", "-q", f.origin, "+refs/heads/dev:refs/remotes/origin/dev"]);
    git(worker, ["merge", "-q", "--no-edit", "origin/dev"]);
    writeFileSync(join(worker, "docs/specs/demo.md"), "# r2 remote\n");
    git(worker, ["add", "."]);
    git(worker, ["commit", "-qm", "r2 remote docs"]);
    const headSha = git(worker, ["rev-parse", "HEAD"]);
    const bundle = makeBundle(worker, prevBase);
    return { repo: f.work, prevBase, headSha, devTip, bundle };
  };

  // Call site 1: evaluateIdle final remote pull (unpinned spec round)
  {
    const { repo, prevBase, headSha, devTip, bundle } = makeRemoteDevRepo();
    const host = fakeRemotePullHost({ headSha, bundle });
    const infos: string[] = [];
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("rem-579-1-")),
      resolveRepoRoot: async () => repo,
      deps: {
        resolveProject: () => ({ target: { action: "pr", branch: "dev" }, mergeBaseBranch: "other" } as never),
        log: { info: (m) => infos.push(m), warn: () => {} },
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_e1",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.store.allocateRemoteEpoch({
      taskKey: "DEMO-1",
      delegationId: row.id,
      hostId: "host_w",
      nodeId: "node_w",
      baseSha: prevBase,
      workspacePath: "/remote/work",
      bootId: "boot-test",
    });
    h.outputs.set("thr_e1", "done");
    idleRemoteFinalEvents(h, "thr_e1");
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", "call site 1 (evaluateIdle) must reconcile against targetBranch=dev");
    assert.equal(fresh.result_sha, headSha);
    assert.ok(infos.some((m) => m.includes(`origin/dev @${devTip.slice(0, 7)}`)), "call site 1 logs via deps.log");
  }

  // Call site 2: finalizeRemoteRolePackRound (pinned spec round)
  {
    const { repo, prevBase, headSha, devTip, bundle } = makeRemoteDevRepo();
    const host = fakeRemotePullHost({ headSha, bundle });
    const infos: string[] = [];
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("rem-579-2-")),
      resolveRepoRoot: async () => repo,
      rolePackGate: { env: gateEnv() },
      deps: {
        resolveProject: () => ({ target: { action: "pr", branch: "dev" }, mergeBaseBranch: "other" } as never),
        log: { info: (m) => infos.push(m), warn: () => {} },
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_e1",
      level: "spec",
      route: "simple",
    });
    h.store.allocateRemoteEpoch({
      taskKey: "DEMO-1",
      delegationId: row.id,
      hostId: "host_w",
      nodeId: "node_w",
      baseSha: prevBase,
      workspacePath: "/remote/work",
      bootId: "boot-test",
    });
    // Use git: "worktree" so the role-pack path gate itself allows the merged dev code while the spec check exercises targetBranch/log.
    await pinRolePack(h, row.id, { extends: "executor", git: "worktree" }, prevBase);
    h.outputs.set("thr_e1", "done pinned");
    idleRemoteFinalEvents(h, "thr_e1");
    await idleOnce(h, "thr_e1", 2);
    const fresh = h.store.get(row.id)!;
    assert.equal(fresh.status, "done", "call site 2 (finalizeRemoteRolePackRound) must reconcile against targetBranch=dev");
    assert.equal(fresh.result_sha, headSha);
    assert.ok(infos.some((m) => m.includes(`origin/dev @${devTip.slice(0, 7)}`)), "call site 2 logs via deps.log");
  }

  // Call site 3: startRemoteCheckpoints (background checkpoint loop)
  {
    const { repo, prevBase, headSha, devTip, bundle } = makeRemoteDevRepo();
    const host = fakeRemotePullHost({ headSha, bundle });
    const infos: string[] = [];
    const h = makeHarness({
      policyText: SPEC_POLICY_579,
      workerPoolHealth: fakeWorkerPool(host.client, makeTempDir("rem-579-3-")),
      resolveRepoRoot: async () => repo,
      deps: {
        resolveProject: () => ({ target: { action: "pr", branch: "dev" }, mergeBaseBranch: "other" } as never),
        log: { info: (m) => infos.push(m), warn: () => {} },
        remoteCheckpointIntervalMs: 20,
        allowUnclampedCheckpointIntervalForTest: true,
      },
    });
    const row = h.insertActive({
      taskKey: "DEMO-1",
      threadId: "thr_e1",
      level: "spec",
      route: "simple",
    });
    h.store.setAttach(row.id, withContinueBase(null, prevBase));
    h.db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(prevBase, row.id);
    h.store.allocateRemoteEpoch({
      taskKey: "DEMO-1",
      delegationId: row.id,
      hostId: "host_w",
      nodeId: "node_w",
      baseSha: prevBase,
      workspacePath: "/remote/work",
      bootId: "boot-test",
    });
    h.wd.startRemoteCheckpoints(h.store.get(row.id)!);
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      !infos.some((m) => m.includes(`origin/dev @${devTip.slice(0, 7)}`))
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    await h.wd.stopAllRemoteCheckpoints();
    assert.ok(
      infos.some((m) => m.includes(`origin/dev @${devTip.slice(0, 7)}`)),
      "call site 3 (startRemoteCheckpoints) must pass targetBranch=dev and deps.log",
    );
    assert.equal(h.store.getRemoteEpoch("DEMO-1")?.last_pulled_sha, headSha);
  }
});

// ── PLUG-639 §55.7 (R1–R16): errored executor journal tail before failed ──

type ErroredEntry639 = "thread.failed" | "turn.failed" | "thread.error";
const ERRORED_ENTRIES_639: readonly ErroredEntry639[] = [
  "thread.failed",
  "turn.failed",
  "thread.error",
];

const POLICY_FALLBACK_639 = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_divbb", "proj_1_bb", "proj-off"],
  firstResponseSeconds: 30,
  maxRunSeconds: 300,
  levels: {
    auto: { chain: ["r1", "r2", "r3"], autoFallback: true },
  },
  routes: {
    r1: { preset: "simple", provider: "acp-opencode", quotaGroup: "grp-a" },
    r2: { preset: "simple-alt", provider: "agy", quotaGroup: "grp-a" },
    r3: { preset: "strict", provider: "acp-devin", quotaGroup: "grp-b" },
  },
});

const failedTurn639 = (
  text = "boom",
  at = T0,
  seqStart = 1,
): WatchdogThreadEvent[] => [
  ev(seqStart, "turn/started", at),
  ev(seqStart + 1, "turn/completed", at + 10, {
    status: "failed",
    error: { message: text },
  }),
];

function setup639(
  initialEvents: WatchdogThreadEvent[],
  opts: {
    policyText?: string;
    level?: string;
    route?: string;
    preset?: string;
    provider?: string;
    onSleep?: (ms: number, log: WatchdogThreadEvent[]) => void;
    eventsListFail?: NonNullable<Parameters<typeof makeHarness>[0]>["eventsListFail"];
  } = {},
) {
  const sleeps: number[] = [];
  const h = makeHarness({
    policyText: opts.policyText,
    eventsListFail: opts.eventsListFail,
    deps: {
      sleep: async (ms) => {
        sleeps.push(ms);
        opts.onSleep?.(ms, h.eventLog.get("thr_demo_exec")!);
      },
    },
  });
  const row = h.insertActive({
    threadId: "thr_demo_exec",
    level: opts.level ?? "strict",
    route: opts.route ?? "strict",
    preset: opts.preset ?? "strict",
    provider: opts.provider ?? "acp-devin",
  });
  h.store.setTurnStarted(row.id, T0);
  h.threadDtos.set("thr_demo_exec", dto("thr_demo_exec", "error"));
  h.eventLog.set("thr_demo_exec", [...initialEvents]);
  return { h, row, sleeps };
}

async function runEntry639(
  h: ReturnType<typeof makeHarness>,
  entry: ErroredEntry639,
  opts: { error?: string | null; category?: string | null } = {},
) {
  if (entry === "thread.failed") {
    await h.wd.onThreadFailed(
      dto("thr_demo_exec", "error"),
      opts.error === undefined ? "provider blew up" : opts.error,
    );
  } else if (entry === "turn.failed") {
    await h.wd.onTurnFailed({
      threadId: "thr_demo_exec",
      errorInfo:
        opts.category !== undefined ? { category: opts.category } : null,
    });
  } else {
    await h.wd.reconcile();
  }
}

test("PLUG-639 §55.7 (R1): clean turn + rejection + late provider/error rate-limit yields quota after one 1s wait", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639(
      [
        ...cleanTurn623(T0, 1),
        ...rejection623(3, T0 + 20, {
          requestId: "req-1",
          reason: "rejected",
          message: "upstream refused",
        }),
      ],
      {
        onSleep: (_ms, log) => {
          log.push(
            ev(6, "provider/error", T0 + 25, {
              errorInfo: { category: "rate-limit" },
            }),
          );
        },
      },
    );
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "quota", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
    const hold = h.store.listHolds(h.getNow()).find((x) => x.quota_group === "strict");
    assert.equal(hold?.reason, `${entry}: rate-limit — upstream refused`, entry);
  }
});

test("PLUG-639 §55.7 (R2): errored turn + late provider/error text 429 without category yields quota after one 1s wait", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639(failedTurn639("boom", T0, 1), {
      onSleep: (_ms, log) => {
        log.push(ev(3, "provider/error", T0 + 20, { message: "429" }));
      },
    });
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "quota", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
    const hold = h.store.listHolds(h.getNow()).find((x) => x.quota_group === "strict");
    assert.equal(hold?.reason, `${entry}: 429`, entry);
  }
});

test("PLUG-639 §55.7 (R3): errored turn + late provider/error rate-limit yields quota after one 1s wait", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639(failedTurn639("boom", T0, 1), {
      onSleep: (_ms, log) => {
        log.push(
          ev(3, "provider/error", T0 + 20, {
            message: "limit reached",
            errorInfo: { category: "rate-limit" },
          }),
        );
      },
    });
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "quota", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
    const hold = h.store.listHolds(h.getNow()).find((x) => x.quota_group === "strict");
    assert.equal(hold?.reason, `${entry}: rate-limit — limit reached`, entry);
  }
});

test("PLUG-639 §55.7 (R4): rejection reason rate_limited/rate-limit without provider/error yields quota with 0 waits", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    for (const reason of ["rate_limited", "rate-limit"] as const) {
      for (const variant of ["after-clean-turn", "no-turn-completed"] as const) {
        const events =
          variant === "after-clean-turn"
            ? [
                ...cleanTurn623(T0, 1),
                ...rejection623(3, T0 + 20, {
                  requestId: "req-1",
                  reason,
                  message: "upstream refused",
                }),
              ]
            : [
                ev(1, "turn/started", T0),
                ...rejection623(2, T0 + 20, {
                  requestId: "req-1",
                  reason,
                  message: "upstream refused",
                }),
              ];
        const { h, row, sleeps } = setup639(events);
        await runEntry639(h, entry);
        assert.deepEqual(sleeps, [], `${entry}/${reason}/${variant}`);
        assert.equal(h.store.get(row.id)!.status, "quota", `${entry}/${reason}/${variant}`);
        assert.ok(
          h.store.heldGroups(h.getNow()).has("strict"),
          `${entry}/${reason}/${variant}`,
        );
        const hold = h.store.listHolds(h.getNow()).find((x) => x.quota_group === "strict");
        assert.equal(
          hold?.reason,
          `${entry}: rate-limit — upstream refused`,
          `${entry}/${reason}/${variant}`,
        );
      }
    }
  }
});

test("PLUG-639 §55.7 (R5): clean turn + non-quota rejection with no late provider/error yields failed after one 1s wait", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639([
      ...cleanTurn623(T0, 1),
      ...rejection623(3, T0 + 20, {
        requestId: "req-1",
        reason: "rejected",
        message: "upstream refused",
      }),
    ]);
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "failed", entry);
    assert.equal(h.store.heldGroups(h.getNow()).size, 0, entry);
  }
});

test("PLUG-639 §55.7 (R6): existing provider/error boom yields failed with 0 waits", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639([
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 10, { message: "boom" }),
    ]);
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [], entry);
    assert.equal(h.store.get(row.id)!.status, "failed", entry);
  }
});

test("PLUG-639 §55.7 (R7): retrying rate-limit provider/error before and after clean turn/completed yields failed with 0 waits", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639([
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 5, {
        willRetry: true,
        errorInfo: { category: "rate-limit" },
      }),
      ev(3, "turn/completed", T0 + 10, { status: "completed" }),
      ev(4, "provider/error", T0 + 15, {
        willRetry: true,
        errorInfo: { category: "rate-limit" },
      }),
    ]);
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [], entry);
    assert.equal(h.store.get(row.id)!.status, "failed", entry);
    assert.equal(h.store.heldGroups(h.getNow()).size, 0, entry);
  }
});

test("PLUG-639 §55.7 (R8): errored turn + late turn/started keeps running after one 1s wait (seq check + createdAt fallback)", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    // Monotonic seq newer even with the same createdAt.
    const { h, row, sleeps } = setup639(failedTurn639("boom", T0, 1), {
      onSleep: (_ms, log) => {
        log.push(ev(3, "turn/started", T0 + 10));
      },
    });
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "running", entry);
  }

  // Fallback to createdAt when synthetic events have no finite seq.
  const synthEvents: WatchdogThreadEvent[] = [
    { seq: Number.NaN, type: "turn/started", createdAt: T0, data: {} },
    {
      seq: Number.NaN,
      type: "turn/completed",
      createdAt: T0 + 10,
      data: { status: "failed", error: { message: "boom" } },
    },
  ];
  const { h, row, sleeps } = setup639([], {
    onSleep: () => {
      synthEvents.push({
        seq: Number.NaN,
        type: "turn/started",
        createdAt: T0 + 20,
        data: {},
      });
    },
  });
  h.threads.events.list = async (args) =>
    args.order === "desc" ? [...synthEvents].reverse() : [];
  await runEntry639(h, "thread.failed");
  assert.deepEqual(sleeps, [1000]);
  assert.equal(h.store.get(row.id)!.status, "running");
});

test("PLUG-639 §55.7 (R9): errored turn + late provider/error rate-limit with failing second read stays running then reconcile marks quota", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    let descCalls = 0;
    let failSecondDesc = true;
    const { h, row, sleeps } = setup639(failedTurn639("boom", T0, 1), {
      eventsListFail: (args) => {
        if (args.order === "desc") {
          descCalls++;
          if (failSecondDesc && descCalls === 2) return true;
        }
        return false;
      },
      onSleep: (_ms, log) => {
        log.push(
          ev(3, "provider/error", T0 + 20, {
            errorInfo: { category: "rate-limit" },
          }),
        );
      },
    });
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "running", entry);

    failSecondDesc = false;
    await h.wd.reconcile();
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "quota", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
  }
});

test("PLUG-639 §55.7 (R10): errored turn model not found yields stalled (unavailable) with 0 waits", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639(failedTurn639("model not found", T0, 1));
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [], entry);
    assert.equal(h.store.get(row.id)!.status, "stalled", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
  }
});

test("PLUG-639 §55.7 (R11): already failed row upgrades to quota on thread.failed and turn.failed with 0 waits", async () => {
  for (const entry of ["thread.failed", "turn.failed"] as const) {
    const { h, row, sleeps } = setup639([
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 10, {
        message: "upstream refused",
        errorInfo: { category: "rate-limit" },
      }),
    ]);
    h.store.setOutcomeStatus(row.id, "failed", T0 + 15);
    h.store.advanceLastSeq(row.id, 2);
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [], entry);
    assert.equal(h.store.get(row.id)!.status, "quota", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("strict"), entry);
  }
});

test("PLUG-639 §55.7 (R12): reconcile after restart with last_seq past provider/error 429 yields quota with 0 waits", async () => {
  const { h, row, sleeps } = setup639([
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 10, { message: "429" }),
  ]);
  h.store.advanceLastSeq(row.id, 2);
  await runEntry639(h, "thread.error");
  assert.deepEqual(sleeps, []);
  assert.equal(h.store.get(row.id)!.status, "quota");
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
});

test("PLUG-639 §55.7 (R13): turn.failed with category auth and errored turn boom yields failed with 0 waits", async () => {
  const { h, row, sleeps } = setup639(failedTurn639("boom", T0, 1));
  await runEntry639(h, "turn.failed", { category: "auth" });
  assert.deepEqual(sleeps, []);
  assert.equal(h.store.get(row.id)!.status, "failed");
});

test("PLUG-639 §55.7 (R14): thread.failed with non-quota text when journal has provider/error 429 yields quota with 0 waits", async () => {
  const { h, row, sleeps } = setup639([
    ev(1, "turn/started", T0),
    ev(2, "provider/error", T0 + 10, { message: "429" }),
  ]);
  h.store.advanceLastSeq(row.id, 2);
  await runEntry639(h, "thread.failed", { error: "provider blew up" });
  assert.deepEqual(sleeps, []);
  assert.equal(h.store.get(row.id)!.status, "quota");
  assert.ok(h.store.heldGroups(h.getNow()).has("strict"));
});

test("PLUG-639 §55.7 (R15): thread.failed with non-quota text and empty journal yields failed with 0 waits", async () => {
  const { h, row, sleeps } = setup639([]);
  await runEntry639(h, "thread.failed", { error: "provider blew up" });
  assert.deepEqual(sleeps, []);
  assert.equal(h.store.get(row.id)!.status, "failed");
});

test("PLUG-639 §55.7 (R16): autoFallback skips same quota group after late provider/error rate-limit", async () => {
  for (const entry of ERRORED_ENTRIES_639) {
    const { h, row, sleeps } = setup639(
      [
        ...cleanTurn623(T0, 1),
        ...rejection623(3, T0 + 20, {
          requestId: "req-1",
          reason: "rejected",
          message: "upstream refused",
        }),
      ],
      {
        policyText: POLICY_FALLBACK_639,
        level: "auto",
        route: "r1",
        preset: "simple",
        provider: "acp-opencode",
        onSleep: (_ms, log) => {
          log.push(
            ev(6, "provider/error", T0 + 25, {
              errorInfo: { category: "rate-limit" },
            }),
          );
        },
      },
    );
    await runEntry639(h, entry);
    assert.deepEqual(sleeps, [1000], entry);
    assert.equal(h.store.get(row.id)!.status, "reissued", entry);
    assert.ok(h.store.heldGroups(h.getNow()).has("grp-a"), entry);
    const active = h.store.listActive();
    assert.equal(active.length, 1, entry);
    assert.equal(active[0]!.route, "r3", entry);
  }
});

test("PLUG-639 §55.7: erroredThreadCause pure edge cases (clean completed window, textless rejection, pattern fallback)", () => {
  // Error older than clean turn/completed is outside the window.
  const oldErr = erroredThreadCause(
    desc(
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 5, { errorInfo: { category: "rate-limit" } }),
      ev(3, "turn/completed", T0 + 10, { status: "completed" }),
    ),
    T0,
    ["429", "rate limit"],
  );
  assert.equal(oldErr.quota, undefined);
  assert.equal(oldErr.waitForProviderError, false);

  // Textless paired rejection with rate_limited keeps placeholder so decideErroredThread omits refusal.
  const textless = erroredThreadCause(
    desc(
      ev(1, "turn/started", T0),
      ev(2, "client/turn/rejected", T0 + 10, { reason: "rate_limited" }),
      ev(3, "system/error", T0 + 11, { code: "thread_command_failed" }),
    ),
    T0,
    ["429"],
  );
  assert.deepEqual(textless.quota, {
    category: "rate-limit",
    text: "client/turn/rejected",
    at: T0 + 10,
  });

  // Errored turn/completed widens the window to the full tail for categorized quota errors.
  const erroredCompleted = erroredThreadCause(
    desc(
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 5, {
        message: "upstream refused",
        errorInfo: { category: "rate-limit" },
      }),
      ev(3, "turn/completed", T0 + 10, { status: "failed", error: { message: "boom" } }),
    ),
    T0,
    ["429"],
  );
  assert.deepEqual(erroredCompleted.quota, {
    category: "rate-limit",
    text: "upstream refused",
    at: T0 + 5,
  });
  assert.equal(erroredCompleted.waitForProviderError, false);

  // Newer uncategorized system/error must not shadow a rate-limit provider/error category.
  const uncategorizedNewer = erroredThreadCause(
    desc(
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 5, {
        message: "limit reached",
        errorInfo: { category: "rate-limit" },
      }),
      ev(3, "system/error", T0 + 10, { message: "boom" }),
    ),
    T0,
    ["429"],
  );
  assert.deepEqual(uncategorizedNewer.quota, {
    category: "rate-limit",
    text: "limit reached",
    at: T0 + 5,
  });

  // Mid-turn provider/error '429' followed by item/completed without turn/completed is ignored
  // by step 4 text matching, unavailableTexts, and fallbackError (§16.1 / §55.7 п.3 пп.4).
  const midTurnNoise = erroredThreadCause(
    desc(
      ev(1, "turn/started", T0),
      ev(2, "provider/error", T0 + 5, { message: "429" }),
      ev(3, "item/completed", T0 + 10, { item: { type: "agentMessage" } }),
    ),
    T0,
    ["429"],
  );
  assert.equal(midTurnNoise.quota, undefined);
  assert.deepEqual(midTurnNoise.unavailableTexts, []);
  assert.equal(midTurnNoise.fallbackError, undefined);
  assert.equal(midTurnNoise.waitForProviderError, false);
});

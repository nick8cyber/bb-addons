/**
 * Acceptance & unit tests for PLUG-510 (orchestrator §39, ADR-0068):
 * first-class `orchestrator_tell` / `bb orchestrator tell` peer channel
 * between local root `architect` and `orchestrator` roles, lazy coordinator
 * auto-creation, and all 4 `originPluginId === "orchestrator"` safeguards.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { createPlugin } from "../server.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { OrchestratorError } from "../src/errors.js";
import {
  coordinatorCreateLocks,
  runOrchestratorTell,
  validateTellMessage,
  type CoordinatorPresetData,
  type TellDeps,
  type TellSpawnArgs,
  type TellThreadDto,
} from "../src/tell.js";
import {
  decideRole,
  handleMessageDispatch,
  isAutoCoordinatorTitle,
  ROLES,
} from "../src/roles.js";
import {
  buildAgentConfiguration,
  COORDINATOR_TOOLS,
  effectiveRoleId,
  migratePluginThreadRoles,
  type ExecutorProbes,
} from "../src/agent-config.js";
import {
  isOwnerTurnRequest,
  isVisibleRootDto,
  type KeepAliveThreadDto,
} from "../src/keepalive.js";
import { EVENT_KINDS } from "../src/events.js";
import { createT } from "../src/i18n/index.js";
import { EMPTY_POLICY_MESSAGE } from "../src/policy.js";
import type { BbCli } from "../src/bb-cli.js";

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

interface TellHarness {
  store: DelegationStore;
  threads: Map<string, TellThreadDto>;
  options: Map<string, { model?: string; reasoningLevel?: string }>;
  sends: Array<{
    threadId: string;
    mode?: string;
    text: string;
  }>;
  spawns: TellSpawnArgs[];
  defaultOptionsReads: string[];
  presetReads: Array<{ projectId: string; presetName: string }>;
  metaUpdates: Array<{ threadId: string; pluginId?: string; set?: Record<string, unknown> }>;
  coordinatorActions: string[];
  deps: TellDeps;
  addThread(id: string, partial?: Partial<TellThreadDto>): TellThreadDto;
}

function makeHarness(opts: {
  lang?: "ru" | "en";
  wakeOnSend?: (threadId: string, threads: Map<string, TellThreadDto>) => void;
  spawnDelayMs?: number;
  onSpawn?: (args: TellSpawnArgs, id: string, store: DelegationStore) => void;
  sendResponse?: unknown;
  rawPolicy?: string;
  rawProjectConfigs?: string;
  resolveCoordinatorPreset?: (
    projectId: string,
    presetName: string,
  ) => Promise<CoordinatorPresetData | null | undefined>;
  primaryHostId?: () => Promise<string | null | undefined>;
} = {}): TellHarness {
  const store = makeStore();
  const threads = new Map<string, TellThreadDto>();
  const options = new Map<string, { model?: string; reasoningLevel?: string }>();
  const sends: TellHarness["sends"] = [];
  const spawns: TellHarness["spawns"] = [];
  const defaultOptionsReads: string[] = [];
  const presetReads: TellHarness["presetReads"] = [];
  const metaUpdates: TellHarness["metaUpdates"] = [];
  const coordinatorActions: string[] = [];
  let spawnSeq = 0;

  const addThread = (id: string, partial: Partial<TellThreadDto> = {}): TellThreadDto => {
    const dto: TellThreadDto = {
      id,
      projectId: "proj-a",
      status: "idle",
      queuedMessageCount: 0,
      archivedAt: null,
      deletedAt: null,
      visibility: "visible",
      parentThreadId: null,
      sourceThreadId: null,
      originPluginId: null,
      providerId: "prov-alpha",
      ...partial,
    };
    threads.set(id, dto);
    return dto;
  };

  const deps: TellDeps = {
    store,
    t: createT(opts.lang ?? "ru"),
    now: () => 1_700_000_000_000,
    sleep: async () => {},
    onCoordinatorAction: (tid) => coordinatorActions.push(tid),
    coordinatorCreateLocks: new Map(),
    readPolicySettings: () => ({
      rawPolicy: opts.rawPolicy ?? "",
      rawProjectConfigs: opts.rawProjectConfigs ?? "",
    }),
    ...(opts.resolveCoordinatorPreset
      ? {
          resolveCoordinatorPreset: async (projectId, presetName) => {
            presetReads.push({ projectId, presetName });
            return opts.resolveCoordinatorPreset!(projectId, presetName);
          },
        }
      : {}),
    ...(opts.primaryHostId ? { primaryHostId: opts.primaryHostId } : {}),
    threads: {
      get: async ({ threadId }) => {
        const dto = threads.get(threadId);
        if (!dto) throw new Error(`thread not found: ${threadId}`);
        return { ...dto };
      },
      send: async (args) => {
        sends.push({
          threadId: args.threadId,
          mode: args.mode,
          text: args.input[0]?.text ?? "",
        });
        if (opts.wakeOnSend) {
          opts.wakeOnSend(args.threadId, threads);
        } else {
          const dto = threads.get(args.threadId);
          if (dto) dto.status = "active";
        }
        return opts.sendResponse ?? { ok: true, delivery: "sent" };
      },
      spawn: async (args) => {
        if (!args.environment) {
          throw new Error("HTTP 400: environment is required");
        }
        spawns.push({ ...args });
        if (opts.spawnDelayMs) {
          await new Promise((r) => setTimeout(r, opts.spawnDelayMs));
        }
        const id = `t-coord-auto-${++spawnSeq}`;
        addThread(id, {
          projectId: args.projectId,
          status: "active",
          visibility: args.visibility ?? "visible",
          originPluginId: "orchestrator",
          providerId: args.providerId ?? null,
        });
        opts.onSpawn?.(args, id, store);
        return { id };
      },
      defaultExecutionOptions: async ({ threadId }) => {
        defaultOptionsReads.push(threadId);
        return options.get(threadId) ?? null;
      },
      updatePluginMetadata: async (args) => {
        metaUpdates.push(args);
        return {};
      },
    },
  };

  return {
    store,
    threads,
    options,
    sends,
    spawns,
    defaultOptionsReads,
    presetReads,
    metaUpdates,
    coordinatorActions,
    deps,
    addThread,
  };
}

const noopCli: BbCli = {
  run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
};

test("PLUG-510 (P1) orchestrator_tell enforces RBAC, project isolation and rejects empty/single-char/dash messages", async () => {
  const h = makeHarness();
  h.addThread("t-arch", { projectId: "proj-a" });
  h.addThread("t-coord", { projectId: "proj-a" });
  h.addThread("t-other-proj", { projectId: "proj-b" });
  h.addThread("t-archived", { projectId: "proj-a", archivedAt: 12345 });
  h.addThread("t-deleted", { projectId: "proj-a", deletedAt: 12345 });
  h.addThread("t-hidden", { projectId: "proj-a", visibility: "hidden" });
  h.addThread("t-child", { projectId: "proj-a", parentThreadId: "t-coord" });
  h.addThread("t-no-proj", { projectId: "" });

  h.store.setThreadRole("t-arch", "architect", "owner");
  h.store.setThreadRole("t-coord", "orchestrator", "owner");
  h.store.setThreadRole("t-other-proj", "orchestrator", "owner");
  h.store.setThreadRole("t-archived", "orchestrator", "owner");
  h.store.setThreadRole("t-deleted", "orchestrator", "owner");
  h.store.setThreadRole("t-hidden", "orchestrator", "owner");
  h.store.setThreadRole("t-child", "orchestrator", "owner");
  h.store.setThreadRole("t-no-proj", "architect", "owner");

  // 1. validateTellMessage rejects empty, whitespace, single-char, "-" and "--"
  for (const bad of ["", "   ", "\n\t  ", "a", "-", "--", "  -  ", " -- "]) {
    assert.throws(
      () => validateTellMessage(bad),
      (e: unknown) => e instanceof OrchestratorError && e.code === "invalid-message",
      `expected invalid-message for ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(validateTellMessage("  ok  "), "ok");

  // 2. Missing callerThreadId -> caller-unknown
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "", targetRole: "orchestrator", message: "Ship plan" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "caller-unknown",
  );

  // 3. Disallowed roles -> permission-denied
  for (const role of [
    "executor",
    "auditor",
    "release-auditor",
    "researcher",
    "helper",
    "none",
  ] as const) {
    const id = `t-role-${role}`;
    h.addThread(id, { projectId: "proj-a" });
    h.store.setThreadRole(id, role, "owner");
    await assert.rejects(
      runOrchestratorTell(
        { callerThreadId: id, targetRole: "orchestrator", message: "Hello peer" },
        h.deps,
      ),
      (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
      `role ${role} must be refused`,
    );
  }

  // Thread with no thread_roles row -> permission-denied
  h.addThread("t-norole", { projectId: "proj-a" });
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-norole", targetRole: "orchestrator", message: "Hello peer" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
  );

  // Delegated --level architect (source = "delegate") -> permission-denied
  h.addThread("t-arch-deleg", { projectId: "proj-a" });
  h.store.setThreadRole("t-arch-deleg", "architect", "delegate");
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-arch-deleg", targetRole: "orchestrator", message: "Hello peer" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
  );

  // Thread present in delegations table -> permission-denied
  h.addThread("t-in-del", { projectId: "proj-a" });
  h.store.setThreadRole("t-in-del", "architect", "owner");
  const del = h.store.insert({
    taskKey: "T-1",
    projectId: "proj-a",
    coordinatorThreadId: "t-coord",
    level: "architect",
    route: "r1",
    preset: "p1",
    provider: "prov-alpha",
    now: 1,
  });
  h.store.setThreadInfo(del.id, "t-in-del");
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-in-del", targetRole: "orchestrator", message: "Hello peer" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
  );

  // Thread present in helpers table -> permission-denied
  h.addThread("t-in-help", { projectId: "proj-a" });
  h.store.setThreadRole("t-in-help", "orchestrator", "owner");
  const helperRow = h.store.insertHelperChecked(
    {
      callerThreadId: "t-coord",
      coordinatorThreadId: "t-coord",
      projectId: "proj-a",
      preset: "p1",
    },
    { perCaller: 3 },
  );
  h.store.setHelperThread(helperRow.id, "t-in-help");
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-in-help", targetRole: "architect", message: "Hello peer" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
  );

  // 4. Empty caller projectId -> project-unknown
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-no-proj", targetRole: "orchestrator", message: "Hello peer" },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "project-unknown",
  );

  // 5. Self-target -> self-target
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-arch",
        targetRole: "architect",
        targetThreadId: "t-arch",
        message: "Self note",
      },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "self-target",
  );

  // 6. Cross-project explicit target -> project-mismatch
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-arch",
        targetRole: "orchestrator",
        targetThreadId: "t-other-proj",
        message: "Cross project",
      },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "project-mismatch",
  );

  // 7. Non-live explicit targets -> target-not-live
  for (const tid of ["t-missing", "t-archived", "t-deleted", "t-hidden", "t-child"]) {
    await assert.rejects(
      runOrchestratorTell(
        {
          callerThreadId: "t-arch",
          targetRole: "orchestrator",
          targetThreadId: tid,
          message: "Ping target",
        },
        h.deps,
      ),
      (e: unknown) => e instanceof OrchestratorError && e.code === "target-not-live",
      `expected target-not-live for ${tid}`,
    );
  }

  // 8. Role mismatch explicit target -> role-mismatch
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-coord",
        targetRole: "orchestrator",
        targetThreadId: "t-arch",
        message: "Wrong role",
      },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "role-mismatch",
  );
  // Delegated target row also fails role-mismatch
  h.addThread("t-coord-deleg", { projectId: "proj-a" });
  h.store.setThreadRole("t-coord-deleg", "orchestrator", "delegate");
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-arch",
        targetRole: "orchestrator",
        targetThreadId: "t-coord-deleg",
        message: "Delegated target",
      },
      h.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "role-mismatch",
  );

  // 9. CLI bare "-" and invalid flags through full createPlugin host
  const tmp = makeTempDir("orch-tell-p1-");
  const prevBbThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const pluginThreads = new Map<string, TellThreadDto>([
      [
        "t-arch",
        {
          id: "t-arch",
          projectId: "proj-a",
          status: "idle",
          queuedMessageCount: 0,
          archivedAt: null,
          deletedAt: null,
          visibility: "visible",
          parentThreadId: null,
          sourceThreadId: null,
          originPluginId: null,
          providerId: "prov-alpha",
        },
      ],
    ]);
    const host = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: tmp,
      settings: { language: "ru" },
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => {
            const dto = pluginThreads.get(threadId);
            if (!dto) throw new Error("not found");
            return { ...dto };
          },
          send: async () => ({ ok: true, delivery: "sent" }),
          updatePluginMetadata: async () => ({}),
        },
      },
    });
    await createPlugin(host.bb, { bbCli: noopCli });
    await host.harness.callRpc("setThreadRole", {
      threadId: "t-arch",
      role: "architect",
    });

    // Bare positional "-" -> invalid-args
    const bareDash = await host.harness.runCli(["tell", "orchestrator", "-", "--json"], {
      threadId: "t-arch",
    });
    assert.notEqual(bareDash.exitCode, 0);
    assert.equal(JSON.parse(bareDash.stdout).error.code, "invalid-args");

    // --message - -> invalid-message
    const flagDash = await host.harness.runCli(
      ["tell", "orchestrator", "--message", "-", "--json"],
      { threadId: "t-arch" },
    );
    assert.notEqual(flagDash.exitCode, 0);
    assert.equal(JSON.parse(flagDash.stdout).error.code, "invalid-message");

    // Both --message and --message-file -> invalid-args
    const bothFlags = await host.harness.runCli(
      [
        "tell",
        "orchestrator",
        "--message",
        "hello",
        "--message-file",
        "-",
        "--json",
      ],
      { threadId: "t-arch" },
    );
    assert.notEqual(bothFlags.exitCode, 0);
    assert.equal(JSON.parse(bothFlags.stdout).error.code, "invalid-args");

    // --message-file - with empty stdin -> invalid-message (never hangs)
    const emptyStdin = await host.harness.runCli(
      ["tell", "orchestrator", "--message-file", "-", "--json"],
      { threadId: "t-arch" },
    );
    assert.notEqual(emptyStdin.exitCode, 0);
    assert.equal(JSON.parse(emptyStdin.stdout).error.code, "invalid-message");
  } finally {
    if (prevBbThread !== undefined) process.env.BB_THREAD_ID = prevBbThread;
    else delete process.env.BB_THREAD_ID;
  }
});

test("PLUG-510 (P2) delivers to live project peer with queue-if-active, verifies wake and fails with tell-wake-failed if thread stays idle", async () => {
  const h = makeHarness();
  h.addThread("t-arch", { projectId: "proj-a" });
  h.addThread("t-coord-archived", { projectId: "proj-a", archivedAt: 100 });
  h.addThread("t-coord-other", { projectId: "proj-b" });
  h.addThread("t-coord-1", { projectId: "proj-a", status: "idle" });
  h.addThread("t-coord-2", { projectId: "proj-a", status: "idle" });

  h.store.setThreadRole("t-arch", "architect", "owner");
  h.store.setThreadRole("t-coord-archived", "orchestrator", "owner");
  h.store.setThreadRole("t-coord-other", "orchestrator", "owner");
  h.store.setThreadRole("t-coord-1", "orchestrator", "owner");
  h.store.setThreadRole("t-coord-2", "orchestrator", "owner");
  // Priority: last_owner_thread_id points to t-coord-1
  h.store.metaSet("last_owner_thread_id", "t-coord-1");

  // 1. architect -> orchestrator (skips archived/other-project, picks last_owner_thread_id)
  const res1 = await runOrchestratorTell(
    {
      callerThreadId: "t-arch",
      targetRole: "orchestrator",
      message: "  Approve spec and start wave 1  ",
    },
    h.deps,
  );
  assert.deepEqual(res1, {
    ok: true,
    targetThreadId: "t-coord-1",
    targetRole: "orchestrator",
    created: false,
    status: "active",
  });
  assert.equal(h.spawns.length, 0);
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0]!.threadId, "t-coord-1");
  assert.equal(h.sends[0]!.mode, "queue-if-active");
  assert.equal(
    h.sends[0]!.text,
    "[orchestrator:tell from=@thread:t-arch role=architect]\n\nApprove spec and start wave 1",
  );
  assert.deepEqual(h.coordinatorActions, []);

  // Verify orchestrator.tell event recorded and present in EVENT_KINDS
  assert.ok((EVENT_KINDS as readonly string[]).includes("orchestrator.tell"));
  const evs = h.store.listEvents("orchestrator.tell");
  assert.equal(evs.length, 1);
  assert.deepEqual(JSON.parse(evs[0]!.payload), {
    version: 1,
    event: "orchestrator.tell",
    at: 1_700_000_000_000,
    fromThreadId: "t-arch",
    fromRole: "architect",
    targetThreadId: "t-coord-1",
    targetRole: "orchestrator",
    projectId: "proj-a",
    created: false,
    status: "active",
  });

  // 2. orchestrator -> architect (queuedMessageCount > 0 on active/starting or queued target)
  const hBack = makeHarness({
    wakeOnSend: (tid, map) => {
      const dto = map.get(tid);
      if (dto) {
        dto.status = "starting";
        dto.queuedMessageCount = 1;
      }
    },
    sendResponse: { ok: true, delivery: "queued" },
  });
  hBack.addThread("t-arch", { projectId: "proj-a", status: "idle" });
  hBack.addThread("t-coord", { projectId: "proj-a", status: "active" });
  hBack.store.setThreadRole("t-arch", "architect", "owner");
  hBack.store.setThreadRole("t-coord", "orchestrator", "owner");

  const resBack = await runOrchestratorTell(
    {
      callerThreadId: "t-coord",
      targetRole: "architect",
      message: "Need design check for wave 2",
    },
    hBack.deps,
  );
  assert.deepEqual(resBack, {
    ok: true,
    targetThreadId: "t-arch",
    targetRole: "architect",
    created: false,
    status: "starting",
  });
  assert.equal(
    hBack.sends[0]!.text,
    "[orchestrator:tell from=@thread:t-coord role=orchestrator]\n\nNeed design check for wave 2",
  );
  // Coordinator calling tell triggers watchdog.markCoordinatorAction
  assert.deepEqual(hBack.coordinatorActions, ["t-coord"]);

  // 3. Target stays idle with queuedMessageCount === 0 -> tell-wake-failed
  const hFail = makeHarness({
    wakeOnSend: () => {
      // simulate swallowed message: thread stays idle with queuedMessageCount = 0
    },
  });
  hFail.addThread("t-arch", { projectId: "proj-a" });
  hFail.addThread("t-coord", { projectId: "proj-a", status: "idle", queuedMessageCount: 0 });
  hFail.store.setThreadRole("t-arch", "architect", "owner");
  hFail.store.setThreadRole("t-coord", "orchestrator", "owner");

  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-arch",
        targetRole: "orchestrator",
        message: "Wake up please",
      },
      hFail.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "tell-wake-failed",
  );
  assert.equal(hFail.store.listEvents("orchestrator.tell").length, 0);

  // 4. End-to-end MCP tool + CLI (--message, --message-file <path>, --message-file -)
  const tmp = makeTempDir("orch-tell-p2-");
  const msgPath = join(tmp, "msg.txt");
  await writeFile(msgPath, "Deliver via file flag\n", "utf8");
  const hostThreads = new Map<string, TellThreadDto>([
    [
      "t-arch",
      {
        id: "t-arch",
        projectId: "proj-a",
        status: "idle",
        queuedMessageCount: 0,
        archivedAt: null,
        deletedAt: null,
        visibility: "visible",
        parentThreadId: null,
        sourceThreadId: null,
        originPluginId: null,
        providerId: "prov-alpha",
      },
    ],
    [
      "t-coord",
      {
        id: "t-coord",
        projectId: "proj-a",
        status: "idle",
        queuedMessageCount: 0,
        archivedAt: null,
        deletedAt: null,
        visibility: "visible",
        parentThreadId: null,
        sourceThreadId: null,
        originPluginId: null,
        providerId: "prov-alpha",
      },
    ],
  ]);
  const hostSends: Array<{ threadId: string; mode?: string; text: string }> = [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: tmp,
    settings: { language: "ru" },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const dto = hostThreads.get(threadId);
          if (!dto) throw new Error("not found");
          return { ...dto };
        },
        send: async (args) => {
          const first = args.input[0];
          const text = first && first.type === "text" ? first.text : "";
          hostSends.push({
            threadId: args.threadId,
            mode: args.mode,
            text,
          });
          const dto = hostThreads.get(args.threadId);
          if (dto) dto.status = "active";
          return { ok: true, delivery: "sent" };
        },
        updatePluginMetadata: async () => ({}),
      },
    },
  });
  await createPlugin(host.bb, { bbCli: noopCli });
  await host.harness.callRpc("setThreadRole", {
    threadId: "t-arch",
    role: "architect",
  });
  await host.harness.callRpc("setThreadRole", {
    threadId: "t-coord",
    role: "orchestrator",
  });

  // MCP orchestrator_tell
  const mcpRaw = await host.harness.callAgentTool(
    "orchestrator_tell",
    { targetRole: "orchestrator", message: "Start from MCP" },
    { threadId: "t-arch" },
  );
  const mcpRes = JSON.parse(String(mcpRaw));
  assert.deepEqual(mcpRes, {
    ok: true,
    targetThreadId: "t-coord",
    targetRole: "orchestrator",
    created: false,
    status: "active",
  });

  // CLI --message-file <path>
  hostThreads.get("t-coord")!.status = "idle";
  const cliFile = await host.harness.runCli(
    ["tell", "orchestrator", "--message-file", msgPath, "--json"],
    { threadId: "t-arch" },
  );
  assert.equal(cliFile.exitCode, 0, cliFile.stderr);
  assert.equal(JSON.parse(cliFile.stdout).targetThreadId, "t-coord");

  // CLI --message-file - via ctx.stdin
  hostThreads.get("t-coord")!.status = "idle";
  const cliStdin = await host.harness.runCli(
    ["tell", "orchestrator", "--message-file", "-", "--json"],
    { threadId: "t-arch", stdin: "Piped from stdin\n" } as never,
  );
  assert.equal(cliStdin.exitCode, 0, cliStdin.stderr);
  assert.equal(JSON.parse(cliStdin.stdout).ok, true);
  assert.match(hostSends.at(-1)!.text, /Piped from stdin/);
});

test("PLUG-510 (P3) lazily spawns single visible root coordinator with all 4 originPluginId safeguards and never auto-spawns architect", async () => {
  // 1. Opening and chatting with architect without calling orchestrator_tell spawns 0 coordinators
  const h = makeHarness({ lang: "ru" });
  h.addThread("t-arch", { projectId: "proj-a", providerId: "prov-alpha" });
  h.options.set("t-arch", { model: "model-alpha", reasoningLevel: "high" });
  h.store.setThreadRole("t-arch", "architect", "owner");
  const archCfg = buildAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "t-arch", parentThreadId: null, title: "Arch" },
      project: { id: "proj-a" },
    }),
    {
      injectInstructions: true,
      instructionsText: "RULE",
      probes: {
        delegationByThreadId: (id) => h.store.byThreadId(id),
        hasFreshDispatching: () => false,
        roleByThreadId: (id) => h.store.threadRole(id)?.role,
        roleSourceByThreadId: (id) => h.store.threadRole(id)?.source,
        helperByThreadId: (id) => h.store.helperByThreadId(id),
      },
    },
  );
  assert.deepEqual(archCfg.tools, ["orchestrator_tell"]);
  assert.equal(h.spawns.length, 0);

  // 2. First orchestrator_tell from architect to orchestrator lazily spawns 1 visible root coordinator
  // Simulate Trap A hook firing INSIDE threads.spawn before spawn returns!
  let hookDecidedRole: string | null = null;
  const provAlphaTrustedPolicy = JSON.stringify({
    version: 1,
    routes: { r1: { preset: "p1", provider: "prov-alpha", trust: "trusted-cloud" } },
    levels: { simple: { chain: ["r1"] } },
  });
  const hSpawn = makeHarness({
    lang: "ru",
    rawPolicy: provAlphaTrustedPolicy,
    onSpawn: (args, id, store) => {
      const hookDecision = decideRole(
        {
          threadId: id,
          status: "pending",
          originPluginId: "orchestrator",
          title: String(args.title ?? ""),
          sourceThreadId: null,
          parentThreadId: null,
          attempt: "start-turn",
          origin: "plugin",
          projectId: String(args.projectId ?? ""),
        },
        {
          threadRole: (tid) => store.threadRole(tid),
          pendingRole: () => "executor",
          activeDelegationByTaskKey: () => undefined,
          helperById: () => undefined,
        },
      );
      hookDecidedRole = hookDecision;
      if (hookDecision) store.setThreadRole(id, hookDecision, "hook");
    },
  });
  hSpawn.addThread("t-arch", { projectId: "proj-a", providerId: "prov-alpha" });
  hSpawn.options.set("t-arch", { model: "model-alpha", reasoningLevel: "high" });
  hSpawn.store.setThreadRole("t-arch", "architect", "owner");

  const spawnedRes = await runOrchestratorTell(
    {
      callerThreadId: "t-arch",
      targetRole: "orchestrator",
      message: "Kick off milestone 1",
    },
    hSpawn.deps,
  );
  assert.equal(spawnedRes.ok, true);
  assert.equal(spawnedRes.created, true);
  assert.equal(spawnedRes.targetRole, "orchestrator");
  assert.equal(spawnedRes.status, "active");
  assert.equal(hSpawn.spawns.length, 1);
  // No duplicate threads.send when created === true
  assert.equal(hSpawn.sends.length, 0);
  const spawnCall = hSpawn.spawns[0]!;
  assert.equal(spawnCall.projectId, "proj-a");
  assert.equal(spawnCall.title, "Оркестратор");
  assert.equal(spawnCall.visibility, "visible");
  assert.equal(spawnCall.providerId, "prov-alpha");
  assert.equal(spawnCall.model, "model-alpha");
  assert.equal(spawnCall.reasoningLevel, "high");
  assert.equal(spawnCall.permissionMode, "full");
  assert.equal(
    spawnCall.prompt,
    "[orchestrator:tell from=@thread:t-arch role=architect]\n\nKick off milestone 1",
  );

  // Trap A: decideRole returned "orchestrator" during spawn hook
  assert.equal(hookDecidedRole, "orchestrator");
  assert.equal(isAutoCoordinatorTitle("Оркестратор"), true);
  assert.equal(isAutoCoordinatorTitle("Orchestrator"), true);
  assert.equal(isAutoCoordinatorTitle("coordinator"), true);
  assert.equal(isAutoCoordinatorTitle("PLUG-1 · task"), false);
  // Child with same title still gets executor
  assert.equal(
    decideRole(
      {
        threadId: "t-child-same-title",
        status: "pending",
        originPluginId: "orchestrator",
        title: "Оркестратор",
        sourceThreadId: null,
        parentThreadId: "t-arch",
        attempt: "start-turn",
        origin: "plugin",
        projectId: "proj-a",
      },
      {
        threadRole: () => undefined,
        pendingRole: () => undefined,
        activeDelegationByTaskKey: () => undefined,
      },
    ),
    "executor",
  );

  // Trap C: thread_roles recorded with source="owner", metadata updated, event written
  const roleRow = hSpawn.store.threadRole(spawnedRes.targetThreadId);
  assert.equal(roleRow?.role, "orchestrator");
  assert.equal(roleRow?.source, "owner");
  assert.deepEqual(hSpawn.metaUpdates, [
    {
      threadId: spawnedRes.targetThreadId,
      pluginId: "orchestrator",
      set: { role: "orchestrator" },
    },
  ]);
  const tellEvs = hSpawn.store.listEvents("orchestrator.tell");
  assert.equal(tellEvs.length, 1);
  assert.equal(JSON.parse(tellEvs[0]!.payload).created, true);

  // Trap B: buildAgentConfiguration & effectiveRoleId keep role="orchestrator" and all 7 tools
  const rewrites: Array<[string, string]> = [];
  const probes: ExecutorProbes = {
    delegationByThreadId: (id) => hSpawn.store.byThreadId(id),
    hasFreshDispatching: () => false,
    roleByThreadId: (id) => hSpawn.store.threadRole(id)?.role,
    roleSourceByThreadId: (id) => hSpawn.store.threadRole(id)?.source,
    helperByThreadId: (id) => hSpawn.store.helperByThreadId(id),
    writeRole: (id, role) => rewrites.push([id, role]),
  };
  const spawnedCfg = buildAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: {
        id: spawnedRes.targetThreadId,
        parentThreadId: null,
        title: "Оркестратор",
      },
      origin: { pluginId: "orchestrator" },
      project: { id: "proj-a" },
    }),
    {
      injectInstructions: true,
      instructionsText: "RULE",
      probes,
    },
  );
  assert.deepEqual(spawnedCfg.tools, [...COORDINATOR_TOOLS]);
  assert.equal(spawnedCfg.tools.length, 7);
  assert.deepEqual(rewrites, []);

  // Trap B negative: child / delegated / foreign plugin still rewritten to "none"
  assert.equal(
    effectiveRoleId(
      {
        threadId: spawnedRes.targetThreadId,
        parentThreadId: "t-parent",
        title: "Оркестратор",
        originPluginId: "orchestrator",
        projectId: "proj-a",
      },
      probes,
    ),
    "none",
  );
  assert.equal(
    effectiveRoleId(
      {
        threadId: spawnedRes.targetThreadId,
        parentThreadId: null,
        title: "Оркестратор",
        originPluginId: "foreign-plugin",
        projectId: "proj-a",
      },
      probes,
    ),
    "none",
  );

  // Trap B migration: migratePluginThreadRoles does NOT reset root non-delegated orchestrator
  hSpawn.store.setThreadRole("t-hook-coord", "orchestrator", "hook");
  hSpawn.store.setThreadRole("t-hook-foreign", "orchestrator", "hook");
  const moved = await migratePluginThreadRoles(hSpawn.store, {
    threadOriginPluginId: async (tid) =>
      tid === "t-hook-coord" ? "orchestrator" : "other-plugin",
  });
  assert.equal(moved, 1);
  assert.equal(hSpawn.store.threadRole("t-hook-coord")?.role, "orchestrator");
  assert.equal(hSpawn.store.threadRole("t-hook-foreign")?.role, "none");

  // Trap D: isVisibleRootDto allows originPluginId="orchestrator" ONLY with allowOwnRootOrchestrator: true
  const spawnedDto = hSpawn.threads.get(
    spawnedRes.targetThreadId,
  )! as KeepAliveThreadDto;
  assert.equal(isVisibleRootDto(spawnedDto), false);
  assert.equal(
    isVisibleRootDto(spawnedDto, { allowOwnRootOrchestrator: true }),
    true,
  );
  assert.equal(
    isVisibleRootDto(
      { ...spawnedDto, originPluginId: "other-plugin" },
      { allowOwnRootOrchestrator: true },
    ),
    false,
  );
  assert.equal(
    isVisibleRootDto(
      { ...spawnedDto, parentThreadId: "t-arch" },
      { allowOwnRootOrchestrator: true },
    ),
    false,
  );

  // 3. Concurrent calls in empty project serialize via coordinatorCreateLocks -> exactly 1 spawn
  const hRace = makeHarness({
    lang: "en",
    spawnDelayMs: 30,
    rawPolicy: provAlphaTrustedPolicy,
  });
  hRace.addThread("t-arch", { projectId: "proj-race", providerId: "prov-alpha" });
  hRace.store.setThreadRole("t-arch", "architect", "owner");
  const [rA, rB] = await Promise.all([
    runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "First parallel" },
      hRace.deps,
    ),
    runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Second parallel" },
      hRace.deps,
    ),
  ]);
  assert.equal(hRace.spawns.length, 1);
  assert.equal(hRace.spawns[0]!.title, "Orchestrator");
  assert.equal(rA.targetThreadId, rB.targetThreadId);
  assert.equal([rA.created, rB.created].filter(Boolean).length, 1);
  assert.equal(hRace.sends.length, 1);
  assert.equal(hRace.deps.coordinatorCreateLocks!.size, 0);
  // Module-level coordinatorCreateLocks is also exported and empty
  assert.equal(coordinatorCreateLocks instanceof Map, true);

  // 4. targetRole: "architect" with no live architect -> target-not-found, 0 spawns
  const hNoArch = makeHarness();
  hNoArch.addThread("t-coord", { projectId: "proj-empty" });
  hNoArch.store.setThreadRole("t-coord", "orchestrator", "owner");
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-coord",
        targetRole: "architect",
        message: "Looking for architect",
      },
      hNoArch.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "target-not-found",
  );
  assert.equal(hNoArch.spawns.length, 0);

  // 5. orchestrator -> orchestrator without peer -> target-not-found, 0 spawns
  await assert.rejects(
    runOrchestratorTell(
      {
        callerThreadId: "t-coord",
        targetRole: "orchestrator",
        message: "Looking for peer coordinator",
      },
      hNoArch.deps,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "target-not-found",
  );
  assert.equal(hNoArch.spawns.length, 0);

  // 6. Verify handleMessageDispatch records "orchestrator" on auto-spawned root thread
  const dispatchStore = makeStore();
  const recorded: Array<[string, string]> = [];
  const decision = handleMessageDispatch(
    {
      attempt: "start-turn",
      origin: "plugin",
      project: { id: "proj-a" },
      thread: {
        id: "t-auto-1",
        status: "pending",
        originPluginId: "orchestrator",
        title: "Оркестратор",
        titleFallback: null,
        sourceThreadId: null,
        parentThreadId: null,
        createdAt: 1000,
      },
    } as never,
    {
      threadRole: (tid) => dispatchStore.threadRole(tid),
      pendingRole: () => "executor",
      activeDelegationByTaskKey: () => undefined,
      helperById: () => undefined,
    },
    (tid, role) => {
      recorded.push([tid, role]);
      dispatchStore.setThreadRole(tid, role, "hook");
    },
  );
  assert.equal(decision.action, "proceed");
  assert.deepEqual(recorded, [["t-auto-1", "orchestrator"]]);
  assert.equal(ROLES.architect.tools.includes("orchestrator_tell"), true);
});

test("PLUG-510 (P4 server) message.dispatched ignores [orchestrator:tell] and accepts owner messages on auto-spawned root coordinator", async () => {
  const tmp = makeTempDir("orch-tell-p4-");
  const dtos = new Map<string, TellThreadDto>([
    [
      "t-owner",
      {
        id: "t-owner",
        projectId: "proj-a",
        status: "idle",
        queuedMessageCount: 0,
        archivedAt: null,
        deletedAt: null,
        visibility: "visible",
        parentThreadId: null,
        sourceThreadId: null,
        originPluginId: null,
        providerId: "prov-alpha",
      },
    ],
    [
      "t-coord-auto",
      {
        id: "t-coord-auto",
        projectId: "proj-a",
        status: "idle",
        queuedMessageCount: 0,
        archivedAt: null,
        deletedAt: null,
        visibility: "visible",
        parentThreadId: null,
        sourceThreadId: null,
        originPluginId: "orchestrator",
        providerId: "prov-alpha",
      },
    ],
  ]);

  const cardTargets: string[] = [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: tmp,
    settings: { language: "ru", workGraph: "off" },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const dto = dtos.get(threadId);
          if (!dto) throw new Error("not found");
          return { ...dto };
        },
        updatePluginMetadata: async () => ({}),
      },
    },
  });
  const origRequestInput = host.bb.ui.requestInput.bind(host.bb.ui);
  host.bb.ui.requestInput = ((req: { threadId: string }) => {
    cardTargets.push(req.threadId);
    return origRequestInput(req as never);
  }) as typeof host.bb.ui.requestInput;

  await createPlugin(host.bb, { bbCli: noopCli });
  const store = new DelegationStore(host.bb.storage.database());
  store.setThreadRole("t-owner", "architect", "owner");
  store.setThreadRole("t-coord-auto", "orchestrator", "owner");

  // 1. Real owner message on t-owner sets last_owner_thread_id
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: {
      threadId: "t-owner",
      initiator: "user",
      systemNotice: null,
      originPluginId: null,
      content: [{ type: "text", text: "Review design", mentions: [] }],
    },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-owner");

  // 2. [orchestrator:tell ...] dispatched to t-coord-auto does NOT overwrite last_owner_thread_id
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: {
      threadId: "t-coord-auto",
      initiator: "user",
      systemNotice: null,
      originPluginId: null,
      content: [
        {
          type: "text",
          text: "[orchestrator:tell from=@thread:t-owner role=architect]\n\nStart wave 1",
          mentions: [],
        },
      ],
    },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-owner");

  // 3. Real owner message on auto-spawned root coordinator (originPluginId="orchestrator")
  //    DOES update last_owner_thread_id and passes ownerThreadIsLive for global alert cards
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: {
      threadId: "t-coord-auto",
      initiator: "user",
      systemNotice: null,
      originPluginId: null,
      content: [{ type: "text", text: "Owner reply in auto coordinator", mentions: [] }],
    },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-coord-auto");

  await host.harness.setSettings({ workGraph: "shadow" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cardTargets.at(-1), "t-coord-auto");
});

test("PLUG-523 (C1) handoff successor passes orchestrator_tell", async () => {
  const h = makeHarness();
  h.addThread("successor", { originPluginId: "handoff" });
  h.addThread("architect");
  h.store.setThreadRole("architect", "architect", "owner");
  h.store.setThreadRole("successor", "orchestrator", "owner");
  h.store.metaSet("handoff_role:successor", JSON.stringify({ source: "predecessor", via: "attachment", at: 1 }));
  const outcome = await runOrchestratorTell({
    callerThreadId: "architect", targetRole: "orchestrator", message: "Review is ready",
  }, h.deps);
  assert.equal(outcome.targetThreadId, "successor");
  assert.equal(outcome.created, false);
  assert.equal(h.sends[0]?.threadId, "successor");
});

test("PLUG-564 (§36.4а HANDOFF п.3) orchestrator_tell carries the HANDOFF reminder from the keepalive and confirms it only after delivery", async () => {
  const h = makeHarness();
  h.addThread("architect");
  h.addThread("coord");
  h.store.setThreadRole("architect", "architect", "owner");
  h.store.setThreadRole("coord", "orchestrator", "owner");
  const calls: Array<{ threadId: string; text: string }> = [];
  let accepted = 0;
  const deps: TellDeps = {
    ...h.deps,
    handoffReminder: (threadId, text) => {
      calls.push({ threadId, text });
      return { text: `${text}\nUpdate HANDOFF.md before the turn ends`, accepted: () => { accepted++; } };
    },
  };
  await runOrchestratorTell({ callerThreadId: "architect", targetRole: "orchestrator", message: "Review is ready" }, deps);
  assert.deepEqual(calls.map((c) => c.threadId), ["coord"]);
  assert.equal(h.sends.length, 1, "no separate turn for the reminder");
  assert.ok(h.sends[0]!.text.endsWith("\nUpdate HANDOFF.md before the turn ends"));
  assert.ok(h.sends[0]!.text.startsWith("[orchestrator:tell from=@thread:architect role=architect]"));
  assert.equal(accepted, 1);
});

test("PLUG-643 F24: a tell without a target skips an unconfirmed failover successor", async () => {
  for (const role of ["orchestrator", "architect"] as const) {
    const h = makeHarness();
    const caller = role === "orchestrator" ? "architect" : "orchestrator";
    h.addThread("t-demo-caller");
    h.addThread("t-demo-source");
    h.addThread("t-demo-next");
    h.store.setThreadRole("t-demo-caller", caller, "owner");
    h.store.setThreadRole("t-demo-source", role, "owner");
    h.store.setThreadRole("t-demo-next", role, "owner");
    h.store.metaSet("last_owner_thread_id", "t-demo-next");
    const lock = { state: "handing-off", at: 1, detectedAt: 1, fromProvider: "codex", targetThreadId: "t-demo-next" };
    const tell = () => runOrchestratorTell({
      callerThreadId: "t-demo-caller", targetRole: role, message: "demo message",
    }, h.deps);
    h.store.metaSet("coord_failover:t-demo-source", JSON.stringify(lock));
    assert.equal((await tell()).targetThreadId, "t-demo-source");
    h.store.metaSet("coord_failover:t-demo-source", JSON.stringify({ ...lock, confirmedAt: 2 }));
    assert.equal((await tell()).targetThreadId, "t-demo-next");
    assert.equal(h.spawns.length, 0);
  }
});

// ── PLUG-667: mandatory environment & coordinatorPreset (§39.2 п.2, §39.3 п.4) ──

const BASE_VALID_POLICY = {
  version: 1,
  routes: {
    r1: { preset: "p-worker", provider: "codex" },
  },
  levels: {
    simple: { chain: ["r1"] },
  },
};

test("PLUG-667 (T1.1–T1.3) branch B: mandatory project-default environment, empty policy variants, and parallel serialization", async () => {
  // T1.1: valid policy without coordinatorPreset, trusted architect provider
  const h1 = makeHarness({
    rawPolicy: JSON.stringify(BASE_VALID_POLICY),
  });
  h1.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
  h1.options.set("t-arch", { model: "model-arch", reasoningLevel: "high" });
  h1.store.setThreadRole("t-arch", "architect", "owner");

  const res1 = await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Start wave 1" },
    h1.deps,
  );
  assert.equal(res1.ok, true);
  assert.equal(res1.created, true);
  assert.equal(h1.spawns.length, 1);
  assert.deepEqual(h1.spawns[0]!.environment, { type: "project-default" });
  assert.equal(h1.spawns[0]!.providerId, "codex");
  assert.equal(h1.spawns[0]!.model, "model-arch");
  assert.equal(h1.spawns[0]!.reasoningLevel, "high");
  assert.equal(h1.spawns[0]!.permissionMode, "full");
  const ev1 = JSON.parse(h1.store.listEvents("orchestrator.tell")[0]!.payload);
  assert.equal(ev1.created, true);
  assert.equal(ev1.preset, null);

  // T1.2: empty policy ("" and whitespace) with empty, "{}", other-project layer, and "{}" own layer
  for (const rawPolicy of ["", "   \n\t  "]) {
    for (const rawProjectConfigs of [
      "",
      "{}",
      JSON.stringify({ "proj-other": { approvalMode: "auto" } }),
      JSON.stringify({ "proj-a": {} }),
    ]) {
      const h2 = makeHarness({ rawPolicy, rawProjectConfigs });
      h2.addThread("t-arch", { projectId: "proj-a", providerId: "claude-code" });
      h2.options.set("t-arch", { model: "model-a", reasoningLevel: "medium" });
      h2.store.setThreadRole("t-arch", "architect", "owner");

      const r = await runOrchestratorTell(
        { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Kick off" },
        h2.deps,
      );
      assert.equal(r.created, true);
      assert.equal(h2.spawns.length, 1);
      assert.deepEqual(h2.spawns[0]!.environment, { type: "project-default" });
      assert.equal(h2.spawns[0]!.providerId, "claude-code");
      assert.equal(h2.spawns[0]!.model, "model-a");
      assert.equal(h2.spawns[0]!.reasoningLevel, "medium");
      assert.equal(h2.spawns[0]!.permissionMode, "full");
      const ev = JSON.parse(h2.store.listEvents("orchestrator.tell")[0]!.payload);
      assert.equal(ev.preset, null);
    }
  }

  // T1.3: two parallel calls -> one spawn, second gets created: false
  const h3 = makeHarness({
    spawnDelayMs: 25,
    rawPolicy: JSON.stringify(BASE_VALID_POLICY),
  });
  h3.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
  h3.store.setThreadRole("t-arch", "architect", "owner");
  const [pA, pB] = await Promise.all([
    runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Parallel 1" },
      h3.deps,
    ),
    runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Parallel 2" },
      h3.deps,
    ),
  ]);
  assert.equal(h3.spawns.length, 1);
  assert.deepEqual(h3.spawns[0]!.environment, { type: "project-default" });
  assert.equal(pA.targetThreadId, pB.targetThreadId);
  assert.deepEqual([pA.created, pB.created].sort(), [false, true]);
});

test("PLUG-667 (T2.1–T2.6) branch A: global/project coordinatorPreset, aliases, environmentKind, instructions and empty optional fields", async () => {
  // T2.1: global coordinatorPreset with all 5 execution fields distinct from architect
  const h1 = makeHarness({
    rawPolicy: JSON.stringify({
      ...BASE_VALID_POLICY,
      coordinatorPreset: "coord-global",
    }),
    resolveCoordinatorPreset: async (_pid, name) =>
      name === "coord-global"
        ? {
            providerId: "claude-code",
            modelId: "model-coord",
            reasoningLevel: "max",
            serviceTier: "priority",
            permissionMode: "auto",
            environmentKind: "project-default",
          }
        : undefined,
  });
  h1.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
  h1.options.set("t-arch", { model: "model-arch", reasoningLevel: "low" });
  h1.store.setThreadRole("t-arch", "architect", "owner");

  const r1 = await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Plan release" },
    h1.deps,
  );
  assert.equal(r1.created, true);
  assert.equal(h1.defaultOptionsReads.length, 0);
  assert.equal(h1.spawns.length, 1);
  assert.deepEqual(h1.spawns[0]!.environment, { type: "project-default" });
  assert.equal(h1.spawns[0]!.providerId, "claude-code");
  assert.equal(h1.spawns[0]!.model, "model-coord");
  assert.equal(h1.spawns[0]!.reasoningLevel, "max");
  assert.equal(h1.spawns[0]!.serviceTier, "priority");
  assert.equal(h1.spawns[0]!.permissionMode, "auto");
  const ev1 = JSON.parse(h1.store.listEvents("orchestrator.tell")[0]!.payload);
  assert.equal(ev1.preset, "coord-global");

  // T2.2: proj-b overrides coordinatorPreset; proj-a keeps global
  const presetsByName: Record<string, CoordinatorPresetData> = {
    "coord-global": {
      providerId: "codex",
      modelId: "model-global",
      environmentKind: "project-default",
    },
    "coord-proj-b": {
      providerId: "claude-code",
      modelId: "model-proj-b",
      environmentKind: "project-default",
    },
  };
  const h2 = makeHarness({
    rawPolicy: JSON.stringify({
      ...BASE_VALID_POLICY,
      coordinatorPreset: "coord-global",
    }),
    rawProjectConfigs: JSON.stringify({
      "proj-b": { policy: { coordinatorPreset: "coord-proj-b" } },
    }),
    resolveCoordinatorPreset: async (_pid, name) => presetsByName[name],
  });
  h2.addThread("t-arch-a", { projectId: "proj-a", providerId: "codex" });
  h2.addThread("t-arch-b", { projectId: "proj-b", providerId: "codex" });
  h2.store.setThreadRole("t-arch-a", "architect", "owner");
  h2.store.setThreadRole("t-arch-b", "architect", "owner");

  await runOrchestratorTell(
    { callerThreadId: "t-arch-a", targetRole: "orchestrator", message: "Project A" },
    h2.deps,
  );
  await runOrchestratorTell(
    { callerThreadId: "t-arch-b", targetRole: "orchestrator", message: "Project B" },
    h2.deps,
  );
  assert.equal(h2.spawns[0]!.model, "model-global");
  assert.equal(h2.spawns[1]!.model, "model-proj-b");
  assert.deepEqual(
    h2.presetReads.map((p) => p.presetName),
    ["coord-global", "coord-proj-b"],
  );

  // T2.3: alias resolution (1) global value + global alias, (2) layer value + global alias, (3) layer value + layer alias
  for (const variant of [
    {
      rawPolicy: JSON.stringify({
        ...BASE_VALID_POLICY,
        coordinatorPreset: "old-global",
        presetAliases: { "old-global": "canon-global" },
      }),
      rawProjectConfigs: "",
      expectedCanon: "canon-global",
    },
    {
      rawPolicy: JSON.stringify({
        ...BASE_VALID_POLICY,
        presetAliases: { "old-shared": "canon-shared" },
      }),
      rawProjectConfigs: JSON.stringify({
        "proj-a": { policy: { coordinatorPreset: "old-shared" } },
      }),
      expectedCanon: "canon-shared",
    },
    {
      rawPolicy: JSON.stringify(BASE_VALID_POLICY),
      rawProjectConfigs: JSON.stringify({
        "proj-a": {
          policy: {
            coordinatorPreset: "old-layer",
            presetAliases: { "old-layer": "canon-layer" },
          },
        },
      }),
      expectedCanon: "canon-layer",
    },
  ]) {
    const hAlias = makeHarness({
      rawPolicy: variant.rawPolicy,
      rawProjectConfigs: variant.rawProjectConfigs,
      resolveCoordinatorPreset: async (_pid, name) =>
        name === variant.expectedCanon
          ? { providerId: "codex", modelId: `m-${name}` }
          : undefined,
    });
    hAlias.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
    hAlias.store.setThreadRole("t-arch", "architect", "owner");
    const r = await runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Alias test" },
      hAlias.deps,
    );
    assert.equal(r.created, true);
    assert.deepEqual(
      hAlias.presetReads.map((p) => p.presetName),
      [variant.expectedCanon],
    );
    const ev = JSON.parse(hAlias.store.listEvents("orchestrator.tell")[0]!.payload);
    assert.equal(ev.preset, variant.expectedCanon);
  }

  // T2.4: environmentKind mapping and omitted empty hostId
  const envCases: Array<{
    name: string;
    preset: CoordinatorPresetData;
    primaryHostId?: string;
    expectedEnv: Record<string, unknown>;
    expectHostIdKey: boolean;
  }> = [
    {
      name: "project-default explicit",
      preset: { providerId: "codex", environmentKind: "project-default" },
      expectedEnv: { type: "project-default" },
      expectHostIdKey: false,
    },
    {
      name: "project-default empty string",
      preset: { providerId: "codex", environmentKind: "" },
      expectedEnv: { type: "project-default" },
      expectHostIdKey: false,
    },
    {
      name: "project-default omitted",
      preset: { providerId: "codex" },
      expectedEnv: { type: "project-default" },
      expectHostIdKey: false,
    },
    {
      name: "new-worktree with branch and machineId",
      preset: {
        providerId: "codex",
        environmentKind: "new-worktree",
        baseBranch: "release",
        machineId: "host-a",
      },
      primaryHostId: "host-primary",
      expectedEnv: {
        type: "host",
        hostId: "host-a",
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "named", name: "release" },
        },
      },
      expectHostIdKey: true,
    },
    {
      name: "new-worktree without branch, fallback to primaryHostId",
      preset: {
        providerId: "codex",
        environmentKind: "new-worktree",
      },
      primaryHostId: "host-primary",
      expectedEnv: {
        type: "host",
        hostId: "host-primary",
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "default" },
        },
      },
      expectHostIdKey: true,
    },
    {
      name: "new-worktree without machineId and empty primaryHostId omits hostId",
      preset: {
        providerId: "codex",
        environmentKind: "new-worktree",
      },
      primaryHostId: "",
      expectedEnv: {
        type: "host",
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "default" },
        },
      },
      expectHostIdKey: false,
    },
    {
      name: "personal with machineId",
      preset: {
        providerId: "codex",
        environmentKind: "personal",
        machineId: "host-p",
      },
      primaryHostId: "host-primary",
      expectedEnv: {
        type: "host",
        hostId: "host-p",
        workspace: { type: "personal" },
      },
      expectHostIdKey: true,
    },
    {
      name: "personal without machineId omits hostId even when primaryHostId is set",
      preset: {
        providerId: "codex",
        environmentKind: "personal",
      },
      primaryHostId: "host-primary",
      expectedEnv: {
        type: "host",
        workspace: { type: "personal" },
      },
      expectHostIdKey: false,
    },
  ];
  for (const tc of envCases) {
    const hEnv = makeHarness({
      rawPolicy: JSON.stringify({
        ...BASE_VALID_POLICY,
        coordinatorPreset: "coord-env",
      }),
      resolveCoordinatorPreset: async () => tc.preset,
      primaryHostId: async () => tc.primaryHostId ?? "",
    });
    hEnv.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
    hEnv.store.setThreadRole("t-arch", "architect", "owner");
    await runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Env test" },
      hEnv.deps,
    );
    const actualEnv = hEnv.spawns[0]!.environment;
    assert.deepEqual(actualEnv, tc.expectedEnv, tc.name);
    assert.equal(Object.hasOwn(actualEnv, "hostId"), tc.expectHostIdKey, tc.name);
  }

  // T2.5: instructions non-empty vs whitespace-only; prefix at index 0; isHumanTurnRequest === false
  for (const [instructions, expectedSuffix] of [
    ["  Follow release checklist  ", "\n\nFollow release checklist"],
    ["   \n\t  ", ""],
  ] as const) {
    const hInstr = makeHarness({
      rawPolicy: JSON.stringify({
        ...BASE_VALID_POLICY,
        coordinatorPreset: "coord-instr",
      }),
      resolveCoordinatorPreset: async () => ({
        providerId: "codex",
        instructions,
      }),
    });
    hInstr.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
    hInstr.store.setThreadRole("t-arch", "architect", "owner");
    await runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Run spec check" },
      hInstr.deps,
    );
    const prompt = hInstr.spawns[0]!.prompt;
    const basePrompt = "[orchestrator:tell from=@thread:t-arch role=architect]\n\nRun spec check";
    assert.equal(prompt.startsWith("[orchestrator:tell from="), true);
    assert.equal(prompt, `${basePrompt}${expectedSuffix}`);
    assert.equal(
      isOwnerTurnRequest(
        {
          seq: 1,
          type: "client/turn/requested",
          createdAt: 1,
          data: {
            initiator: "user",
            input: [{ type: "text", text: prompt }],
          },
        },
        { requireInitiator: false },
      ),
      false,
    );
  }

  // T2.6: empty modelId, reasoningLevel, serviceTier, permissionMode -> first 3 omitted, permissionMode = "full"
  const hEmpty = makeHarness({
    rawPolicy: JSON.stringify({
      ...BASE_VALID_POLICY,
      coordinatorPreset: "coord-min",
    }),
    resolveCoordinatorPreset: async () => ({
      providerId: "codex",
      modelId: null,
      reasoningLevel: "",
      serviceTier: "   ",
      permissionMode: "",
    }),
  });
  hEmpty.addThread("t-arch", { projectId: "proj-a", providerId: "claude-code" });
  hEmpty.options.set("t-arch", { model: "arch-model", reasoningLevel: "high" });
  hEmpty.store.setThreadRole("t-arch", "architect", "owner");
  await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Minimal preset" },
    hEmpty.deps,
  );
  const minSpawn = hEmpty.spawns[0]!;
  assert.equal(minSpawn.providerId, "codex");
  assert.equal(Object.hasOwn(minSpawn, "model"), false);
  assert.equal(Object.hasOwn(minSpawn, "reasoningLevel"), false);
  assert.equal(Object.hasOwn(minSpawn, "serviceTier"), false);
  assert.equal(minSpawn.permissionMode, "full");
});

test("PLUG-667 (T3.1–T3.4) refusals before spawn leave no thread, role or event", async () => {
  const assertCleanRefusal = (h: TellHarness) => {
    assert.equal(h.spawns.length, 0);
    assert.equal(h.store.orchestratorThreadIds().length, 0);
    assert.equal(h.store.listEvents("orchestrator.tell").length, 0);
  };

  // T3.1: missing preset, load error, missing providerId, unknown environmentKind, unsupported permissionMode -> coordinator-preset-missing; recovery works
  let currentPreset: (() => Promise<CoordinatorPresetData | null | undefined>) = async () => undefined;
  const h31 = makeHarness({
    rawPolicy: JSON.stringify({
      ...BASE_VALID_POLICY,
      coordinatorPreset: "coord-broken",
    }),
    resolveCoordinatorPreset: async () => currentPreset(),
  });
  h31.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
  h31.store.setThreadRole("t-arch", "architect", "owner");

  const brokenResolvers: Array<[string, () => Promise<CoordinatorPresetData | null | undefined>]> = [
    ["not found", async () => undefined],
    ["read threw", async () => { throw new Error("cli exit 1"); }],
    ["missing providerId", async () => ({ providerId: "" })],
    ["unknown environmentKind", async () => ({ providerId: "codex", environmentKind: "unmanaged" })],
    ["unsupported permissionMode", async () => ({ providerId: "codex", permissionMode: "workspace-write" })],
  ];
  for (const [label, fn] of brokenResolvers) {
    currentPreset = fn;
    await assert.rejects(
      runOrchestratorTell(
        { callerThreadId: "t-arch", targetRole: "orchestrator", message: `Fail: ${label}` },
        h31.deps,
      ),
      (e: unknown) =>
        e instanceof OrchestratorError && e.code === "coordinator-preset-missing",
      label,
    );
    assertCleanRefusal(h31);
  }
  // Fix preset -> subsequent call succeeds
  currentPreset = async () => ({ providerId: "codex", modelId: "model-fixed" });
  const recovered = await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "After fix" },
    h31.deps,
  );
  assert.equal(recovered.created, true);
  assert.equal(h31.spawns.length, 1);

  // T3.2: preset with public provider -> coordinator-preset-untrusted (both before and after `policy validate` in full plugin host)
  const tmp32 = makeTempDir("orch-tell-t32-");
  const publicPresetPolicy = JSON.stringify({
    ...BASE_VALID_POLICY,
    coordinatorPreset: "coord-public",
  });
  const hostSpawns: unknown[] = [];
  const host32 = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: tmp32,
    settings: {
      language: "ru",
      policy: publicPresetPolicy,
    },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId !== "t-arch") throw new Error("not found");
          return {
            id: "t-arch",
            projectId: "proj-a",
            status: "idle",
            queuedMessageCount: 0,
            archivedAt: null,
            deletedAt: null,
            visibility: "visible",
            parentThreadId: null,
            sourceThreadId: null,
            originPluginId: null,
            providerId: "codex",
          };
        },
        spawn: async (args: unknown) => {
          hostSpawns.push(args);
          return { id: "unexpected" };
        },
        send: async () => ({ ok: true, delivery: "sent" }),
        updatePluginMetadata: async () => ({}),
      },
    },
  });
  const cli32: BbCli = {
    run: async (args) => {
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            presets: [
              { id: "id-w", name: "p-worker", providerId: "codex", environmentKind: "new-worktree" },
              { id: "id-c", name: "coord-public", providerId: "acp-opencode", environmentKind: "project-default" },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show" && args[3] === "coord-public") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            preset: {
              providerId: "acp-opencode",
              modelId: "public-model",
              environmentKind: "project-default",
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    },
  };
  await createPlugin(host32.bb, { bbCli: cli32 });
  await host32.harness.callRpc("setThreadRole", { threadId: "t-arch", role: "architect" });
  const store32 = new DelegationStore(host32.bb.storage.database());

  // Before `policy validate`
  const beforeRes = JSON.parse(
    String(
      await host32.harness.callAgentTool(
        "orchestrator_tell",
        { targetRole: "orchestrator", message: "Before validate" },
        { threadId: "t-arch" },
      ),
    ),
  );
  assert.equal(beforeRes.error.code, "coordinator-preset-untrusted");
  assert.equal(hostSpawns.length, 0);
  assert.equal(store32.orchestratorThreadIds().length, 0);
  assert.equal(store32.listEvents("orchestrator.tell").length, 0);

  // Run `policy validate` (populates presetCheckedProjectConfigs with pol.coordPresetPublic)
  const val32 = await host32.harness.runCli(["policy", "validate", "--json"]);
  assert.notEqual(val32.exitCode, 0);

  // After `policy validate` -> STILL coordinator-preset-untrusted (not policy-invalid!)
  const afterRes = JSON.parse(
    String(
      await host32.harness.callAgentTool(
        "orchestrator_tell",
        { targetRole: "orchestrator", message: "After validate" },
        { threadId: "t-arch" },
      ),
    ),
  );
  assert.equal(afterRes.error.code, "coordinator-preset-untrusted");
  assert.equal(hostSpawns.length, 0);
  assert.equal(store32.orchestratorThreadIds().length, 0);
  assert.equal(store32.listEvents("orchestrator.tell").length, 0);

  // T3.3: no coordinatorPreset, public architect provider -> coordinator-preset-untrusted; elevated trust in routes -> allowed
  const h33Deny = makeHarness({ rawPolicy: JSON.stringify(BASE_VALID_POLICY) });
  h33Deny.addThread("t-arch", { projectId: "proj-a", providerId: "acp-opencode" });
  h33Deny.store.setThreadRole("t-arch", "architect", "owner");
  await assert.rejects(
    runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Public caller" },
      h33Deny.deps,
    ),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "coordinator-preset-untrusted" &&
      e.message.includes("coordinatorPreset"),
  );
  assertCleanRefusal(h33Deny);

  const h33Allow = makeHarness({
    rawPolicy: JSON.stringify({
      version: 1,
      routes: {
        r1: { preset: "p-worker", provider: "acp-opencode", trust: "trusted-cloud" },
      },
      levels: { simple: { chain: ["r1"] } },
    }),
  });
  h33Allow.addThread("t-arch", { projectId: "proj-a", providerId: "acp-opencode" });
  h33Allow.store.setThreadRole("t-arch", "architect", "owner");
  const r33 = await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Elevated caller" },
    h33Allow.deps,
  );
  assert.equal(r33.created, true);
  assert.equal(h33Allow.spawns.length, 1);
  assert.equal(h33Allow.spawns[0]!.providerId, "acp-opencode");

  // T3.4 cases а–е: broken policy / projectConfigs parse order table (§39.2 п.2)
  const t34Cases: Array<{
    label: string;
    rawPolicy: string;
    rawProjectConfigs: string;
    expectedCode: string;
    expectContains: string;
    expectNotContains?: string;
  }> = [
    // а: non-empty invalid policy + empty or broken JSON projectConfigs -> policy-invalid (global error)
    {
      label: "T3.4-а (empty projectConfigs)",
      rawPolicy: JSON.stringify({ version: 2 }),
      rawProjectConfigs: "",
      expectedCode: "policy-invalid",
      expectContains: "version",
    },
    {
      label: "T3.4-а (broken JSON projectConfigs)",
      rawPolicy: "{not-json",
      rawProjectConfigs: "{also-not-json",
      expectedCode: "policy-invalid",
      expectContains: "$:",
    },
    // б: valid policy + broken project layer -> project-policy-invalid with projectConfigs.<id>
    {
      label: "T3.4-б",
      rawPolicy: JSON.stringify(BASE_VALID_POLICY),
      rawProjectConfigs: JSON.stringify({
        "proj-a": { unknownTopKey: true },
      }),
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs.proj-a.unknownTopKey",
    },
    // в: valid policy + broken JSON / [] projectConfigs -> project-policy-invalid with projectConfigs
    {
      label: "T3.4-в (broken JSON)",
      rawPolicy: JSON.stringify(BASE_VALID_POLICY),
      rawProjectConfigs: "{broken",
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs",
    },
    {
      label: "T3.4-в (array)",
      rawPolicy: JSON.stringify(BASE_VALID_POLICY),
      rawProjectConfigs: "[]",
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs",
    },
    // г: empty policy + broken JSON / [] projectConfigs -> project-policy-invalid (NOT pol.empty)
    {
      label: "T3.4-г (broken JSON)",
      rawPolicy: "",
      rawProjectConfigs: "{broken",
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs",
      expectNotContains: EMPTY_POLICY_MESSAGE,
    },
    {
      label: "T3.4-г (array, whitespace policy)",
      rawPolicy: "   ",
      rawProjectConfigs: "[]",
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs",
      expectNotContains: EMPTY_POLICY_MESSAGE,
    },
    // д: empty policy + non-object layer for this project (null, string, array) -> project-policy-invalid with projectConfigs.<id>
    {
      label: "T3.4-д (null layer)",
      rawPolicy: "",
      rawProjectConfigs: JSON.stringify({ "proj-a": null }),
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs.proj-a",
    },
    {
      label: "T3.4-д (string layer)",
      rawPolicy: "",
      rawProjectConfigs: JSON.stringify({ "proj-a": "oops" }),
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs.proj-a",
    },
    {
      label: "T3.4-д (array layer)",
      rawPolicy: "",
      rawProjectConfigs: JSON.stringify({ "proj-a": [] }),
      expectedCode: "project-policy-invalid",
      expectContains: "projectConfigs.proj-a",
    },
    // е: empty policy + non-empty layer (policy.coordinatorPreset or only approvalMode) -> policy-invalid with pol.empty
    {
      label: "T3.4-е (coordinatorPreset in layer)",
      rawPolicy: "",
      rawProjectConfigs: JSON.stringify({
        "proj-a": { policy: { coordinatorPreset: "coord-x" } },
      }),
      expectedCode: "policy-invalid",
      expectContains: EMPTY_POLICY_MESSAGE,
    },
    {
      label: "T3.4-е (approvalMode only in layer)",
      rawPolicy: "  ",
      rawProjectConfigs: JSON.stringify({
        "proj-a": { approvalMode: "auto" },
      }),
      expectedCode: "policy-invalid",
      expectContains: EMPTY_POLICY_MESSAGE,
    },
  ];
  for (const tc of t34Cases) {
    const h34 = makeHarness({
      rawPolicy: tc.rawPolicy,
      rawProjectConfigs: tc.rawProjectConfigs,
    });
    h34.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
    h34.store.setThreadRole("t-arch", "architect", "owner");
    await assert.rejects(
      runOrchestratorTell(
        { callerThreadId: "t-arch", targetRole: "orchestrator", message: tc.label },
        h34.deps,
      ),
      (e: unknown) => {
        if (!(e instanceof OrchestratorError)) return false;
        if (e.code !== tc.expectedCode) return false;
        if (!e.message.includes(tc.expectContains)) return false;
        if (tc.expectNotContains && e.message.includes(tc.expectNotContains)) return false;
        return true;
      },
      tc.label,
    );
    assertCleanRefusal(h34);
  }
});

test("PLUG-667 (T4.1–T4.2) existing live coordinator ignores coordinatorPreset and broken policy/preset", async () => {
  // T4.1: live root orchestrator + configured coordinatorPreset -> 0 preset reads, 0 spawns, no preset in event
  const h41 = makeHarness({
    rawPolicy: JSON.stringify({
      ...BASE_VALID_POLICY,
      coordinatorPreset: "coord-global",
    }),
    resolveCoordinatorPreset: async () => ({ providerId: "codex" }),
  });
  h41.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
  h41.addThread("t-coord", { projectId: "proj-a", providerId: "codex" });
  h41.store.setThreadRole("t-arch", "architect", "owner");
  h41.store.setThreadRole("t-coord", "orchestrator", "owner");

  const r41 = await runOrchestratorTell(
    { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Existing peer" },
    h41.deps,
  );
  assert.equal(r41.created, false);
  assert.equal(r41.targetThreadId, "t-coord");
  assert.equal(h41.sends.length, 1);
  assert.equal(h41.spawns.length, 0);
  assert.equal(h41.presetReads.length, 0);
  const ev41 = JSON.parse(h41.store.listEvents("orchestrator.tell")[0]!.payload);
  assert.equal(Object.hasOwn(ev41, "preset"), false);

  // T4.2: live root orchestrator + broken policy or missing preset -> delivered, no error
  for (const [rawPolicy, rawProjectConfigs] of [
    ["{broken-policy", "{broken-pc"],
    [JSON.stringify({ ...BASE_VALID_POLICY, coordinatorPreset: "missing-preset" }), ""],
  ] as const) {
    const h42 = makeHarness({
      rawPolicy,
      rawProjectConfigs,
      resolveCoordinatorPreset: async () => {
        throw new Error("should not be called");
      },
    });
    h42.addThread("t-arch", { projectId: "proj-a", providerId: "codex" });
    h42.addThread("t-coord", { projectId: "proj-a", providerId: "codex" });
    h42.store.setThreadRole("t-arch", "architect", "owner");
    h42.store.setThreadRole("t-coord", "orchestrator", "owner");

    const r42 = await runOrchestratorTell(
      { callerThreadId: "t-arch", targetRole: "orchestrator", message: "Still delivers" },
      h42.deps,
    );
    assert.equal(r42.created, false);
    assert.equal(h42.sends.length, 1);
    assert.equal(h42.spawns.length, 0);
    assert.equal(h42.presetReads.length, 0);
  }
});

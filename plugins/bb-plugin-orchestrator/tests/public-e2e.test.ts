/**
 * End-to-end tests of PLUG-648 (orchestrator §64.3–§64.7, ADR-0109): the real
 * `runDelegate` / `dispatchToRoute`, watchdog, run-queue, guard and snapshot
 * over a synthetic repository. T10, T13, T16, T17, T20, T21, T26, T37 through
 * the launch points themselves, not through the isolated gate.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd } from "../src/cmd.js";
import { createDelegateQueue, dispatchToRoute, finishDispatchSteps, retrySetupSteps, runDelegate } from "../src/delegate.js";
import { createPublicEgressRuntime, EGRESS_EXTENSION_VERSION } from "../src/egress-guard.js";
import { T_RU } from "../src/i18n/index.js";
import { parsePolicy } from "../src/policy.js";
import { attachPublicEgress, isPublicEgressDenied } from "../src/public-egress.js";
import { extractSpecSections } from "../src/public-packet.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { createWatchdog, type WatchdogThreadDto, type WatchdogThreadEvent } from "../src/watchdog.js";
import { runRunQueue } from "../src/workgraph.js";
import { attachZeroLeakLaunch } from "../src/zero-leak-gate.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import {
  createSnapshotSandbox,
  destroySnapshotSandbox,
  recordSandboxProbe,
  registerSandboxProber,
} from "../src/zero-leak-sandbox.js";
import { PUBLIC_EGRESS_SAMPLES as S } from "./fixtures/leak-samples.js";
import { makeTempDir } from "./helpers/temp.js";

const exec = promisify(execFile);
const COORD = "coord-thread";
const TASK = "DEMO-1";
const MODEL = "claude-opus-5-6";
const ok = (value: unknown = ""): BbCliResult => ({
  exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "",
});

const PRESETS: Record<string, { providerId: string; modelId: string }> = {
  "p-guard": { providerId: "pi", modelId: `a6api-guard/${MODEL}` },
  "p-other": { providerId: "acp-opencode", modelId: "m-other" },
  "p-trusted": { providerId: "claude-code", modelId: "m-trusted" },
  "p-trusted2": { providerId: "codex", modelId: "m-trusted2" },
};
const ROUTES = {
  guarded: { preset: "p-guard", provider: "pi", quotaGroup: "a6api" },
  other: { preset: "p-other", provider: "acp-opencode" },
  trusted: { preset: "p-trusted", provider: "claude-code", trust: "trusted-cloud" },
  trusted2: { preset: "p-trusted2", provider: "codex", trust: "trusted-cloud" },
};

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const REPO_FILES: Record<string, string> = {
  "src/app.ts": "export const mode = 1;\nexport const keep = 2;\n",
  "docs/spec.md": "# Spec\n\n## 1. Intro\n\nintro text\n\n## 2. Contract\n\ncontract text\n\n### 2.1 Detail\n\ndetail text\n\n## 3. Rest\n\nrest text\n",
  ".env.example": "TOKEN=\n",
  "server.pem": "opaque certificate body\n",
  "certs/nested.key": "opaque key body\n",
  "secrets/plain.txt": "opaque closed text\n",
  "deploy/id_ed25519": "opaque private body\n",
  ".netrc": "opaque login\n",
  "private/plan.md": "confidential plan\n",
};

async function makeRepo() {
  const dir = path.join(makeTempDir("pub-e2e-"), "repo");
  for (const [rel, content] of Object.entries(REPO_FILES)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  const git = async (...args: string[]) => (await exec("git", ["-C", dir, ...args])).stdout.trim();
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Repo Author");
  await git("config", "user.email", "author@example.com");
  await git("add", "-A", "-f");
  await git("commit", "-q", "-m", "initial");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { dir, git, head: await git("rev-parse", "HEAD") };
}

interface Options {
  chain: string[];
  project?: "private" | "public";
  autoFallback?: boolean;
  policy?: Record<string, unknown>;
  task?: { title?: string; description?: string };
  attachments?: Record<string, unknown>[];
  files?: Record<string, Buffer | string>;
  /** Leave `onPublicEgressDenied` out: only the watchdog pass decides. */
  noDeniedCallback?: boolean;
}

async function harness(t: { after(fn: () => Promise<void>): void }, opts: Options) {
  const repo = await makeRepo();
  const dir = makeTempDir("pub-e2e-host-");
  const port = await freePort();
  const upstream: string[] = [];
  const gateway = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => {
      upstream.push(body);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const modelsJsonPath = path.join(dir, "models.json");
  process.env.PUB_E2E_KEY = S.fakeGatewayApiKey;
  await writeFile(modelsJsonPath, JSON.stringify({
    providers: {
      a6api: {
        baseUrl: `http://127.0.0.1:${(gateway.address() as net.AddressInfo).port}/v1`,
        api: "openai-completions", apiKey: "$PUB_E2E_KEY", models: [{ id: MODEL }],
      },
    },
  }));
  const policyText = JSON.stringify({
    version: 1,
    routes: ROUTES,
    levels: {
      simple: { chain: opts.chain, role: "executor", autoFallback: opts.autoFallback ?? true },
      research: { chain: opts.chain, role: "researcher" },
    },
    publicProjects: ["proj-pub"],
    confidentialPaths: ["private/**"],
    publicEgress: { gateways: ["a6api"], projects: ["proj-priv"], port },
    ...opts.policy,
  });
  const load = parsePolicy(policyText, new Set(Object.keys(PRESETS)));
  assert.ok(load.policy, JSON.stringify(load));
  const projectId = opts.project === "public" ? "proj-pub" : "proj-priv";

  const logs: string[] = [];
  const log = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) };
  const runtime = createPublicEgressRuntime({ modelsJsonPath, extensionsDir: path.join(dir, "ext"), log });
  await runtime.syncPolicy(load.policy);
  registerSandboxProber(async () => ({ available: true }));

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  /** The attach every row was born with — the first assessment. */
  const inserted: (string | null)[] = [];
  const insert = store.insert.bind(store);
  store.insert = (input) => {
    inserted.push(input.attach ?? null);
    return insert(input);
  };

  const task = { title: "Rename the mode flag", description: "Change mode to 3 in src/app.ts.", ...opts.task };
  const calls: string[][] = [];
  const cli: BbCli = {
    run: async (args) => {
      calls.push(args);
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok({
          task: { id: "t-1", key: args[2], status: "in_progress", ...task },
          project: { name: "INTERNAL-PROJECT-NAME", linkedBbProjectId: projectId },
          subtasks: [], attachments: opts.attachments ?? [],
          comments: [{ body: "INTERNAL-COMMENT" }],
        });
      }
      if (key.startsWith("tasks preset show")) {
        return ok({
          preset: {
            ...PRESETS[args[3]!], reasoningLevel: "medium", permissionMode: "auto",
            environmentKind: "project-default", instructions: "INTERNAL-PRESET-TEXT",
          },
        });
      }
      if (key.startsWith("tasks attachment get")) {
        const content = opts.files?.[args[3]!];
        if (content === undefined) return { exitCode: 1, stdout: "", stderr: "no such attachment" };
        await writeFile(args[args.indexOf("--out") + 1]!, content);
        return ok({ ok: true });
      }
      if (key.startsWith("thread show")) {
        return ok({ thread: { parentThreadId: COORD, parentNotifications: "auto", visibility: "hidden" } });
      }
      if (key === "project list --json") return ok([]);
      return ok({});
    },
  };

  const dtos = new Map<string, WatchdogThreadDto>();
  const events = new Map<string, WatchdogThreadEvent[]>();
  const outputs = new Map<string, string>();
  const statusAtStop: string[] = [];
  const spawns: { title: string; prompt: string; model?: string; environment: any }[] = [];
  let clock = Date.now();
  let seq = 0;
  const event = (threadId: string, type: string, data: Record<string, unknown> = {}) => {
    seq += 1;
    events.set(threadId, [...(events.get(threadId) ?? []), { seq, type, createdAt: clock + seq, data }]);
  };
  const threads = {
    get: async ({ threadId }: { threadId: string }) => dtos.get(threadId)!,
    events: {
      list: async (a: { threadId: string; afterSeq?: string; order?: string; types?: readonly string[] }) =>
        (events.get(a.threadId) ?? [])
          .filter((e) => (!a.types || a.types.includes(e.type)) && e.seq > Number(a.afterSeq ?? 0))
          .sort((x, y) => (a.order === "desc" ? y.seq - x.seq : x.seq - y.seq)),
    },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
    send: async () => ({}),
    stop: async ({ threadId }: { threadId: string }) => {
      statusAtStop.push(store.byThreadId(threadId)?.status ?? "none");
      event(threadId, "system/thread/interrupted", { reason: "manual-stop" });
      dtos.get(threadId)!.status = "idle";
      return {};
    },
    output: async ({ threadId }: { threadId: string }) => ({ output: outputs.get(threadId) ?? null }),
    update: async () => ({}),
    list: async () => [],
    getPluginMetadata: async () => null,
    spawn: async (a: any) => {
      spawns.push(a);
      const id = `exec-${spawns.length}`;
      dtos.set(id, { id, status: "active", archivedAt: null, deletedAt: null, parentThreadId: COORD, title: a.title } as WatchdogThreadDto);
      return { id };
    },
  };
  const cmd = createCmd();
  const enqueue = createDelegateQueue();
  const steps = {
    store, bbCli: cli, threads, cmd, log, t: T_RU, repoRoot: repo.dir,
    publicEgress: runtime,
    primaryHostId: async () => "host-local",
    localHostId: () => "host-local",
    now: () => clock,
    policy: () => load.policy,
    ...(opts.noDeniedCallback ? {} : { onPublicEgressDenied: (id: number) => void wd.onPublicEgressDenied(id) }),
  };
  const wd = createWatchdog({
    store, bbCli: cli, threads, cmd, log, enqueue, now: () => clock,
    publicEgress: runtime,
    resolveRepoRoot: async () => repo.dir,
    loadPolicy: async () => load,
    dispatch: (row: any, o: any) => dispatchToRoute(row, o ?? {}, steps as never),
    finalize: (row: any) => finishDispatchSteps(row, steps as never),
    retrySetup: (row: any) => retrySetupSteps(row, steps as never),
    round: {
      environment: async () => null,
      git: async (r: string, args: string[]) => (await cmd.run("git", ["-C", r, ...args])).stdout,
      gitResult: async (r: string, args: string[]) => cmd.run("git", ["-C", r, ...args]),
    },
  } as never);

  t.after(async () => {
    for (const round of runtime.activeRounds.values()) await destroySnapshotSandbox(round.sandbox);
    await runtime.stop();
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    registerSandboxProber(null);
    recordSandboxProbe(null);
  });

  return {
    repo, modelsJsonPath, policyText, threads, runtime, store, wd, spawns, calls, logs, upstream, statusAtStop, inserted, task, event, outputs, dtos, steps, port, load, cli, cmd, projectId,
    advance: (ms: number) => { clock += ms; },
    delegate: (params: Record<string, unknown> = {}) =>
      runDelegate({
        taskKey: TASK, level: "simple",
        caller: { threadId: COORD, parentThreadId: null, title: "coord", originPluginId: null, projectId } as never,
        ...params,
      }, {
        ...steps,
        loadPolicy: async () => load,
        probes: { delegationByThreadId: () => undefined, hasFreshDispatching: () => false, roleByThreadId: () => undefined },
      } as never),
    rows: () => store.delegationsByTask(TASK).slice().sort((a, b) => a.id - b.id),
    /** A clean finished turn, then the idle event. */
    finish: async (threadId: string, report: string) => {
      event(threadId, "turn/started");
      event(threadId, "turn/completed", { status: "completed" });
      outputs.set(threadId, report);
      dtos.get(threadId)!.status = "idle";
      await wd.onThreadIdle(dtos.get(threadId)!);
    },
    quota: async (threadId: string) => {
      dtos.get(threadId)!.status = "error";
      await wd.onTurnFailed({ threadId, errorInfo: { category: "rate-limit" } });
    },
    ask: (token: string, content: string) =>
      fetch(`http://127.0.0.1:${port}/gw/a6api/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bb-egress": `${EGRESS_EXTENSION_VERSION}:${token}` },
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "go" }, { role: "tool", tool_call_id: "c1", content }] }),
      }),
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const code = (expected: string) => (e: unknown) => {
  assert.equal((e as { code?: string }).code, expected, String(e));
  return true;
};
/** The one active round, plus what its cleanup must leave behind. */
function activeRound(h: Harness) {
  assert.equal(h.runtime.activeRounds.size, 1);
  const round = [...h.runtime.activeRounds.values()][0]!;
  assert.ok(existsSync(round.sandbox.sandboxDir) && existsSync(round.launchFilePath));
  assert.ok(h.runtime.guard.hasActiveSession(round.token));
  return {
    round,
    assertGone: () => {
      assert.equal(h.runtime.activeRounds.size, 0);
      assert.equal(h.runtime.guard.hasActiveSession(round.token), false);
      assert.equal(existsSync(round.sandbox.sandboxDir), false);
      assert.equal(existsSync(round.launchFilePath), false);
    },
  };
}

// ── B1 + B5: the whole round of a private project ───────────────────

test("B1: a private project from publicEgress.projects runs delegate → spawn → idle → done behind the guard", async (t) => {
  const h = await harness(t, { chain: ["guarded", "trusted"], task: { description: `Change mode to 3 in src/app.ts. See ${TASK}, ${COORD}.` } });
  const res = await h.delegate({ instructions: "Keep the second export." });
  assert.equal(res.route, "guarded");
  assert.equal(res.executionMode, "snapshot-sandbox");
  const { round, assertGone } = activeRound(h);

  const spawn = h.spawns[0]!;
  assert.equal(spawn.title, "public · 1");
  assert.deepEqual(spawn.environment, {
    type: "host", hostId: "host-local", workspace: { type: "unmanaged", path: round.sandbox.sandboxDir },
  });
  assert.match(spawn.prompt, /Keep the second export\./);
  for (const leak of ["INTERNAL-", TASK, COORD, h.projectId, h.repo.dir]) {
    assert.equal(spawn.prompt.includes(leak), false, `packet carries ${leak}`);
  }

  // B5: closed files are cut whatever they contain.
  const inSnapshot = (rel: string) => existsSync(path.join(round.sandbox.sandboxDir, rel));
  for (const rel of ["server.pem", "certs/nested.key", "secrets/plain.txt", "deploy/id_ed25519", ".netrc", "private/plan.md"]) {
    const text = inSnapshot(rel) ? await readFile(path.join(round.sandbox.sandboxDir, rel), "utf8") : "";
    assert.equal(text, "", `${rel} reached the snapshot`);
  }
  assert.ok(inSnapshot("src/app.ts"));

  // B4: both assessments are built from the same parts.
  const row = h.rows()[0]!;
  const first = attachPublicEgress(h.inserted[0]);
  assert.ok(first?.sha256);
  assert.equal(attachPublicEgress(row.attach)?.sha256, first.sha256);
  assert.equal(h.logs.filter((l) => l.startsWith("public-egress: assessed")).length, 2);

  await writeFile(path.join(round.sandbox.sandboxDir, "src/app.ts"), "export const mode = 3;\nexport const keep = 2;\n");
  await h.finish(res.threadId!, "Mode is 3 now.");
  const done = h.rows()[0]!;
  assert.equal(done.status, "done");
  assert.equal(done.result_branch, "bb/demo-1-public-1");
  assert.match(await h.repo.git("show", `${done.result_sha}:src/app.ts`), /mode = 3/);
  assert.equal(await h.repo.git("rev-parse", `${done.result_sha}^`), h.repo.head);
  assertGone();
});

test("B1/T19: the early gate refuses when the guard is down, and nothing is spawned", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  await h.runtime.guard.stop();
  await assert.rejects(h.delegate(), code("sandbox-unavailable"));
  assert.equal(h.spawns.length, 0);
});

test("B1: overlapping policy syncs keep one listener instead of reporting port-busy", async () => {
  const runtime = createPublicEgressRuntime();
  const policy = { publicEgress: { gateways: ["a6api"], projects: [], port: await freePort() } } as never;
  await Promise.all([runtime.syncPolicy(policy), runtime.syncPolicy(policy)]);
  assert.equal(runtime.guard.getStatus().status, "listening");
  await runtime.stop();
  await runtime.syncPolicy(policy);
  assert.equal(runtime.guard.getStatus().status, "stopped", "a disposed runtime never listens again");
});

test("B5: createSnapshotSandbox with redactFiles drops built-in closed paths and lists them in the manifest", async () => {
  const repo = await makeRepo();
  const handle = await createSnapshotSandbox({
    repoRoot: repo.dir, baseSha: repo.head, taskKey: TASK, dlp: createDlpEngine({}), redactFiles: true,
  });
  try {
    const closed = (handle.redactedExcludedFiles ?? []).filter((f) => f.reason === "closed-path").map((f) => f.path);
    // `.env.example` is no closed path (§64.3 п.2).
    assert.deepEqual(closed.sort(), [".netrc", "certs/nested.key", "deploy/id_ed25519", "secrets/plain.txt", "server.pem"]);
    for (const rel of closed) assert.equal(existsSync(path.join(handle.sandboxDir, rel)), false);
  } finally {
    await destroySnapshotSandbox(handle);
  }
});

// ── B2: every launch point assesses and closes `public` ──────────────

const BLOCKED = { description: `Use ${S.unmaskedToken} for the registry.` };

test("B2a: a quota on the trusted route reissues a clean task behind the guard (no false assessment-missing)", async (t) => {
  const h = await harness(t, { chain: ["trusted", "guarded"] });
  const res = await h.delegate();
  assert.equal(res.route, "trusted");
  assert.equal(attachPublicEgress(h.rows()[0]!.attach), null);
  await h.quota(res.threadId!);
  const [, next] = h.rows();
  assert.equal(next?.route, "guarded");
  assert.equal(next?.status, "running");
  assert.equal(attachPublicEgress(next!.attach)?.verdict !== "blocked", true);
  assert.equal(h.spawns[1]!.title, "public · 1");
  activeRound(h);
});

test("B2/T16: a blocked packet never slips to the next public route in the watchdog reissue", async (t) => {
  const h = await harness(t, { chain: ["trusted", "guarded", "other", "trusted2"], project: "public", task: BLOCKED });
  await h.quota((await h.delegate()).threadId!);
  assert.deepEqual(h.rows().map((r) => r.route), ["trusted", "trusted2"]);
  assert.equal(h.spawns.length, 2);
});

test("B2/T17: without a trusted route the reissue is refused with public-egress-blocked", async (t) => {
  const h = await harness(t, { chain: ["trusted", "guarded", "other"], project: "public", task: BLOCKED });
  await h.quota((await h.delegate()).threadId!);
  assert.equal(h.rows().length, 1);
  assert.equal(h.spawns.length, 1);
  const refusal = h.store.findSetupError(h.rows()[0]!, "public-egress-blocked");
  assert.match(refusal?.message ?? "", /residual-finding/);
  assert.equal(refusal!.message.includes(S.unmaskedToken), false);
});

test("B2b: --preset behind the guard is assessed: a clean task starts, a blocked one is refused", async (t) => {
  const clean = await harness(t, { chain: ["trusted"] });
  const res = await clean.delegate({ preset: "p-guard" });
  assert.equal(res.route, "preset:p-guard");
  assert.equal(clean.spawns[0]!.title, "public · 1");
  const blocked = await harness(t, { chain: ["trusted"], task: BLOCKED });
  await assert.rejects(blocked.delegate({ preset: "p-guard" }), code("public-egress-blocked"));
  assert.equal(blocked.spawns.length, 0);
});

for (const [name, task, expected] of [
  ["a clean task advances behind the guard", {}, "guarded"],
  ["a blocked packet skips every public route", BLOCKED, "trusted2"],
] as const) {
  test(`B2b/T20: busy-route advance — ${name}`, async (t) => {
    const h = await harness(t, {
      chain: ["trusted", "guarded", "other", "trusted2"], project: "public", task,
      policy: { routes: { ...ROUTES, trusted: { ...ROUTES.trusted, maxActive: 1, routeBusyWaitSeconds: 5 } } },
    });
    const holder = h.store.insert({
      taskKey: "DEMO-2", coordinatorThreadId: COORD, projectId: h.projectId, level: "simple",
      route: "trusted", preset: "p-trusted", provider: "claude-code",
    } as never);
    h.store.setThreadInfo(holder.id, "holder");
    h.store.setStatus(holder.id, "running");
    assert.equal((await h.delegate()).status, "queued");
    h.advance(6_000);
    await dispatchToRoute(h.rows()[0]!, {}, h.steps as never);
    assert.equal(h.rows()[0]!.route, expected);
    assert.equal(h.rows()[0]!.status, "running");
  });
}

async function runQueue(h: Harness, level: string, route: string) {
  h.store.insertTask({
    taskKey: TASK, projectId: h.projectId, coordinatorThreadId: COORD, route, level, confirmationMode: "auto",
  } as never);
  h.store.saveSpecContract({
    taskKey: TASK, projectId: h.projectId, kind: "mechanical", mechanicalBasis: "rename", approvalId: `appr:${h.projectId}:${TASK}`,
  });
  const launches: any[] = [];
  await runRunQueue({
    store: h.store, policy: h.load.policy, routePolicy: () => h.load, bbCli: h.cli, cmd: h.cmd,
    publicEgress: h.runtime, workGraphMode: "strict", repoRoot: h.repo.dir, t: T_RU, log: { warn: (m: string) => void h.logs.push(m), info: () => {} },
    dispatchNode: async (_task: unknown, _node: unknown, launch: unknown) => void launches.push(launch),
  } as never);
  return { launches, task: h.store.getTask(TASK)! };
}

test("B2c/T17, T20: run-queue admits a clean task, blocks a blocked one and keeps no-code nodes off the guard", async (t) => {
  const clean = await runQueue(await harness(t, { chain: ["guarded"] }), "simple", "simple");
  assert.notEqual(clean.task.status, "blocked");
  assert.deepEqual(clean.launches.map((l) => l.executionMode), ["snapshot-sandbox"]);

  const h = await harness(t, { chain: ["guarded", "other"], project: "public", task: BLOCKED });
  const blocked = await runQueue(h, "simple", "simple");
  assert.equal(blocked.task.status, "blocked");
  assert.equal(h.store.listTransitions(TASK).at(-1)?.reason, "public-egress-blocked");
  assert.equal(blocked.launches.length, 0);

  const research = await runQueue(await harness(t, { chain: ["guarded", "trusted"] }), "research", "research");
  assert.deepEqual(research.launches.map((l) => l.executionMode), ["standard"]);
});

// ── B3: the end of a round ───────────────────────────────────────────

test("B3/T21: every terminal transition revokes the token and removes the snapshot", async (t) => {
  const ends: [string, (h: Harness, threadId: string) => Promise<unknown>, string, boolean][] = [
    ["cancelled", (h, id) => h.wd.onThreadGone(h.dtos.get(id)!, "archived"), "cancelled", true],
    ["quota without a successor", (h, id) => h.quota(id), "quota", true],
    ["final failure without autoFallback", (h, id) => h.wd.onThreadFailed(h.dtos.get(id)!, "agent crashed"), "failed", false],
  ];
  for (const [name, end, status, autoFallback] of ends) {
    await t.test(name, async () => {
      const h = await harness(t, { chain: ["guarded"], autoFallback });
      const { threadId } = await h.delegate();
      const { round, assertGone } = activeRound(h);
      h.event(threadId!, "turn/started");
      if (status === "failed") h.store.addSetupError(h.rows()[0]!.id, "errored-resume-sent", "1");
      await end(h, threadId!);
      assert.equal(h.rows()[0]!.status, status);
      assertGone();
      assert.equal((await h.ask(round.token, "hi")).status, 403);
      assert.equal(h.upstream.length, 0);
      // A late turn never lifts a round whose token and snapshot are gone.
      assert.equal(h.store.revive(h.rows()[0]!.id), false);
    });
  }
});

for (const noDeniedCallback of [false, true]) {
  test(`B3/T26: refused content fails the round and reissues only on trusted (${noDeniedCallback ? "watchdog pass" : "guard callback"})`, async (t) => {
    const h = await harness(t, { chain: ["guarded", "other", "trusted", "trusted2"], project: "public", noDeniedCallback });
    const { threadId } = await h.delegate();
    const { round, assertGone } = activeRound(h);
    h.event(threadId!, "turn/started");
    assert.equal((await h.ask(round.token, `value ${S.unmaskedToken}`)).status, 403);
    assert.equal(h.upstream.length, 0);
    // Our own stop leaves a manual interrupt: it must not read as a cancel.
    await h.wd.onThreadIdle({ ...h.dtos.get(threadId!)!, status: "idle" } as WatchdogThreadDto);
    const [first, second] = h.rows();
    assert.equal(first!.status, "reissued");
    assert.equal(h.store.findSetupError(first!, "outcome-detail")?.message, "public-egress-denied");
    if (!noDeniedCallback) assert.equal(h.statusAtStop[0], "failed", "status first, then the stop");
    assertGone();
    assert.equal(second!.route, "trusted");
    assert.equal(isPublicEgressDenied(second!.attach), true);
    assert.equal(attachZeroLeakLaunch(second!.attach).executionMode, "standard");
    // The mark is inherited: the next reissue is trusted as well.
    await h.quota(second!.thread_id!);
    assert.deepEqual(h.rows().map((r) => r.route), ["guarded", "trusted", "trusted2"]);
  });
}

test("B3/T37: a round without a patch is done without result_sha and carries the no-commits doubt", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  const { threadId } = await h.delegate({ from: h.repo.head });
  const { assertGone } = activeRound(h);
  await h.finish(threadId!, "Nothing to change.");
  const row = h.rows()[0]!;
  assert.equal(row.status, "done");
  assert.equal(row.result_sha, null);
  assert.equal(h.store.findSetupError(row, "round-problems")?.message, T_RU("wd.noCommits"));
  assertGone();
});

test("B3/T39: the orphan sweep removes only snapshots launched through its own guard port", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  await h.delegate();
  const { round } = activeRound(h);
  const other = createPublicEgressRuntime();
  assert.equal(await other.cleanupOrphanedSnapshots(), 0, "a server without gateways owns none");
  await other.syncPolicy({ publicEgress: { gateways: ["a6api"], projects: [], port: await freePort() } } as never);
  await other.cleanupOrphanedSnapshots();
  await other.stop();
  assert.ok(existsSync(round.launchFilePath) && existsSync(round.sandbox.sandboxDir));
  h.runtime.activeRounds.clear(); // a restarted plugin remembers no rounds
  await h.runtime.cleanupOrphanedSnapshots();
  assert.equal(existsSync(round.launchFilePath) || existsSync(round.sandbox.sandboxDir), false);
});

test("B1/B3: server.ts wires the guard into delegate and cancel", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  await h.runtime.stop(); // the plugin's own guard takes the port
  const env = {
    NODE_ENV: "test", // keeps the prober registered by the harness
    PI_GATEWAYS_MODELS_JSON: h.modelsJsonPath,
    BB_PI_EXTENSIONS_DIR: path.join(makeTempDir("pub-e2e-ext-"), "ext"),
  };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const host = createFakePluginHost({
    pluginId: "orchestrator", dataDir: makeTempDir("pub-e2e-data-"),
    settings: { policy: h.policyText, language: "ru" },
    agentSkillIds: ["orchestrator-setup", "orchestrator-coordinator", "orchestrator-setup-ru", "orchestrator-coordinator-ru"],
    sdk: {
      threads: {
        ...h.threads,
        get: async ({ threadId }: { threadId: string }) =>
          h.dtos.get(threadId) ?? {
            id: threadId, parentThreadId: null, title: "coord", titleFallback: null,
            originPluginId: null, projectId: h.projectId, environmentId: "e-main",
          },
      },
      system: { config: async () => ({ primaryHostId: "host-local" }) },
    } as never,
  });
  t.after(async () => {
    await host.harness.dispose();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await createPlugin(host.bb, {
    bbCli: {
      run: async (args) => {
        const key = args.join(" ");
        if (key.startsWith("environment show")) return ok({ id: "e-main", path: h.repo.dir });
        if (key.startsWith("tasks preset list")) {
          return ok({ presets: Object.entries(PRESETS).map(([name, p]) => ({ name, id: name, ...p })) });
        }
        if (key.startsWith("provider-retry")) return ok({ retries: [] });
        return h.cli.run(args);
      },
    },
  });
  const run = async (...args: string[]) => {
    const res = await host.harness.runCli([...args, "--json"], { threadId: COORD });
    assert.equal(res.exitCode, 0, res.stdout || res.stderr);
    return JSON.parse(res.stdout);
  };
  const { delegationId } = await run("delegate", TASK, "--level", "simple");
  const dir: string = h.spawns[0]!.environment.workspace.path;
  assert.equal(h.spawns[0]!.title, "public · 1");
  assert.ok(existsSync(dir) && existsSync(`${dir}.launch.json`));
  await run("cancel", String(delegationId));
  assert.equal(existsSync(dir) || existsSync(`${dir}.launch.json`), false);
});

// ── B4: the packet ───────────────────────────────────────────────────

test("B4/T10: an attachment DTO without a local path is downloaded; an unreadable one blocks", async (t) => {
  const h = await harness(t, {
    chain: ["guarded"], attachments: [{ id: "att1", fileName: "notes.txt", mime: "text/plain" }],
    files: { att1: "attached guidance\n" },
  });
  await h.delegate();
  assert.match(h.spawns[0]!.prompt, /### Attachment: notes\.txt\n\nattached guidance/);
  for (const [attachment, files, reason] of [
    [{ id: "att2", fileName: "notes.txt" }, {}, "scan-failed"],
    [{ fileName: "notes.txt" }, {}, "scan-failed"],
    [{ id: "att3", fileName: "shot", mime: "image/png" }, { att3: "x" }, "attachment-not-text"],
    [{ id: "att4", fileName: "blob.txt" }, { att4: Buffer.from([0xff, 0xfe, 0x41]) }, "attachment-not-text"],
  ] as const) {
    const bad = await harness(t, { chain: ["guarded"], attachments: [attachment], files });
    await assert.rejects(bad.delegate(), (e: any) => {
      assert.equal(e.code, "public-egress-blocked");
      assert.deepEqual(e.details.reasons, [reason]);
      return true;
    });
    assert.equal(bad.spawns.length, 0);
  }
});

test("B4: the contract's spec section is in the packet; the first and the pre-spawn SHA-256 match", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  h.store.saveSpecContract({
    taskKey: TASK, projectId: h.projectId, kind: "behavior_change",
    specPath: "docs/spec.md", specSha: h.repo.head, specSection: "§2", approvalId: "appr:demo",
  });
  await h.delegate({ instructions: "Follow the contract." });
  const { prompt } = h.spawns[0]!;
  assert.match(prompt, /contract text[\s\S]*detail text/);
  assert.equal(/intro text|rest text/.test(prompt), false);
  assert.equal(attachPublicEgress(h.rows()[0]!.attach)?.sha256, attachPublicEgress(h.inserted[0])?.sha256);
});

test("B4/T13: a secret added between the assessment and the spawn changes the SHA-256 and stops the launch", async (t) => {
  const h = await harness(t, { chain: ["guarded"] });
  const insert = h.store.insert;
  h.store.insert = (input) => {
    h.task.description = BLOCKED.description;
    return insert(input);
  };
  await assert.rejects(h.delegate(), code("public-egress-blocked"));
  assert.equal(h.spawns.length, 0);
  const row = h.rows()[0];
  if (row) assert.notEqual(attachPublicEgress(row.attach)?.sha256, attachPublicEgress(h.inserted[0])?.sha256);
});

test("B4: extractSpecSections matches exact numbers, skips code fences and unknown names", () => {
  const md = "## 2. A\n\na\n\n```sh\n## 2.1 fenced\n```\n\n## 2.10 B\n\nb\n\n## 21 C\n\nc\n";
  assert.deepEqual(extractSpecSections(md, "§2").map((s) => s.heading), ["2. A"]);
  assert.match(extractSpecSections(md, "§2")[0]!.content, /fenced/);
  assert.deepEqual(extractSpecSections(md, "§2.1, 2.10; 9"), [{ heading: "2.10 B", content: "b" }]);
});

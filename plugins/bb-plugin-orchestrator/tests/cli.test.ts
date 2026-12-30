import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { makeTempDir } from "./helpers/temp.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { CoordinatorWorktreeStore, DelegationStore } from "../src/store.js";
import type { CmdRunner } from "../src/cmd.js";
import { createPlugin } from "../server.js";
import { recordSandboxProbe } from "../src/zero-leak-sandbox.js";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  limits: { maxActive: 5 },
  levels: { simple: { chain: ["simple"] } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function fakeCli(respond?: (args: string[]) => BbCliResult | undefined): {
  cli: BbCli;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    cli: {
      run: async (args) => {
        calls.push(args);
        const custom = respond?.(args);
        if (custom) return custom;
        const key = args.join(" ");
        if (key.startsWith("tasks preset list"))
          return ok(JSON.stringify({ presets: [{ name: "simple", id: "p1" }] }));
        if (key.startsWith("tasks preset show"))
          return ok(
            JSON.stringify({
              preset: {
                providerId: "acp-opencode",
                modelId: "m1",
                reasoningLevel: "medium",
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            }),
          );
        if (key.startsWith("tasks show"))
          return ok(
            JSON.stringify({
              task: {
                id: "task-1",
                key: args[2] ?? "PLUG-1",
                title: "do it",
                status: "in_progress",
              },
              project: { name: "p", linkedBbProjectId: "proj_bb" },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
          );
        if (key.startsWith("thread show"))
          return ok(
            JSON.stringify({
              thread: {
                parentThreadId: "thr_coord",
                parentNotifications: "auto",
                visibility: "hidden",
              },
            }),
          );
        if (key.startsWith("provider-retry status"))
          return ok(JSON.stringify({ retries: [] }));
        return ok();
      },
    },
  };
}

async function hostWith(
  settings: Record<string, string | boolean> = {},
  cli: BbCli = fakeCli().cli,
  sdk: NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"] = {},
  now?: () => number,
  cmd?: CmdRunner,
  dataDir = makeTempDir("orch-cli-"),
) {
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    // The SDK default "/tmp/bb-fake-data-dir" is shared by every test
    // process on the machine — release's assertInstalledHookFresh reads
    // `<dataDir>/plugins/orchestrator/git-hooks`, so another run's
    // leftover (or a parallel process's mid-write) hooks make the release
    // test fail before `tasks show` is ever called.
    dataDir,
    settings: { policy: POLICY_TEXT, language: "ru", ...settings },
    agentSkillIds: [
        "orchestrator-setup",
        "orchestrator-coordinator",
        "orchestrator-setup-ru",
        "orchestrator-coordinator-ru",
      ],
    sdk,
  });
  await createPlugin(host.bb, {
    bbCli: cli,
    ...(now ? { now } : {}),
    ...(cmd ? { cmd } : {}),
  });
  return host;
}

test("empty policy reports needs-configuration at load", async () => {
  const host = await hostWith({ policy: "" });
  assert.ok(host.harness.needsConfigurationMessages.length > 0);
  assert.match(
    host.harness.needsConfigurationMessages[0] ?? "",
    /policy|политика/i,
  );
});

test("release timing warnings are logged at startup and appear in both status formats", async () => {
  const host = await hostWith({
    release: JSON.stringify({
      defaults: { timing: { prepareMinutes: 20, checksMinutes: 25 } },
    }),
  });
  const path = "defaults.timing.prepareMinutes";
  const warnings = host.harness.logEntries.filter(
    (entry) => entry.level === "warn" && entry.message.includes(path),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!.message, /20.*25.*30/);
  const text = await host.harness.runCli(["status"]);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /defaults\.timing\.prepareMinutes: .*20.*25.*30/);
  const json = await host.harness.runCli(["status", "--json"]);
  assert.equal(json.exitCode, 0);
  const { releaseWarnings } = JSON.parse(json.stdout);
  assert.equal(releaseWarnings.length, 1);
  assert.equal(releaseWarnings[0].path, path);
  assert.match(releaseWarnings[0].message, /20.*25.*30/);
});

test("PLUG-630 (keepalive §36.15 п.2) status --json: keepAlive.judge, a bad address by name only, no key", async () => {
  const judgeKey = ["cli", "judge", "key"].join("-");
  const read = async (settings: Record<string, string>) => {
    const host = await hostWith(settings);
    const json = await host.harness.runCli(["status", "--json"]);
    const text = await host.harness.runCli(["status"]);
    assert.equal(json.exitCode, 0);
    const shown = json.stdout + text.stdout + JSON.stringify(host.harness.logEntries);
    assert.ok(!shown.includes(judgeKey) && !shown.includes("gateway.example"), "neither the key nor the address");
    return JSON.parse(json.stdout).keepAlive;
  };
  assert.deepEqual((await read({})).judge, { configured: false }, "the default address without a key");
  assert.deepEqual((await read({ decisionApiKey: judgeKey })).judge, { configured: true });
  const bad = await read({ decisionApiKey: judgeKey, decisionGatewayUrl: "http://gateway.example/v1/decisions" });
  assert.deepEqual(bad.errors, ["decisionGatewayUrl: invalid"]);
});

test("PLUG-555 §44.3: omitted prepareMinutes with checksMinutes=25 produces no warnings in startup or status", async () => {
  const host = await hostWith({
    release: JSON.stringify({
      defaults: { timing: { checksMinutes: 25 } },
    }),
  });
  const prepareWarnings = host.harness.logEntries.filter(
    (entry) => entry.level === "warn" && entry.message.includes("prepareMinutes"),
  );
  assert.equal(prepareWarnings.length, 0);
  const text = await host.harness.runCli(["status"]);
  assert.equal(text.exitCode, 0);
  assert.ok(!text.stdout.includes("prepareMinutes"), text.stdout);
  const json = await host.harness.runCli(["status", "--json"]);
  assert.equal(json.exitCode, 0);
  const { releaseWarnings } = JSON.parse(json.stdout);
  assert.equal(releaseWarnings.length, 0);
});

test("status shows active and recent release diagnostics for the selected coordinator", async () => {
  const host = await hostWith();
  const store = new DelegationStore(host.bb.storage.database());
  const insert = (taskKey: string, coordinatorThreadId: string) => store.insertRelease({
    taskKey,
    projectId: "proj_main",
    coordinatorThreadId,
    repoPath: "/repo",
    branch: "work",
    targetAction: "push",
    targetBranch: "main",
  });
  const active = insert("PLUG-1", "thr_a");
  const failed = insert("PLUG-2", "thr_a");
  const other = insert("PLUG-3", "thr_b");
  store.updateRelease(active.id, { stage: "checks", lastOutputLine: "tests running" });
  const error = "выкладка остановилась на шаге проверки проекта; последняя строка: «test hung»";
  store.updateRelease(failed.id, {
    status: "failed",
    stage: "checks",
    lastOutputLine: "test hung",
    error,
  });
  const caller = { threadId: "thr_a" };

  const text = await host.harness.runCli(["status"], caller);
  assert.equal(text.exitCode, 0);
  assert.ok(text.stdout.includes("PLUG-1 status=auditing stage=checks"));
  assert.ok(text.stdout.includes("PLUG-2 status=failed stage=checks"));
  assert.ok(text.stdout.includes("last_output_line: test hung"));
  assert.ok(text.stdout.includes(`error: ${error}`));
  assert.ok(!text.stdout.includes("PLUG-3"));

  const json = await host.harness.runCli(["status", "--json"], caller);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout).releases, [
    { id: failed.id, task_key: "PLUG-2", status: "failed", stage: "checks", last_output_line: "test hung", error },
    { id: active.id, task_key: "PLUG-1", status: "auditing", stage: "checks", last_output_line: "tests running", error: null },
  ]);
  const explicit = await host.harness.runCli(["status", "--coordinator", "thr_b", "--json"], caller);
  assert.deepEqual(JSON.parse(explicit.stdout).releases.map((row: { id: number }) => row.id), [other.id]);
  const all = await host.harness.runCli(["status", "--all", "--json"], caller);
  assert.deepEqual(JSON.parse(all.stdout).releases.map((row: { id: number }) => row.id), [other.id, failed.id, active.id]);
});

test("delegation status and show keep preset instructions and repository binding internal", async () => {
  const host = await hostWith();
  const store = new DelegationStore(host.bb.storage.database());
  const caller = { threadId: "thr_c" };
  const row = store.insert({
    taskKey: "PLUG-1", coordinatorThreadId: caller.threadId, level: "release-audit",
    route: "simple", preset: "simple", provider: "acp-opencode",
    attach: JSON.stringify({
      preset_snapshot: { instructions: "PRIVATE_PRESET_FIXTURE" },
      release_repo_binding: { origin: "https://fixture:PRIVATE_ORIGIN_FIXTURE@example.test/repo" },
    }),
  });
  const tool = await host.harness.callAgentTool("orchestrator_status", {}, caller);
  assert.equal(typeof tool, "string");
  const cli = await host.harness.runCli(["status", "--json"], caller);
  const detail = await host.harness.runCli(["show", String(row.id), "--json"], caller);
  assert.equal(cli.exitCode, 0);
  assert.equal(detail.exitCode, 0);
  for (const raw of [String(tool), cli.stdout, detail.stdout]) {
    const report = JSON.parse(raw);
    assert.equal(report.ok, true);
    const entry = report.delegation ?? report.delegations[0];
    assert.equal(entry.id, row.id);
    assert.equal(entry.status, row.status);
    assert.ok(!Object.hasOwn(entry, "attach"));
    assert.doesNotMatch(raw, /preset_snapshot|release_repo_binding|PRIVATE_PRESET_FIXTURE|PRIVATE_ORIGIN_FIXTURE|example\.test/);
  }
});

test("configure wires the registered tools for a coordinator thread", async () => {
  const host = await hostWith();
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({}),
  );
  assert.deepEqual(
    resolved.tools.map((t) => t.name).sort(),
    [
      "orchestrator_cancel",
      "orchestrator_delegate",
      "orchestrator_helper",
      "orchestrator_kb",
      "orchestrator_merge",
      "orchestrator_status",
      "orchestrator_tell",
    ],
  );
  assert.match(resolved.instructions ?? "", /delegate/);
});

test("configure gives an executor-shaped thread nothing", async () => {
  const host = await hostWith();
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { parentThreadId: "thr_parent" },
    }),
  );
  assert.deepEqual(resolved.tools, []);
  assert.equal(resolved.instructions, null);
});

test("CLI delegate from an executor thread is refused not-a-coordinator", async () => {
  const host = await hostWith({}, fakeCli().cli, {
    threads: {
      get: async () => ({
        id: "thr_exec",
        parentThreadId: "thr_coord",
        title: "PLUG-1 · do it",
        titleFallback: null,
        originPluginId: "tasks",
        projectId: "proj_main",
      }),
    },
  });
  const res = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_exec" },
  );
  assert.equal(res.exitCode, 1);
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    error: { code: string };
  };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "not-a-coordinator");
});

test("CLI delegate without a calling thread is refused", async () => {
  const host = await hostWith();
  const res = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    {},
  );
  assert.equal(res.exitCode, 1);
  const body = JSON.parse(res.stdout) as { error: { code: string } };
  assert.equal(body.error.code, "no-caller-thread");
});

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    return await fn();
  } finally {
    if (prev !== undefined) process.env.BB_THREAD_ID = prev;
    else delete process.env.BB_THREAD_ID;
  }
}

function makeRealGitRepo(prefix: string): { root: string; repo: string; bare: string } {
  const root = makeTempDir(prefix);
  const bare = join(root, "origin.git");
  const repo = join(root, "repo");
  mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", bare], { stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "push", "-u", "origin", "main"], { stdio: "ignore" });
  return { root, repo: realpathSync(repo), bare };
}

function makeCountingRealGit(): { cmd: CmdRunner; fetchCalls: string[][] } {
  const fetchCalls: string[][] = [];
  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args.includes("fetch")) {
        fetchCalls.push([...args]);
      }
      const res = spawnSync(file, args, {
        cwd: opts?.cwd,
        encoding: "utf8",
        input: opts?.stdin,
      });
      return {
        exitCode: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    },
  };
  return { cmd, fetchCalls };
}

function projectEntry(id: string, path: string, hostId = "host_1") {
  return {
    id,
    name: id,
    sources: [{ type: "local_path", path, hostId, isDefault: true }],
  };
}

test("PLUG-406 r2 / PLUG-495: CLI worktree create --target must be a non-empty branch name", async () => {
  await asOwner(async () => {
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {},
    );
    const res = await host.harness.runCli(
      ["worktree", "create", "--target", "", "--json"],
      {},
    );
    assert.equal(res.exitCode, 1);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      error: { code: string };
    };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "invalid-arguments");
  });
});

test("PLUG-406 r2 / PLUG-495: CLI worktree create --target refuses option-like branch names", async () => {
  await asOwner(async () => {
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {},
    );
    const res = await host.harness.runCli(
      ["worktree", "create", "--target", "-bad-branch", "--json"],
      {},
    );
    assert.equal(res.exitCode, 1);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      error: { code: string };
    };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "invalid-arguments");
  });
});

test("PLUG-406 r3 / PLUG-495: CLI worktree create --target without a value is refused", async () => {
  await asOwner(async () => {
    const spawned: { prompt?: string }[] = [];
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        threads: {
          spawn: async (a: { prompt?: string }) => {
            spawned.push(a);
            return { id: "thr_new", environmentId: "env_new" };
          },
          list: async () => [],
          update: async () => ({}),
        },
      },
    );
    const res = await host.harness.runCli(["worktree", "create", "--target"], {});
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr ?? "", /invalid-arguments/);
    assert.equal(spawned.length, 0, "refusal happens before any spawn");
  });
});

test("PLUG-406 r3 / PLUG-495: CLI worktree create error details reach text and --json and roll back thread via stop+archive", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-err-");
    const { cmd } = makeCountingRealGit();
    const stopped: string[] = [];
    const archived: string[] = [];
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli((args) => {
        const key = args.join(" ");
        if (key === "environment show env_new --json") {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: "environment_not_found" },
            }),
            stderr: "",
          };
        }
        return undefined;
      }).cli,
      {
        projects: { list: async () => [projectEntry("proj_main", repo)] },
        threads: {
          spawn: async () => ({ id: "thr_new", environmentId: "env_new" }),
          stop: async (a: { threadId: string }) => {
            stopped.push(a.threadId);
          },
          archive: async (a: { threadId: string }) => {
            archived.push(a.threadId);
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );

    const res = await host.harness.runCli(["worktree", "create"], { cwd: repo });
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr ?? "", /env-gone/);
    assert.match(res.stderr ?? "", /threadId: thr_new/);
    assert.match(res.stderr ?? "", /envId: env_new/);
    assert.deepEqual(stopped, ["thr_new"]);
    assert.deepEqual(archived, ["thr_new"]);

    const resJson = await host.harness.runCli(["worktree", "create", "--json"], {
      cwd: repo,
    });
    assert.equal(resJson.exitCode, 1);
    const body = JSON.parse(resJson.stdout) as {
      ok: boolean;
      error: { code: string; details?: { threadId?: string; envId?: string } };
    };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "env-gone");
    assert.equal(body.error.details?.threadId, "thr_new");
    assert.equal(body.error.details?.envId, "env_new");
    assert.deepEqual(stopped, ["thr_new", "thr_new"]);
    assert.deepEqual(archived, ["thr_new", "thr_new"]);
  });
});

test("PLUG-406 r3 / PLUG-495: CLI worktree create end-to-end spawns the coordinator and writes the orchestrator role", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-e2e-");
    const wtDir = join(makeTempDir("orch-cli-wt-copy-"), "wt");
    execFileSync("git", ["-C", repo, "worktree", "add", "-b", "bb/coordinator-thr_new", wtDir, "origin/main"], {
      stdio: "ignore",
    });
    const headSha = execFileSync("git", ["-C", repo, "rev-parse", "origin/main"], {
      encoding: "utf8",
    }).trim();
    const { cmd } = makeCountingRealGit();
    const spawned: { prompt?: string }[] = [];
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli((args) => {
        const key = args.join(" ");
        if (key === "environment show env_new --json") {
          return ok(
            JSON.stringify({
              id: "env_new",
              projectId: "proj_main",
              hostId: "host_1",
              path: wtDir,
              branchName: "bb/coordinator-thr_new",
              mergeBaseBranch: "origin/main",
              status: "ready",
              managed: true,
              environmentProviderId: "git-worktree",
              lifecycle: { phase: "active" },
            }),
          );
        }
        return undefined;
      }).cli,
      {
        projects: { list: async () => [projectEntry("proj_main", repo)] },
        threads: {
          spawn: async (a: { prompt?: string }) => {
            spawned.push(a);
            return { id: "thr_new", environmentId: "env_new" };
          },
          stop: async () => ({}),
          archive: async () => ({}),
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );
    const res = await host.harness.runCli(["worktree", "create", "--json"], {
      cwd: repo,
    });
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      threadId: string;
      envId: string;
      branch: string;
      baseSha: string;
      worktreePath: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.threadId, "thr_new");
    assert.equal(body.envId, "env_new");
    assert.equal(body.branch, "bb/coordinator-thr_new");
    assert.equal(body.baseSha, headSha);
    assert.equal(body.worktreePath, wtDir);
    assert.equal(spawned.length, 1, "the coordinator copy was spawned");

    const roleRes = (await host.harness.callRpc("threadRole", {
      threadId: "thr_new",
    })) as { role?: string; source?: string | null };
    assert.equal(roleRes.role, "orchestrator");
    assert.equal(roleRes.source, "delegate");
  });
});

// ── §35.9 (PLUG-495, ADR-0066): worktree create hardening tests ────

test("PLUG-495 §35.9: coordinatorWorktrees=off (default) rejects worktree create for owner and agent before git fetch/spawn", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-off-");
    const { cmd, fetchCalls } = makeCountingRealGit();
    let spawnCalls = 0;
    const host = await hostWith(
      {}, // default coordinatorWorktrees === "off"
      fakeCli().cli,
      {
        projects: { list: async () => [projectEntry("proj_main", repo)] },
        threads: {
          spawn: async () => {
            spawnCalls += 1;
            return { id: "thr_bad", environmentId: "env_bad" };
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );

    for (const ctx of [{ cwd: repo }, { cwd: repo, threadId: "thr_agent" }]) {
      const res = await host.harness.runCli(["worktree", "create", "--json"], ctx);
      assert.equal(res.exitCode, 1);
      const body = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "coordinator-worktrees-disabled");
    }
    assert.equal(spawnCalls, 0);
    assert.equal(fetchCalls.length, 0);
  });
});

test("PLUG-495 §35.9: coordinatorWorktrees=on rejects agent calls (ctx.threadId and BB_THREAD_ID) with permission-denied: owner-only before git fetch/spawn", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-owner-");
    const { cmd, fetchCalls } = makeCountingRealGit();
    let spawnCalls = 0;
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        projects: { list: async () => [projectEntry("proj_main", repo)] },
        threads: {
          spawn: async () => {
            spawnCalls += 1;
            return { id: "thr_bad", environmentId: "env_bad" };
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );

    // 1) ctx.threadId set
    const resCtx = await host.harness.runCli(["worktree", "create", "--json"], {
      cwd: repo,
      threadId: "thr_coord",
    });
    assert.equal(resCtx.exitCode, 1);
    const bodyCtx = JSON.parse(resCtx.stdout) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    assert.equal(bodyCtx.error.code, "permission-denied");
    assert.equal(bodyCtx.error.message, "owner-only");

    // 2) process.env.BB_THREAD_ID set
    process.env.BB_THREAD_ID = "thr_env_agent";
    try {
      const resEnv = await host.harness.runCli(["worktree", "create", "--json"], {
        cwd: repo,
      });
      assert.equal(resEnv.exitCode, 1);
      const bodyEnv = JSON.parse(resEnv.stdout) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      assert.equal(bodyEnv.error.code, "permission-denied");
      assert.equal(bodyEnv.error.message, "owner-only");
    } finally {
      delete process.env.BB_THREAD_ID;
    }

    assert.equal(spawnCalls, 0);
    assert.equal(fetchCalls.length, 0);
  });
});

test("PLUG-495 §35.9: --project validation rejects missing, empty, or dash-prefixed values before SDK/git", async () => {
  await asOwner(async () => {
    let projectsListCalls = 0;
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        projects: {
          list: async () => {
            projectsListCalls += 1;
            return [];
          },
        },
      },
    );

    for (const argv of [
      ["worktree", "create", "--project"],
      ["worktree", "create", "--project", "", "--json"],
      ["worktree", "create", "--project", "-bad", "--json"],
      ["worktree", "create", "--project", "--json"],
    ]) {
      const res = await host.harness.runCli(argv, {});
      assert.equal(res.exitCode, 1, `expected failure for ${argv.join(" ")}`);
      const out = res.stdout || res.stderr || "";
      assert.match(out, /invalid-arguments/);
    }
    assert.equal(projectsListCalls, 0);
  });
});

test("PLUG-495 §35.9: nested git repo (umbrella git or plain dir) and foreign git repo fail with project-repo-mismatch before fetch/spawn", async () => {
  await asOwner(async () => {
    // Case A: umbrella is a git repo with a nested git repo inside
    const { repo: umbrellaGit } = makeRealGitRepo("orch-cli-wt-umb-git-");
    const nestedInGit = join(umbrellaGit, "nested-repo");
    mkdirSync(nestedInGit, { recursive: true });
    execFileSync("git", ["init", "-b", "main", nestedInGit], { stdio: "ignore" });
    const nestedInGitReal = realpathSync(nestedInGit);

    // Case B: umbrella is a plain directory containing a nested git repo
    const umbrellaPlain = realpathSync(makeTempDir("orch-cli-wt-umb-plain-"));
    const nestedInPlain = join(umbrellaPlain, "sub-repo");
    mkdirSync(nestedInPlain, { recursive: true });
    execFileSync("git", ["init", "-b", "main", nestedInPlain], { stdio: "ignore" });
    const nestedInPlainReal = realpathSync(nestedInPlain);

    // Case C: unrelated foreign git repo
    const { repo: foreignRepo } = makeRealGitRepo("orch-cli-wt-foreign-");

    const { cmd, fetchCalls } = makeCountingRealGit();
    let spawnCalls = 0;
    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        projects: {
          list: async () => [
            projectEntry("proj_umb_git", umbrellaGit),
            projectEntry("proj_umb_plain", umbrellaPlain),
          ],
        },
        threads: {
          spawn: async () => {
            spawnCalls += 1;
            return { id: "thr_bad", environmentId: "env_bad" };
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );

    const cases = [
      {
        name: "nested repo inside git umbrella",
        projectId: "proj_umb_git",
        cwd: nestedInGit,
        expectedRepoRoot: nestedInGitReal,
        expectedProjectRepoRoot: umbrellaGit,
      },
      {
        name: "nested repo inside plain umbrella dir",
        projectId: "proj_umb_plain",
        cwd: nestedInPlain,
        expectedRepoRoot: nestedInPlainReal,
        expectedProjectRepoRoot: umbrellaPlain,
      },
      {
        name: "foreign git repo with explicit --project",
        projectId: "proj_umb_git",
        cwd: foreignRepo,
        expectedRepoRoot: foreignRepo,
        expectedProjectRepoRoot: umbrellaGit,
      },
    ];

    for (const tc of cases) {
      const res = await host.harness.runCli(
        ["worktree", "create", "--project", tc.projectId, "--json"],
        { cwd: tc.cwd },
      );
      assert.equal(res.exitCode, 1, tc.name);
      const body = JSON.parse(res.stdout) as {
        ok: boolean;
        error: {
          code: string;
          details?: {
            projectId?: string;
            repoRoot?: string;
            projectRepoRoot?: string;
          };
        };
      };
      assert.equal(body.ok, false, tc.name);
      assert.equal(body.error.code, "project-repo-mismatch", tc.name);
      assert.deepEqual(
        body.error.details,
        {
          projectId: tc.projectId,
          repoRoot: tc.expectedRepoRoot,
          projectRepoRoot: tc.expectedProjectRepoRoot,
        },
        tc.name,
      );
    }
    assert.equal(spawnCalls, 0);
    assert.equal(fetchCalls.length, 0);
  });
});

test("PLUG-495 §35.9: owner call from symlink, subdirectory (auto-detect & --project), and non-git dir with --project succeeds", async () => {
  await asOwner(async () => {
    const { root, repo } = makeRealGitRepo("orch-cli-wt-match-");
    const subDir = join(repo, "packages", "sub");
    mkdirSync(subDir, { recursive: true });
    const symlinkDir = join(root, "repo-link");
    symlinkSync(repo, symlinkDir);
    const outsideDir = makeTempDir("orch-cli-wt-outside-");

    let seq = 0;
    const { cmd } = makeCountingRealGit();
    const envPaths = new Map<string, { path: string; branch: string }>();

    const host = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli((args) => {
        if (args[0] === "environment" && args[1] === "show" && args[3] === "--json") {
          const envId = args[2]!;
          const info = envPaths.get(envId);
          if (!info) return undefined;
          return ok(
            JSON.stringify({
              id: envId,
              projectId: "proj_match",
              hostId: "host_1",
              path: info.path,
              branchName: info.branch,
              mergeBaseBranch: "origin/main",
              status: "ready",
              managed: true,
              environmentProviderId: "git-worktree",
              lifecycle: { phase: "active" },
            }),
          );
        }
        return undefined;
      }).cli,
      {
        projects: { list: async () => [projectEntry("proj_match", repo)] },
        threads: {
          spawn: async () => {
            seq += 1;
            const threadId = `thr_ok_${seq}`;
            const envId = `env_ok_${seq}`;
            const branch = `bb/coordinator-${threadId}`;
            const wtDir = join(makeTempDir(`orch-cli-wt-copy-${seq}-`), "wt");
            execFileSync("git", ["-C", repo, "worktree", "add", "-b", branch, wtDir, "origin/main"], {
              stdio: "ignore",
            });
            envPaths.set(envId, { path: wtDir, branch });
            return { id: threadId, environmentId: envId };
          },
          stop: async () => ({}),
          archive: async () => ({}),
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );

    const scenarios: Array<{ name: string; argv: string[]; cwd: string }> = [
      { name: "symlink auto-detect", argv: ["worktree", "create", "--json"], cwd: symlinkDir },
      { name: "symlink with --project", argv: ["worktree", "create", "--project", "proj_match", "--json"], cwd: symlinkDir },
      { name: "subdirectory auto-detect", argv: ["worktree", "create", "--json"], cwd: subDir },
      { name: "outside non-git dir with --project", argv: ["worktree", "create", "--project", "proj_match", "--json"], cwd: outsideDir },
    ];

    for (const sc of scenarios) {
      const res = await host.harness.runCli(sc.argv, { cwd: sc.cwd });
      assert.equal(res.exitCode, 0, `${sc.name}: ${res.stderr || res.stdout}`);
      const body = JSON.parse(res.stdout) as { ok: boolean; threadId: string };
      assert.equal(body.ok, true, sc.name);
      const roleRes = (await host.harness.callRpc("threadRole", {
        threadId: body.threadId,
      })) as { role?: string };
      assert.equal(roleRes.role, "orchestrator", sc.name);
    }
  });
});

test("PLUG-495 §35.9: projects.list failure or missing project local path fails closed with no-repo (no cwd fallback, no spawn)", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-norepo-");
    const { cmd, fetchCalls } = makeCountingRealGit();
    let spawnCalls = 0;

    // 1) projects.list throws
    const hostListFail = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        projects: {
          list: async () => {
            throw new Error("projects service unavailable");
          },
        },
        threads: {
          spawn: async () => {
            spawnCalls += 1;
            return { id: "thr_bad", environmentId: "env_bad" };
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );
    const res1 = await hostListFail.harness.runCli(
      ["worktree", "create", "--project", "proj_main", "--json"],
      { cwd: repo },
    );
    assert.equal(res1.exitCode, 1);
    assert.equal(JSON.parse(res1.stdout).error.code, "no-repo");

    // 2) project exists without a local_path on this host
    const hostNoPath = await hostWith(
      { coordinatorWorktrees: "on" },
      fakeCli().cli,
      {
        projects: {
          list: async () => [{ id: "proj_remote", name: "remote", sources: [] }],
        },
        threads: {
          spawn: async () => {
            spawnCalls += 1;
            return { id: "thr_bad", environmentId: "env_bad" };
          },
          list: async () => [],
          update: async () => ({}),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
      },
      undefined,
      cmd,
    );
    const res2 = await hostNoPath.harness.runCli(
      ["worktree", "create", "--project", "proj_remote", "--json"],
      { cwd: repo },
    );
    assert.equal(res2.exitCode, 1);
    assert.equal(JSON.parse(res2.stdout).error.code, "no-repo");

    assert.equal(spawnCalls, 0);
    assert.equal(fetchCalls.length, 0);
  });
});

test("PLUG-495 §35.9: CLI end-to-end async spawn (environmentId: null) succeeds via threads.get polling and rolls back on env-gone", async () => {
  await asOwner(async () => {
    const { repo } = makeRealGitRepo("orch-cli-wt-async-");
    const wtDir = join(makeTempDir("orch-cli-wt-async-copy-"), "wt");
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-b", "bb/coordinator-thr_async", wtDir, "origin/main"],
      { stdio: "ignore" },
    );
    const { cmd } = makeCountingRealGit();

    // Part A: async spawn succeeds on 2nd threads.get poll
    {
      let getCalls = 0;
      const stopped: string[] = [];
      const archived: string[] = [];
      const host = await hostWith(
        { coordinatorWorktrees: "on" },
        fakeCli((args) => {
          if (args.join(" ") === "environment show env_async --json") {
            return ok(
              JSON.stringify({
                id: "env_async",
                projectId: "proj_main",
                hostId: "host_1",
                path: wtDir,
                branchName: "bb/coordinator-thr_async",
                mergeBaseBranch: "origin/main",
                status: "ready",
                managed: true,
                environmentProviderId: "git-worktree",
                lifecycle: { phase: "active" },
              }),
            );
          }
          return undefined;
        }).cli,
        {
          projects: { list: async () => [projectEntry("proj_main", repo)] },
          threads: {
            spawn: async () => ({ id: "thr_async", environmentId: null }),
            get: async (a: { threadId: string }) => {
              assert.equal(a.threadId, "thr_async");
              getCalls += 1;
              if (getCalls === 1) {
                return { id: "thr_async", environmentId: null, status: "running" };
              }
              return { id: "thr_async", environmentId: "env_async", status: "running" };
            },
            stop: async (a: { threadId: string }) => {
              stopped.push(a.threadId);
            },
            archive: async (a: { threadId: string }) => {
              archived.push(a.threadId);
            },
            list: async () => [],
            update: async () => ({}),
          },
          system: { config: async () => ({ primaryHostId: "host_1" }) },
        },
        undefined,
        cmd,
      );

      const res = await host.harness.runCli(["worktree", "create", "--json"], {
        cwd: repo,
      });
      assert.equal(res.exitCode, 0, res.stderr || res.stdout);
      const body = JSON.parse(res.stdout) as { ok: boolean; threadId: string; envId: string };
      assert.equal(body.ok, true);
      assert.equal(body.threadId, "thr_async");
      assert.equal(body.envId, "env_async");
      assert.equal(getCalls, 2);
      assert.deepEqual(stopped, []);
      assert.deepEqual(archived, []);

      const roleRes = (await host.harness.callRpc("threadRole", {
        threadId: "thr_async",
      })) as { role?: string };
      assert.equal(roleRes.role, "orchestrator");
    }

    // Part B: async spawn where thread fails provisioning -> stop + archive + threadId/envId in text and --json
    {
      const stopped: string[] = [];
      const archived: string[] = [];
      const host = await hostWith(
        { coordinatorWorktrees: "on" },
        fakeCli().cli,
        {
          projects: { list: async () => [projectEntry("proj_main", repo)] },
          threads: {
            spawn: async () => ({ id: "thr_async_fail", environmentId: null }),
            get: async () => ({
              id: "thr_async_fail",
              environmentId: "env_async_fail",
              status: "error",
            }),
            stop: async (a: { threadId: string }) => {
              stopped.push(a.threadId);
            },
            archive: async (a: { threadId: string }) => {
              archived.push(a.threadId);
            },
            list: async () => [],
            update: async () => ({}),
          },
          system: { config: async () => ({ primaryHostId: "host_1" }) },
        },
        undefined,
        cmd,
      );

      const resText = await host.harness.runCli(["worktree", "create"], { cwd: repo });
      assert.equal(resText.exitCode, 1);
      assert.match(resText.stderr ?? "", /env-gone/);
      assert.match(resText.stderr ?? "", /threadId: thr_async_fail/);
      assert.match(resText.stderr ?? "", /envId: env_async_fail/);

      const resJson = await host.harness.runCli(["worktree", "create", "--json"], {
        cwd: repo,
      });
      assert.equal(resJson.exitCode, 1);
      const body = JSON.parse(resJson.stdout) as {
        ok: boolean;
        error: { code: string; details?: { threadId?: string; envId?: string } };
      };
      assert.equal(body.error.code, "env-gone");
      assert.equal(body.error.details?.threadId, "thr_async_fail");
      assert.equal(body.error.details?.envId, "env_async_fail");
      assert.deepEqual(stopped, ["thr_async_fail", "thr_async_fail"]);
      assert.deepEqual(archived, ["thr_async_fail", "thr_async_fail"]);
    }

    // Part C (§46.3 п.5): threads.get throws BbHttpError thread_not_found (and legacy not_found) -> env-gone;
    // foreign 404 plugin_not_found is transient and retried on the next poll instead of aborting with env-gone.
    for (const goneCode of ["thread_not_found", "not_found"] as const) {
      const stopped: string[] = [];
      const archived: string[] = [];
      const tid = `thr_async_gone_${goneCode}`;
      const host = await hostWith(
        { coordinatorWorktrees: "on" },
        fakeCli().cli,
        {
          projects: { list: async () => [projectEntry("proj_main", repo)] },
          threads: {
            spawn: async () => ({ id: tid, environmentId: null }),
            get: async () => {
              throw makeBbThreadGoneError(goneCode);
            },
            stop: async (a: { threadId: string }) => {
              stopped.push(a.threadId);
            },
            archive: async (a: { threadId: string }) => {
              archived.push(a.threadId);
            },
            list: async () => [],
            update: async () => ({}),
          },
          system: { config: async () => ({ primaryHostId: "host_1" }) },
        },
        undefined,
        cmd,
      );

      const resJson = await host.harness.runCli(["worktree", "create", "--json"], {
        cwd: repo,
      });
      assert.equal(resJson.exitCode, 1);
      const body = JSON.parse(resJson.stdout) as {
        ok: boolean;
        error: { code: string; details?: { threadId?: string } };
      };
      assert.equal(body.error.code, "env-gone");
      assert.equal(body.error.details?.threadId, tid);
      assert.deepEqual(stopped, [tid]);
      assert.deepEqual(archived, [tid]);
    }

    {
      let calls = 0;
      const host = await hostWith(
        { coordinatorWorktrees: "on" },
        fakeCli((args) => {
          if (args.join(" ") === "environment show env_async --json") {
            return ok(
              JSON.stringify({
                id: "env_async",
                projectId: "proj_main",
                hostId: "host_1",
                path: wtDir,
                branchName: "bb/coordinator-thr_async",
                mergeBaseBranch: "origin/main",
                status: "ready",
                managed: true,
                environmentProviderId: "git-worktree",
                lifecycle: { phase: "active" },
              }),
            );
          }
          return undefined;
        }).cli,
        {
          projects: { list: async () => [projectEntry("proj_main", repo)] },
          threads: {
            spawn: async () => ({ id: "thr_async_retry", environmentId: null }),
            get: async () => {
              calls += 1;
              if (calls === 1) throw makeBbThreadGoneError("plugin_not_found");
              return { id: "thr_async_retry", environmentId: "env_async", status: "running" };
            },
            stop: async () => {},
            archive: async () => {},
            list: async () => [],
            update: async () => ({}),
          },
          system: { config: async () => ({ primaryHostId: "host_1" }) },
        },
        undefined,
        cmd,
      );

      const res = await host.harness.runCli(["worktree", "create", "--json"], {
        cwd: repo,
      });
      assert.equal(res.exitCode, 0, res.stderr || res.stdout);
      assert.equal(calls, 2);
    }
  });
});

test("CLI delegate end-to-end through the fake host", async () => {
  const { cli, calls } = fakeCli();
  const updates: unknown[] = [];
  const spawnCalls: {
    parentThreadId?: string;
    parentNotifications?: string;
    visibility?: string;
    pluginMetadata?: { delegationId?: unknown };
  }[] = [];
  const host = await hostWith({}, cli, {
    threads: {
      get: async () => ({
        id: "thr_coord",
        parentThreadId: null,
        title: "coordinator",
        titleFallback: null,
        originPluginId: null,
        projectId: "proj_main",
      }),
      spawn: async (a: (typeof spawnCalls)[number]) => {
        spawnCalls.push(a);
        return { id: "thr_exec" };
      },
      list: async () => [],
      update: async (a: unknown) => {
        updates.push(a);
        return {};
      },
    },
  });
  const res = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(res.exitCode, 0);
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    threadId: string;
    route: string;
    delegationId: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.threadId, "thr_exec");
  assert.equal(body.route, "simple");
  // §4 r30: parent/hidden/auto + the delegationId label are set AT
  // spawn — no repair update, no `ownership-assigned` wakeup.
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0]!.parentThreadId, "thr_coord");
  assert.equal(spawnCalls[0]!.parentNotifications, "auto");
  assert.equal(spawnCalls[0]!.visibility, "hidden");
  assert.equal(spawnCalls[0]!.pluginMetadata?.delegationId, body.delegationId);
  assert.ok(
    !calls.some((c) => c.join(" ").startsWith("thread update")),
    "no parent-notifications repair call",
  );
  assert.deepEqual(updates, []);
});

test("PLUG-294: CLI delegate with --from forwards stepsDeps and succeeds", async () => {
  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("tasks preset list")) {
      return ok(JSON.stringify({ presets: [{ name: "preset-1", id: "p_1" }] }));
    }
    if (key.startsWith("tasks preset show")) {
      return ok(
        JSON.stringify({
          preset: {
            providerId: "prov-x",
            modelId: "m-1",
            reasoningLevel: "medium",
            permissionMode: "auto",
            environmentKind: "project-default",
          },
        }),
      );
    }
    if (key.startsWith("environment show env_main")) {
      return ok(JSON.stringify({ id: "env_main", path: "/test/repo" }));
    }
    return undefined;
  });
  const gitCmd: CmdRunner = {
    run: async (_file, args) => {
      const line = args.join(" ");
      if (line.includes("rev-parse")) {
        if (line.includes("sha123")) return { exitCode: 0, stdout: "sha123\n", stderr: "" };
        return { exitCode: 0, stdout: "shaTARGET\n", stderr: "" };
      }
      if (line.includes("merge-base")) return { exitCode: 0, stdout: "shaBASE\n", stderr: "" };
      if (line.includes("diff") && line.includes("--stat")) return { exitCode: 0, stdout: " a.ts | 2 +-\n", stderr: "" };
      if (line.includes("diff")) return { exitCode: 0, stdout: "DIFF_OUTPUT\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const spawnCalls: { prompt?: string }[] = [];
  const host = await hostWith(
    {
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        limits: { maxActive: 5 },
        levels: { review: { chain: ["r1"], role: "auditor" } },
        routes: {
          r1: { preset: "preset-1", provider: "prov-x" },
        },
      }),
    },
    cli,
    {
      threads: {
        get: async () => ({
          id: "thr_coord",
          parentThreadId: null,
          title: "coordinator",
          titleFallback: null,
          originPluginId: null,
          projectId: "proj_bb",
          environmentId: "env_main",
        }),
        spawn: async (a: { prompt?: string }) => {
          spawnCalls.push(a);
          return { id: "thr_exec" };
        },
        list: async () => [],
        update: async () => ({}),
      },
    },
    undefined,
    gitCmd,
  );
  const res = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "review", "--route", "r1", "--from", "sha123", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(res.exitCode, 0, res.stderr || res.stdout);
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    threadId: string;
    route: string;
    delegationId: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.threadId, "thr_exec");
  assert.equal(body.route, "r1");
  assert.equal(spawnCalls.length, 1);
  // §20.1 (r34.4): the seed prompt is the ordinary agent contract — no
  // material packet, no inlined diff bytes.
  assert.doesNotMatch(spawnCalls[0]!.prompt ?? "", /МАТЕРИАЛ ДЛЯ ПРОВЕРКИ/);
  assert.ok(!spawnCalls[0]!.prompt?.includes("DIFF_OUTPUT"));
});

test("policy validate rejects an invalid policy with a path", async () => {
  const host = await hostWith({ policy: '{"version": 2}' });
  const res = await host.harness.runCli(["policy", "validate", "--json"]);
  assert.equal(res.exitCode, 1);
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    error: { code: string; message: string };
  };
  assert.equal(body.error.code, "policy-invalid");
  assert.match(body.error.message, /version/);
});

test("instructions prints the generated rule", async () => {
  const host = await hostWith();
  const res = await host.harness.runCli(["instructions"]);
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /delegate/);
  assert.match(res.stdout, /orchestrator-coordinator/);
});

test("instructions without a valid policy points at orchestrator-setup", async () => {
  const host = await hostWith({ policy: "" });
  const res = await host.harness.runCli(["instructions", "--json"]);
  assert.equal(res.exitCode, 1);
  const body = JSON.parse(res.stdout) as {
    error: { code: string; hint?: string };
  };
  assert.equal(body.error.code, "policy-invalid");
  assert.match(body.error.hint ?? "", /orchestrator-setup/);
});

test("reconcile runs a pass and reports counters", async () => {
  const host = await hostWith();
  const res = await host.harness.runCli(["reconcile"]);
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /scanned=0/);
  const json = await host.harness.runCli(["reconcile", "--json"]);
  const body = JSON.parse(json.stdout) as { ok: boolean; scanned: number };
  assert.equal(body.ok, true);
  assert.equal(body.scanned, 0);
});

const COORDINATOR_SDK = {
  get: async () => ({
    id: "thr_coord",
    parentThreadId: null,
    title: "coordinator",
    titleFallback: null,
    originPluginId: null,
    projectId: "proj_main",
  }),
  /** §4 r30: the own-spawn dispatch — the fake returns the executor id. */
  spawn: async () => ({ id: "thr_exec" }),
  list: async () => [],
  getPluginMetadata: async () => null,
};

test("agent tool delegate returns structured errors", async () => {
  const host = await hostWith({}, fakeCli().cli, {
    threads: {
      get: async () => ({
        id: "thr_exec",
        parentThreadId: "thr_coord",
        title: null,
        titleFallback: null,
        originPluginId: "tasks",
        projectId: "proj_main",
      }),
    },
  });
  const out = (await host.harness.callAgentTool(
    "orchestrator_delegate",
    { taskKey: "PLUG-1", level: "simple" },
    { threadId: "thr_exec" },
  )) as string;
  const body = JSON.parse(out) as { ok: boolean; error: { code: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "not-a-coordinator");
});

test("CLI cancel from a foreign thread is refused; owner coordinator cancels", async () => {
  const { cli } = fakeCli();
  const stops: string[] = [];
  const host = await hostWith({}, cli, {
    threads: {
      get: async () => ({
        id: "thr_coord",
        parentThreadId: null,
        title: "coordinator",
        titleFallback: null,
        originPluginId: null,
        projectId: "proj_main",
      }),
      spawn: async () => ({ id: "thr_exec" }),
      list: async () => [],
      update: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        stops.push(threadId);
        return {};
      },
    },
  });
  const created = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(created.exitCode, 0);
  const delegationId = (JSON.parse(created.stdout) as { delegationId: number })
    .delegationId;

  // another thread may not cancel it
  const refused = await host.harness.runCli(
    ["cancel", String(delegationId), "--json"],
    { threadId: "thr_other" },
  );
  assert.equal(refused.exitCode, 1);
  assert.equal(
    (JSON.parse(refused.stdout) as { error: { code: string } }).error.code,
    "not-a-coordinator",
  );
  assert.deepEqual(stops, []);

  // the owning coordinator may
  const allowed = await host.harness.runCli(
    ["cancel", String(delegationId), "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(allowed.exitCode, 0);
  assert.equal(
    (JSON.parse(allowed.stdout) as { status: string }).status,
    "cancelled",
  );
  assert.deepEqual(stops, ["thr_exec"]);

  // PLUG-224: the coordinator's own cancel is marked — the §16.5
  // delivery then skips the «исполнитель закончил без отчёта» tail
  const shown = await host.harness.runCli(
    ["show", String(delegationId), "--json"],
    { threadId: "thr_coord" },
  );
  const delegation = (
    JSON.parse(shown.stdout) as {
      delegation: { status: string; setup_errors: string };
    }
  ).delegation;
  assert.equal(delegation.status, "cancelled");
  assert.match(delegation.setup_errors, /coordinator-cancel/);
});

// ── rev 13: cancel без thread_id, dispose-интертность, throttle пресетов ──

const DISPATCH_TIMEOUT = {
  exitCode: 1,
  stdout: "",
  stderr: "timed out",
  timedOut: true,
} as const;

test("cancel of a dispatching row without thread_id finds and stops the thread (§6)", async () => {
  const stops: string[] = [];
  const { cli } = fakeCli();
  const host = await hostWith({}, cli, {
    threads: {
      ...COORDINATOR_SDK,
      // §4 r30: the spawn outcome is uncertain — no thread id survives,
      // but the thread exists under the coordinator with the label.
      spawn: async () => {
        throw new Error("spawn timed out");
      },
      list: async () => [
        {
          id: "thr_late",
          title: "PLUG-1 · do it",
          createdAt: Date.now(),
        },
      ],
      getPluginMetadata: async ({ threadId }: { threadId: string }) =>
        threadId === "thr_late" ? { delegationId: 1 } : null,
      update: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        stops.push(threadId);
        return {};
      },
    },
  });
  const delegated = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(
    (JSON.parse(delegated.stdout) as { error: { code: string } }).error.code,
    "dispatch-unknown",
  );

  const res = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    status: string;
    warning?: string;
  };
  assert.equal(body.ok, true);
  assert.equal(body.status, "cancelled");
  assert.equal(body.warning, undefined);
  assert.deepEqual(stops, ["thr_late"]);
});

test("PLUG-184 C5: cancel drops the BB auto-retry BEFORE the stop", async () => {
  const ops: string[] = [];
  let retryCleared = false;
  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("provider-retry")) ops.push(`cli:${key.split(" ")[1]}`);
    if (key.startsWith("provider-retry status"))
      return ok(JSON.stringify({ retries: retryCleared ? [] : [{}] }));
    if (key.startsWith("provider-retry cancel")) {
      retryCleared = true;
      return ok();
    }
    return undefined;
  });
  const host = await hostWith({}, cli, {
    threads: {
      ...COORDINATOR_SDK,
      update: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        ops.push(`sdk:stop ${threadId}`);
        return {};
      },
    },
  });
  await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  const res = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  const body = JSON.parse(res.stdout) as { ok: boolean; warning?: string };
  assert.equal(body.ok, true);
  assert.equal(body.warning, undefined);
  const cancelIdx = ops.findIndex((o) => o === "cli:cancel");
  const stopIdx = ops.findIndex((o) => o === "sdk:stop thr_exec");
  assert.ok(cancelIdx >= 0 && stopIdx >= 0, `both ran: ${JSON.stringify(ops)}`);
  assert.ok(
    cancelIdx < stopIdx,
    `auto-retry cancel precedes stop: ${JSON.stringify(ops)}`,
  );
});

test("cancel surfaces the thread-lookup failure as a warning", async () => {
  const stops: string[] = [];
  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("tasks dispatch")) return { ...DISPATCH_TIMEOUT };
    if (key.startsWith("tasks threads"))
      return { exitCode: 1, stdout: "", stderr: "tasks api down" };
    return undefined;
  });
  const host = await hostWith({}, cli, {
    threads: {
      ...COORDINATOR_SDK,
      // A spawn timeout keeps the row dispatching without thread_id;
      // cancel searches bb tasks threads as a last resort.
      spawn: async () => {
        throw new Error("spawn timeout");
      },
      update: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        stops.push(threadId);
        return {};
      },
    },
  });
  await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  const res = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  const body = JSON.parse(res.stdout) as { status: string; warning?: string };
  assert.equal(body.status, "dispatching");
  assert.match(body.warning ?? "", /task thread lookup failed/);
  assert.deepEqual(stops, []);
});

test("PLUG-448: manual cancel failure keeps row running in coordinator-cancel-pending, blocks new delegation with task-already-delegated, frees on reconcile", async () => {
  let stopFails = true;
  let stopped = false;
  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("provider-retry")) return ok(JSON.stringify({ retries: [] }));
    return undefined;
  });
  const host = await hostWith(
    {
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        levels: {
          simple: { chain: ["simple"] },
          "release-audit": { chain: ["simple"], autoFallback: true },
        },
        routes: { simple: { preset: "simple", provider: "acp-opencode" } },
      }),
      release: JSON.stringify({
        defaults: { target: { action: "push", branch: "main" } },
      }),
    },
    cli,
    {
      system: {
        version: async () => ({ currentVersion: "0.50.0" }),
        config: async () => ({
          serverCapabilities: {
            atomicThreadSpawnMetadata: true,
            immutablePluginMetadata: true,
          },
        }),
      },
      threads: {
        ...COORDINATOR_SDK,
        update: async () => ({}),
        get: async ({ threadId }: { threadId: string }) =>
          threadId === "thr_exec"
            ? {
                id: "thr_exec",
                status: stopped ? "idle" : "active",
                archivedAt: null,
                deletedAt: null,
              }
            : COORDINATOR_SDK.get(),
        stop: async ({ threadId }: { threadId: string }) => {
          if (stopFails) throw new Error("network partition during stop");
          stopped = true;
          return {};
        },
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
      },
    },
  );

  const delegated = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(delegated.exitCode, 0);

  // 1. Manual cancel while threads.stop fails
  const cancelRes = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  assert.equal(cancelRes.exitCode, 0);
  const cancelBody = JSON.parse(cancelRes.stdout) as {
    ok: boolean;
    status: string;
    warning?: string;
  };
  assert.equal(cancelBody.ok, true);
  assert.equal(cancelBody.status, "running", "row status must stay running when stop unconfirmed");
  assert.match(cancelBody.warning ?? "", /network partition during stop/);

  const store = new DelegationStore(host.bb.storage.database());
  const freshDel = store.get(1)!;
  assert.equal(freshDel.status, "running");
  assert.match(freshDel.setup_errors, /coordinator-cancel-pending/);

  // 2. A repeated delegation during unconfirmed stop is rejected with task-already-delegated
  const reDelegateRes = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(reDelegateRes.exitCode, 1);
  const reDelegateBody = JSON.parse(reDelegateRes.stdout) as {
    error: { code: string };
  };
  assert.equal(reDelegateBody.error.code, "task-already-delegated");

  // 3. Stop conditions succeed on next reconcile (§16.1)
  stopFails = false;
  const reconcileRes = await host.harness.runCli(["reconcile", "--json"], {
    threadId: "thr_coord",
  });
  assert.equal(reconcileRes.exitCode, 0);

  const finalDel = store.get(1)!;
  assert.equal(finalDel.status, "cancelled", "confirmed stop transitions to cancelled");
  assert.match(finalDel.setup_errors, /coordinator-cancel/);
  assert.ok(!finalDel.setup_errors.includes("coordinator-cancel-pending"));

  // 4. Index is freed: activeByTaskKey is null/undefined
  assert.equal(store.activeByTaskKey("PLUG-1"), undefined, "index slot is freed");

  // 5. Subsequent delegation can now claim the slot
  const nextDelegated = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(nextDelegated.exitCode, 0);
});

test("PLUG-448: cancel with reissue-pending executes atomic CAS, holds unique index, store.reissue loses race, repeat delegate blocked", async () => {
  let stopFails = true;
  let stopped = false;
  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("provider-retry")) return ok(JSON.stringify({ retries: [] }));
    return undefined;
  });
  const host = await hostWith(
    {
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        levels: {
          simple: { chain: ["simple", "alt"], autoFallback: true },
        },
        routes: {
          simple: { preset: "simple", provider: "acp-opencode" },
          alt: { preset: "alt", provider: "acp-opencode" },
        },
      }),
    },
    cli,
    {
      system: {
        version: async () => ({ currentVersion: "0.50.0" }),
        config: async () => ({
          serverCapabilities: {
            atomicThreadSpawnMetadata: true,
            immutablePluginMetadata: true,
          },
        }),
      },
      threads: {
        ...COORDINATOR_SDK,
        update: async () => ({}),
        get: async ({ threadId }: { threadId: string }) =>
          threadId === "thr_exec"
            ? {
                id: "thr_exec",
                status: stopped ? "idle" : "active",
                archivedAt: null,
                deletedAt: null,
              }
            : COORDINATOR_SDK.get(),
        stop: async ({ threadId }: { threadId: string }) => {
          if (stopFails) throw new Error("network partition during stop");
          stopped = true;
          return {};
        },
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
      },
    },
  );

  const delegated = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(delegated.exitCode, 0);

  const store = new DelegationStore(host.bb.storage.database());
  // Delegation 1 gets quota status and reissue-pending marker
  store.setStatus(1, "quota");
  store.addSetupError(1, "reissue-pending", "quota");

  // 1. Coordinator cancels: atomic CAS restores status to running and removes reissue-pending
  const cancelRes = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  assert.equal(cancelRes.exitCode, 0);
  const cancelBody = JSON.parse(cancelRes.stdout) as {
    ok: boolean;
    status: string;
    warning?: string;
  };
  assert.equal(cancelBody.ok, true);
  assert.equal(cancelBody.status, "running", "must atomically stay running to hold index while stop unconfirmed");

  const fresh = store.get(1)!;
  assert.equal(fresh.status, "running");
  assert.ok(!fresh.setup_errors.includes('"step":"reissue-pending"'));
  assert.match(fresh.setup_errors, /"step":"coordinator-cancel"/);
  assert.match(fresh.setup_errors, /"step":"coordinator-cancel-pending"/);
  assert.equal(fresh.result_notice, "self-cancel");

  // 2. Concurrent store.reissue loses the race
  const re = store.reissue(1, { route: "alt", preset: "alt", provider: "acp-opencode" });
  assert.equal(re, undefined, "reissue must lose against cancelReissuePending");

  // 3. Repeated delegation is blocked
  const reDel = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(reDel.exitCode, 1);
  assert.equal(
    (JSON.parse(reDel.stdout) as { error: { code: string } }).error.code,
    "task-already-delegated",
  );

  // 4. Confirm stop via reconcile
  stopFails = false;
  const reconcileRes = await host.harness.runCli(["reconcile", "--json"], {
    threadId: "thr_coord",
  });
  assert.equal(reconcileRes.exitCode, 0);
  assert.equal(store.get(1)!.status, "cancelled");
  assert.equal(store.activeByTaskKey("PLUG-1"), undefined, "index freed");
});

test("PLUG-448: cancel forwards to successor leaf when store.reissue already won", async () => {
  const { cli } = fakeCli();
  const host = await hostWith(
    {
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        levels: {
          simple: { chain: ["simple", "alt"], autoFallback: true },
        },
        routes: {
          simple: { preset: "simple", provider: "acp-opencode" },
          alt: { preset: "alt", provider: "acp-opencode" },
        },
      }),
    },
    cli,
    {
      threads: {
        ...COORDINATOR_SDK,
        update: async () => ({}),
        stop: async () => ({}),
        get: async () => ({
          id: "thr_exec2",
          status: "idle",
          archivedAt: null,
          deletedAt: null,
        }),
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
      },
    },
  );

  await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );

  const store = new DelegationStore(host.bb.storage.database());
  store.setStatus(1, "stalled");
  const next = store.reissue(1, { route: "alt", preset: "alt", provider: "acp-opencode" })!;
  assert.ok(next);
  store.setStatus(next.id, "running");
  store.setThreadInfo(next.id, "thr_exec2");

  // Coordinator cancels the old delegation #1
  const cancelRes = await host.harness.runCli(["cancel", "1", "--json"], {
    threadId: "thr_coord",
  });
  assert.equal(cancelRes.exitCode, 0);
  const body = JSON.parse(cancelRes.stdout) as {
    ok: boolean;
    delegationId: number;
    status: string;
    warning?: string;
  };
  assert.equal(body.ok, true);
  assert.equal(body.delegationId, next.id, "cancel must be forwarded to leaf delegation");
  assert.equal(body.status, "cancelled");
  assert.match(body.warning ?? "", /перевыпущено в #2/);
  assert.equal(store.get(next.id)!.status, "cancelled");
});

test("a stopped watchdog service ignores thread events (dispose)", async () => {
  const eventLists: number[] = [];
  const { cli } = fakeCli();
  const host = await hostWith({}, cli, {
    threads: {
      ...COORDINATOR_SDK,
      update: async () => ({}),
      stop: async () => ({}),
      get: async ({ threadId }: { threadId: string }) =>
        threadId === "thr_exec"
          ? { id: "thr_exec", status: "active", archivedAt: null, deletedAt: null }
          : COORDINATOR_SDK.get(),
      events: {
        list: async () => {
          eventLists.push(1);
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
    },
  });
  await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  const { controller, done } = host.harness.runService("orchestrator-watchdog");
  const tick = () => new Promise((r) => setImmediate(r));
  await host.harness.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({ id: "thr_exec" }),
    sequence: 7,
  });
  await tick(); // the handler resolves before its enqueued work drains
  await tick();
  const liveCalls = eventLists.length;
  assert.ok(liveCalls > 0, "running service should read the stream");

  controller.abort();
  await done;
  await host.harness.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({ id: "thr_exec" }),
    sequence: 9,
  });
  await tick();
  await tick();
  assert.equal(eventLists.length, liveCalls, "stopped service must be inert");
});

test("preset check: throttled to 10 min and gated on change/activity", async () => {
  let fakeNow = 1_000_000;
  const presetListCalls = () =>
    calls.filter((c) => c.join(" ").startsWith("tasks preset list")).length;
  const { cli, calls } = fakeCli();
  const host = await hostWith({}, cli, {}, () => fakeNow);
  // initial background check — one call
  await new Promise((r) => setImmediate(r));
  assert.equal(presetListCalls(), 1);

  const POLICY2 = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: { simple: { chain: ["simple"] } },
    routes: { simple: { preset: "simple", provider: "agy" } },
  });
  // changed policy but inside the 10-minute window → still 1
  fakeNow += 5 * 60_000;
  await host.harness.setSettings({ policy: POLICY2 });
  await new Promise((r) => setImmediate(r));
  assert.equal(presetListCalls(), 1);
  // past the window with a changed policy → second call
  fakeNow += 6 * 60_000;
  await host.harness.setSettings({
    policy: POLICY2.replace("agy", "acp-devin"),
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(presetListCalls(), 2);
});

test("janitor run is refused while disabled, report works", async () => {
  const { cli } = fakeCli((args) =>
    args.join(" ").startsWith("environment list")
      ? ok(JSON.stringify([]))
      : undefined,
  );
  const host = await hostWith({}, cli);
  // disabled (default {"enabled": false}) → refusal with hint
  let res = await host.harness.runCli(["janitor", "run", "--json"], {});
  assert.equal(res.exitCode, 1);
  let body = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "janitor-disabled");
  // --dry-run passes without enabled config
  res = await host.harness.runCli(["janitor", "run", "--dry-run", "--json"], {});
  assert.equal(res.exitCode, 0);
  const dry = JSON.parse(res.stdout) as { ok: boolean; applied: boolean };
  assert.equal(dry.ok, true);
  assert.equal(dry.applied, false);
  // report: JSON summary shape
  res = await host.harness.runCli(["janitor", "report", "--json"], {});
  assert.equal(res.exitCode, 0);
  const rep = JSON.parse(res.stdout) as {
    ok: boolean;
    items: unknown[];
    abandoned: unknown[];
    lastRun: { removed: number } | null;
  };
  assert.equal(rep.ok, true);
  assert.ok(Array.isArray(rep.items));
  assert.ok(rep.lastRun !== null);
});

test("janitor run with invalid config reports janitor-invalid", async () => {
  const { cli } = fakeCli();
  const host = await hostWith({ janitor: "{oops" }, cli);
  const res = await host.harness.runCli(["janitor", "run"], {});
  assert.equal(res.exitCode, 1);
  assert.match(res.stderr ?? "", /janitor-invalid/);
});

test("§17.2 r26 (PLUG-215 мелко 2): `show` labels the notify-muted mark, not a setup error", async () => {
  const { cli } = fakeCli();
  const host = await hostWith({}, cli, {
    threads: { ...COORDINATOR_SDK, update: async () => ({}) },
  });
  const created = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  const delegationId = (
    JSON.parse(created.stdout) as { delegationId: number }
  ).delegationId;
  // the quiet-stop mark plus a real setup error — only the real one
  // stays inside setup_errors=
  const store = new DelegationStore(host.bb.storage.database());
  store.addSetupError(delegationId, "notify-muted", "thr_exec");
  store.addSetupError(delegationId, "attach-verify", "gone");

  const res = await host.harness.runCli(["show", String(delegationId)]);
  assert.equal(res.exitCode, 0);
  assert.doesNotMatch(res.stdout, /"step":"notify-muted"/);
  assert.match(res.stdout, /notify-muted=thr_exec/);
  assert.match(res.stdout, /заглушены/);
  assert.match(res.stdout, /setup_errors=\[/);
  assert.match(res.stdout, /"step":"attach-verify"/);
});

test("§17.2 r26 (PLUG-227): `show` labels coordinator-cancel, not in setup_errors", async () => {
  const { cli } = fakeCli();
  const host = await hostWith({}, cli, {
    threads: { ...COORDINATOR_SDK, update: async () => ({}) },
  });
  const created = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--json"],
    { threadId: "thr_coord" },
  );
  const delegationId = (
    JSON.parse(created.stdout) as { delegationId: number }
  ).delegationId;
  const store = new DelegationStore(host.bb.storage.database());
  store.setStatus(delegationId, "cancelled");
  store.addSetupError(delegationId, "coordinator-cancel", "thr_coord");
  store.addSetupError(delegationId, "attach-verify", "gone");

  const res = await host.harness.runCli(["show", String(delegationId)]);
  assert.equal(res.exitCode, 0);
  assert.doesNotMatch(res.stdout, /"step":"coordinator-cancel"/);
  assert.match(res.stdout, /coordinator-cancel=thr_coord/);
  assert.match(res.stdout, /отменено координатором/);
  assert.match(res.stdout, /setup_errors=\[/);
  assert.match(res.stdout, /"step":"attach-verify"/);
});

// §17.4 (PLUG-212): a janitor pass refused on git < 2.39 is a recorded
// failure — `janitor run` exits non-zero instead of printing a healthy
// empty report.
test("janitor run on unsupported git exits non-zero (§17.4 мелко 11)", async () => {
  const { cli } = fakeCli();
  const oldGit: CmdRunner = {
    run: async (f, a) =>
      f === "git" && a.includes("--version")
        ? ok("git version 2.30.0\n")
        : ok(),
  };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    settings: {
      policy: POLICY_TEXT,
      janitor: JSON.stringify({ enabled: true, mode: "report" }),
    },
    agentSkillIds: [],
  });
  await createPlugin(host.bb, { bbCli: cli, cmd: oldGit });
  const res = await host.harness.runCli(["janitor", "run"], {});
  assert.equal(res.exitCode, 1);
  assert.match(res.stderr ?? "", /unsupported-git|2\.39/);
});

test("release CLI: --no-docs/--kb/--no-kb values are not positional (§17.3 м7)", async () => {
  const { cli, calls } = fakeCli((args) =>
    args.join(" ").startsWith("tasks show")
      ? ok(JSON.stringify({ task: { key: "PLUG-1", title: "t" }, comments: [] }))
      : undefined,
  );
  const host = await hostWith(
    {
      // release must get far enough to resolve the task key — a valid
      // config and the release-audit level, so only приёмка refuses.
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        levels: {
          "release-audit": { autoFallback: true, chain: ["ra"] },
          complex: { chain: ["ra"] },
        },
        routes: { ra: { preset: "ra", provider: "p" } },
      }),
      release: JSON.stringify({
        defaults: { target: { action: "push", branch: "main" } },
      }),
    },
    cli,
    {
      threads: {
        get: async () => ({
          id: "thr_coord",
          parentThreadId: null,
          title: "coordinator",
          titleFallback: null,
          originPluginId: null,
          projectId: "proj_main",
        }),
      },
    },
  );
  const res = await host.harness.runCli(
    [
      "release",
      "PLUG-1",
      "--no-docs",
      "причина без доков",
      "--kb",
      "заметка",
      "--json",
    ],
    { threadId: "thr_coord" },
  );
  // the flag values must not land in positionals — PLUG-1 is the key
  assert.ok(
    calls.some((c) => c.join(" ") === "tasks show PLUG-1 --json"),
    `expected lookup of PLUG-1, got: ${JSON.stringify(calls)}`,
  );
  assert.ok(!calls.some((c) => c.join(" ").includes("причина без доков")));
  void res;
});

// ── §4.1 r28 (PLUG-237): delegate --no-code ────────────────────────────

test("CLI delegate --no-code marks the row, instructs the executor, shows in status/show", async () => {
  const { cli } = fakeCli();
  const spawnCalls: { prompt?: string }[] = [];
  const host = await hostWith({}, cli, {
    threads: {
      get: async () => ({
        id: "thr_coord",
        parentThreadId: null,
        title: "coordinator",
        titleFallback: null,
        originPluginId: null,
        projectId: "proj_main",
      }),
      spawn: async (a: { prompt?: string }) => {
        spawnCalls.push(a);
        return { id: "thr_exec" };
      },
      list: async () => [],
      update: async () => ({}),
    },
  });
  const res = await host.harness.runCli(
    ["delegate", "PLUG-1", "--level", "simple", "--no-code", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(res.exitCode, 0, res.stdout + (res.stderr ?? ""));
  const body = JSON.parse(res.stdout) as { ok: boolean; delegationId: number };
  assert.equal(body.ok, true);

  // §4.1 r28: the no-code line lands in the spawn prompt (r30)
  assert.equal(spawnCalls.length, 1, "executor spawned");
  assert.match(
    spawnCalls[0]!.prompt!,
    /задача без кода: файлы репозитория не менять, не коммитить; итог — отчёт/,
  );

  // show renders the no-code mark
  const shown = await host.harness.runCli(
    ["show", String(body.delegationId)],
    { threadId: "thr_coord" },
  );
  assert.match(shown.stdout, /no-code/);
  // status renders it too
  const status = await host.harness.runCli(["status"], {
    threadId: "thr_coord",
  });
  assert.match(status.stdout, /status=running no-code/);
  // --json exposes the column
  const shownJson = await host.harness.runCli(
    ["show", String(body.delegationId), "--json"],
    { threadId: "thr_coord" },
  );
  const row = (JSON.parse(shownJson.stdout) as {
    delegation: { no_code: number };
  }).delegation;
  assert.equal(row.no_code, 1);
});

test("agent tool noCode: true marks the delegation", async () => {
  const { cli } = fakeCli();
  const spawnCalls: { prompt?: string }[] = [];
  const host = await hostWith({}, cli, {
    threads: {
      get: async () => ({
        id: "thr_coord",
        parentThreadId: null,
        title: "coordinator",
        titleFallback: null,
        originPluginId: null,
        projectId: "proj_main",
      }),
      spawn: async (a: { prompt?: string }) => {
        spawnCalls.push(a);
        return { id: "thr_exec" };
      },
      list: async () => [],
      update: async () => ({}),
    },
  });
  const out = (await host.harness.callAgentTool(
    "orchestrator_delegate",
    { taskKey: "PLUG-1", level: "simple", noCode: true },
    { threadId: "thr_coord" },
  )) as string;
  const body = JSON.parse(out) as { ok: boolean; delegationId: number };
  assert.equal(body.ok, true);
  const shown = await host.harness.runCli(
    ["show", String(body.delegationId)],
    { threadId: "thr_coord" },
  );
  assert.match(shown.stdout, /no-code/);
  assert.equal(spawnCalls.length, 1, "executor spawned");
  assert.match(spawnCalls[0]!.prompt!, /задача без кода/);
});

// ── §18.6 (PLUG-249): roleTexts / handoffPath / userThreadPlugins ──────

test("§18.6: roleTexts + handoffPath reach the coordinator text", async () => {
  const host = await hostWith({
    roleTexts: JSON.stringify({ orchestrator: "- custom rule xyz" }),
    handoffPath: "/home/example/H.md",
  });
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({}),
  );
  const text = resolved.instructions ?? "";
  assert.match(text, /- custom rule xyz/);
  assert.match(text, /\/home\/example\/H\.md/);
  // the mandatory tail survives the user's addition
  assert.match(text, /ни sudo/);
});

test("§18.6: invalid roleTexts reports needs-configuration", async () => {
  const host = await hostWith({ roleTexts: '{"release-auditor": "x"}' });
  assert.ok(host.harness.needsConfigurationMessages.length > 0);
  assert.match(
    host.harness.needsConfigurationMessages.join(" "),
    /roleTexts\.release-auditor/,
  );
});

test("§18.6: handoffPath empty falls back to the default", async () => {
  const host = await hostWith({ handoffPath: "" });
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({}),
  );
  assert.match(resolved.instructions ?? "", /\$BB_THREAD_STORAGE\/HANDOFF\.md/);
});

test("§18.6: userThreadPlugins — empty default denies, explicit list allows", async () => {
  const denied = await hostWith();
  const res1 = await denied.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      origin: { pluginId: "handoff" },
    }),
  );
  assert.deepEqual(res1.tools, []);
  const allowed = await hostWith({
    userThreadPlugins: "handoff external-compact",
  });
  const res2 = await allowed.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      origin: { pluginId: "handoff" },
    }),
  );
  assert.equal(res2.tools.length, 7);
});

test("§18.6: status reports a missing commitIdentity as a warning", async () => {
  const host = await hostWith({
    release: JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
    }),
  });
  const res = await host.harness.runCli(["status"], { threadId: "thr_c" });
  assert.match(res.stdout, /автор коммитов не задан/);
  const okHost = await hostWith({
    release: JSON.stringify({
      commitIdentity: "A <a@x.io>",
      defaults: { target: { action: "push", branch: "main" } },
    }),
  });
  const res2 = await okHost.harness.runCli(["status"], {
    threadId: "thr_c",
  });
  assert.ok(!/автор коммитов не задан/.test(res2.stdout));
});

test("§18.6 (ревью Н3): a roleTexts error is not hidden by a gitInstructions error", async () => {
  const host = await hostWith({
    gitInstructions: "x".repeat(1501),
    roleTexts: '{"release-auditor": "x"}',
  });
  const msgs = host.harness.needsConfigurationMessages.join(" ");
  assert.match(msgs, /gitInstructions/);
  assert.match(msgs, /roleTexts\.release-auditor/);
});

test("§18.6 (ревью Н3): a roleTexts error appearing after load is reported", async () => {
  const host = await hostWith();
  const before = host.harness.needsConfigurationMessages.length;
  await host.harness.setSettings({ roleTexts: "{bad" });
  assert.ok(host.harness.needsConfigurationMessages.length > before);
  assert.match(
    host.harness.needsConfigurationMessages.join(" "),
    /roleTexts/,
  );
});

test("§18.6: invalid handoffPath — status error, the default is used", async () => {
  const host = await hostWith({ handoffPath: "a\nb" });
  assert.match(
    host.harness.needsConfigurationMessages.join(" "),
    /handoffPath/,
  );
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({}),
  );
  assert.match(
    resolved.instructions ?? "",
    /\$BB_THREAD_STORAGE\/HANDOFF\.md/,
  );
  // the write schema refuses multi-line / over-limit values too
  await assert.rejects(
    host.harness.setSettings({ handoffPath: "a\nb" }),
    /256|line/i,
  );
  await assert.rejects(
    host.harness.setSettings({ handoffPath: "p".repeat(257) }),
    /256/,
  );
});

test("§18.6: the 2500 limit applies to the REAL handoffPath", async () => {
  // fits under the default path, overflows under a 256-char one —
  // the document is ignored whole and the mandatory tail stays
  const host = await hostWith({
    handoffPath: "/" + "p".repeat(255),
    roleTexts: JSON.stringify({ orchestrator: "y".repeat(650) }),
  });
  assert.match(
    host.harness.needsConfigurationMessages.join(" "),
    /roleTexts/,
  );
  const resolved = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({}),
  );
  const text = resolved.instructions ?? "";
  assert.ok(!text.includes("yyyy"), "addition dropped");
  assert.match(text, /ни sudo/, "mandatory tail intact");
});

function initGitRepo(dir: string): {
  run: (args: string[]) => string;
  cmd: CmdRunner;
} {
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Tester"]);
  run(["config", "user.email", "test@test.local"]);
  run(["add", "-A"]);
  run(["commit", "--allow-empty", "-m", "initial"]);

  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      try {
        const out = execFileSync(file, args, {
          cwd: opts?.cwd ?? dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: any) {
        return {
          exitCode: e.status ?? 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
      }
    },
  };
  return { run, cmd };
}

test("§31.9: CLI delegate forwards --kind, --base-sha, and --head-sha", async () => {
  const dir = makeTempDir("orch-cli-spec-");
  const { run, cmd } = initGitRepo(dir);
  const baseSha = run(["rev-parse", "HEAD"]).trim();
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/feat.md"), "# Spec\n§1 Intro\n");
  run(["add", "."]); run(["commit", "-qm", "docs: add spec"]);
  const headSha = run(["rev-parse", "HEAD"]).trim();

  const { cli } = fakeCli((args) => {
    const key = args.join(" ");
    if (key.startsWith("environment show env_main")) {
      return ok(JSON.stringify({ id: "env_main", path: dir, mergeBaseBranch: "main" }));
    }
    return undefined;
  });
  const host = await hostWith(
    {
      policy: JSON.stringify({
        version: 1,
  publicProjects: ["proj_bb", "proj_main"],
        limits: { maxActive: 5 },
        levels: {
          simple: { chain: ["simple"] },
          review: { chain: ["simple"] },
        },
        routes: { simple: { preset: "simple", provider: "acp-opencode" } },
      }),
    },
    cli,
    {
      threads: {
        get: async () => ({
          id: "thr_coord",
          parentThreadId: null,
          title: "coordinator",
          titleFallback: null,
          originPluginId: null,
          projectId: "proj_bb",
          environmentId: "env_main",
        }),
        spawn: async () => ({ id: "thr_rev" }),
        list: async () => [],
        update: async () => ({}),
      },
    },
    undefined,
    cmd,
  );
  const res = await host.harness.runCli(
    [
      "delegate",
      "PLUG-1",
      "--level",
      "review",
      "--kind",
      "spec_review",
      "--base-sha",
      baseSha,
      "--head-sha",
      headSha,
      "--json",
    ],
    { threadId: "thr_coord" },
  );
  assert.equal(res.exitCode, 0);
  const body = JSON.parse(res.stdout);
  assert.equal(body.ok, true);
  const store = new DelegationStore(host.bb.storage.database());
  const delegation = store.get(body.delegationId);
  assert.ok(delegation?.attach);
  const attach = JSON.parse(delegation.attach);
  assert.equal(attach.kind, "spec_review");
  assert.equal(attach.baseSha, baseSha);
  assert.equal(attach.headSha, headSha);
  assert.ok(attach.repo);
  assert.deepEqual(attach.specPaths, ["docs/specs/feat.md"]);
});

test("§24 п.3 (PLUG-439): checkout-notice — тред-источник не найден в BB → строка не уходит никому", async () => {
  const sent: string[] = [];
  const host = await hostWith({}, fakeCli().cli, {
    threads: {
      get: async () => {
        throw new Error("thread not found");
      },
      send: async (input: { threadId: string }) => {
        sent.push(input.threadId);
        return {};
      },
    },
  } as never);
  const res = await host.harness.runCli(
    ["checkout-notice", "--copy", "/tmp/copy", "--branch", "feature", "--json"],
    { threadId: "thr_ghost" },
  );
  const body = JSON.parse(res.stdout) as {
    ok: boolean;
    data?: { delivered: boolean; targets: string[]; reason?: string };
    delivered?: boolean;
    targets?: string[];
    reason?: string;
  };
  const out = body.data ?? body;
  assert.equal(out.delivered, false);
  assert.deepEqual(out.targets, []);
  assert.match(out.reason ?? "", /thr_ghost не найден в BB/);
  assert.deepEqual(sent, []);
  const txt = await host.harness.runCli(
    ["checkout-notice", "--copy", "/tmp/copy2", "--branch", "feature"],
    { threadId: "thr_ghost" },
  );
  assert.equal(txt.exitCode, 1);
  assert.deepEqual(sent, []);
});

test("§24 п.3 (PLUG-439): checkout-notice — тред существует → строка вызвавшему (родителю)", async () => {
  const sent: string[] = [];
  const host = await hostWith({}, fakeCli().cli, {
    threads: {
      get: async () => ({ id: "thr_src", parentThreadId: "thr_parent" }),
      send: async (input: { threadId: string }) => {
        sent.push(input.threadId);
        return {};
      },
    },
  } as never);
  const res = await host.harness.runCli(
    ["checkout-notice", "--copy", "/tmp/copy", "--branch", "feature"],
    { threadId: "thr_src" },
  );
  assert.equal(res.exitCode, 0);
  assert.deepEqual(sent, ["thr_parent"]);
});

test("§33.0 policy show and validate report the temporary block, the bwrap preflight and route trust", async () => {
  const host = await hostWith();
  for (const command of ["show", "validate"]) {
    recordSandboxProbe(null);
    const text = await host.harness.runCli(["policy", command]);
    assert.equal(text.exitCode, 0);
    assert.match(text.stdout, /route simple: trust=public source=provider-default/);
    assert.match(text.stdout, /zero-leak: песочница не реализована/);
    // Zero-Leak §3.2 п.3: the preflight is reported (diagnostics only).
    assert.match(text.stdout, /zero-leak: проверка bwrap: sandbox-unavailable/);
    const json = await host.harness.runCli(["policy", command, "--json"]);
    assert.equal(json.exitCode, 0);
    const { zeroLeak } = JSON.parse(json.stdout);
    assert.equal(zeroLeak.sandboxAvailable, false);
    assert.equal(zeroLeak.executionMode, "standard");
    assert.equal(zeroLeak.preflight, "sandbox-unavailable");
    assert.match(zeroLeak.status, /zero-leak:/);
    assert.deepEqual(zeroLeak.routes, [
      { name: "simple", trust: "public", trustSource: "provider-default" },
    ]);
    recordSandboxProbe({ available: true });
    try {
      const live = await host.harness.runCli(["policy", command]);
      assert.match(live.stdout, /zero-leak: песочница не реализована/);
      assert.match(live.stdout, /zero-leak: проверка bwrap: available/);
      assert.equal(
        JSON.parse((await host.harness.runCli(["policy", command, "--json"])).stdout).zeroLeak.preflight,
        "available",
      );
    } finally {
      recordSandboxProbe(null);
    }
  }
});

test("§33.0 run-queue CLI blocks a private task before provider dispatch and git side effects", async () => {
  const policy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_stor"],
    levels: { simple: { chain: ["simple"] } },
    routes: { simple: { preset: "simple", provider: "acp-opencode" } },
  });
  let spawnCount = 0;
  const repo = makeTempDir("queue-simple-");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Agent"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "agent@example.test"]);
  writeFileSync(join(repo, "f.txt"), "base\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "base"]);
  const host = await hostWith({ workGraph: "strict", policy }, fakeCli().cli, {
    projects: {
      list: async () => ([{
        id: "proj_stor",
        sources: [{ type: "local_path", path: repo, isDefault: true }],
      }]) as never,
    },
    threads: {
      spawn: async () => {
        spawnCount++;
        throw new Error("provider should not be called");
      },
    },
  });
  const store = new DelegationStore(host.bb.storage.database());
  store.insertTask({
    taskKey: "SYN-1",
    projectId: "proj_stor",
    coordinatorThreadId: "thr_coord",
    route: "simple",
    level: "simple",
    confirmationMode: "auto",
  });
  const result = await host.harness.runCli(["run-queue", "--once", "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(store.getTask("SYN-1")!.status, "blocked");
  assert.equal(store.getTask("SYN-1")!.node, "start");
  assert.equal(store.listTransitions("SYN-1").at(-1)?.reason, "sandbox-not-implemented");
  assert.equal(spawnCount, 0);
  const branch = spawnSync(
    "git",
    ["-C", repo, "rev-parse", "--verify", "refs/heads/bb/syn-1-simple"],
    { encoding: "utf8" },
  );
  assert.notEqual(branch.status, 0, "task branch must not exist after the pre-dispatch refusal");
});

test("§35.8 status <KEY> returns graph state, delegations and releases; missing key is not-found", async () => {
  const host = await hostWith();
  const store = new DelegationStore(host.bb.storage.database());
  store.insertTask({
    taskKey: "ST442-1",
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  store.updateTask("ST442-1", {
    node: "spec_review",
    status: "running",
    spec_review_rounds: 2,
    code_review_rounds: 1,
  });
  const delegation = store.insert({
    taskKey: "ST442-1",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "simple",
    preset: "simple",
    provider: "acp-opencode",
  });
  store.setStatus(delegation.id, "running");
  const release = store.insertRelease({
    taskKey: "ST442-1",
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    repoPath: "/repo",
    branch: "work",
    targetAction: "push",
    targetBranch: "main",
  });
  store.updateRelease(release.id, { status: "failed", error: "check failed" });

  const json = await host.harness.runCli(["status", "ST442-1", "--json"], { threadId: "thr_coord" });
  assert.equal(json.exitCode, 0, json.stderr);
  const body = JSON.parse(json.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.task.task_key, "ST442-1");
  assert.equal(body.task.route, "feature");
  assert.equal(body.task.node, "spec_review");
  assert.equal(body.task.status, "running");
  assert.equal(body.task.spec_review_rounds, 2);
  assert.equal(body.task.code_review_rounds, 1);
  assert.equal(body.activeDelegation.id, delegation.id);
  assert.equal(body.delegations[0].id, delegation.id);
  assert.equal(body.releases[0].id, release.id);

  const text = await host.harness.runCli(["status", "ST442-1"], { threadId: "thr_coord" });
  assert.equal(text.exitCode, 0, text.stderr);
  assert.match(
    text.stdout.split("\n")[0] ?? "",
    /^task ST442-1: route=feature node=spec_review status=running spec_review_rounds=2 code_review_rounds=1$/,
  );
  assert.match(text.stdout, /release#\d+ ST442-1 status=failed/);

  const missing = await host.harness.runCli(["status", "ST442-404", "--json"], { threadId: "thr_coord" });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr + missing.stdout, /not-found|ST442-404/);

  const bare = await host.harness.runCli(["status", "--json"], { threadId: "thr_coord" });
  assert.equal(bare.exitCode, 0);
  const bareBody = JSON.parse(bare.stdout);
  assert.ok(Array.isArray(bareBody.delegations));
  assert.equal(bareBody.task, undefined);
});

test("PLUG-480 acceptance 9/13: recover-spec-amend CLI and RPC repair a stuck cycle with audit", async () => {
  const dir = makeTempDir("plug480-cli-repo-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Tester"]);
  git(["config", "user.email", "test@example.com"]);
  const commit = (file: string, text: string, message: string) => {
    mkdirSync(join(dir, file.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(dir, file), text);
    git(["add", file]);
    git(["commit", "-qm", message]);
    return git(["rev-parse", "HEAD"]);
  };
  commit("README.md", "root\n", "initial");
  const s1 = commit("docs/specs/T.md", "# S1\n", "docs: accepted spec");
  git(["checkout", "-qb", "task-code", s1]);
  const c = commit("src/code.ts", "export const c = 1;\n", "feat: delivered code");
  git(["checkout", "-q", "main"]);
  const m = commit("docs/specs/MAIN.md", "main without C\n", "docs: main after S1");

  const { cli } = fakeCli((args) => {
    if (args.join(" ").startsWith("environment show env_coord")) {
      return ok(JSON.stringify({ id: "env_coord", path: dir, mergeBaseBranch: "main" }));
    }
    return undefined;
  });
  const host = await hostWith({ workGraph: "shadow" }, cli, {
    threads: {
      get: async (a: { threadId?: string } = {}) => ({
        id: a.threadId ?? "thr_coord",
        parentThreadId: null,
        title: "coordinator",
        titleFallback: null,
        originPluginId: null,
        projectId: "proj_main",
        environmentId: "env_coord",
      }),
    } as any,
  });
  const store = new DelegationStore(host.bb.storage.database());
  const insertStuck = (key: string) => {
    store.insertTask({
      taskKey: key,
      projectId: "proj_main",
      projectSource: "tracker",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    } as any);
    store.updateTask(key, {
      node: "spec",
      status: "running",
      result_sha: null,
      payload: JSON.stringify({
        pre_spec_amend_sha: m,
        previous_spec_sha: s1,
        spec_amend_started_at: 100,
      }),
    } as any);
    store.saveSpecContract({
      taskKey: key,
      projectId: "proj_main",
      kind: "behavior_change",
      specPath: "docs/specs/T.md",
      specSha: s1,
      approvalId: `appr:${key}`,
    });
    const row = store.insert({
      taskKey: key,
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "complex",
      route: "simple",
      preset: "simple",
      provider: "p",
      now: 100,
    });
    store.setStatus(row.id, "running");
    store.setStatusIf(row.id, "running", "done");
    (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(c, row.id);
  };

  insertStuck("PLUG-480-CLI");
  const cliRes = await host.harness.runCli(
    ["recover-spec-amend", " plug-480-cli ", "--json"],
    { threadId: "thr_coord" },
  );
  assert.equal(cliRes.exitCode, 0, `${cliRes.stdout} ${cliRes.stderr}`);
  const cliBody = JSON.parse(cliRes.stdout);
  assert.equal(cliBody.ok, true);
  assert.equal(cliBody.outcome, "recovered");
  assert.equal(cliBody.preSpecAmendSha, c);
  assert.equal(cliBody.previousPreSpecAmendSha, m);
  assert.equal(cliBody.nextCommand, `bb orchestrator delegate PLUG-480-CLI --level spec --from ${c}`);
  assert.equal(typeof cliBody.nextStep, "string");
  assert.equal("pre_spec_amend_sha" in cliBody, false, "CLI --json uses camelCase matching RPC");
  assert.equal("previous_pre_spec_amend_sha" in cliBody, false, "CLI --json uses camelCase matching RPC");
  const cliTask = store.getTask("PLUG-480-CLI")!;
  assert.equal(cliTask.result_sha, c);
  assert.ok(store.listTransitions("PLUG-480-CLI").some((row) => row.reason === "spec-amend-base-recovered"));

  insertStuck("PLUG-480-TEXT");
  const textRes = await host.harness.runCli(
    ["recover-spec-amend", "plug-480-text"],
    { threadId: "thr_coord" },
  );
  assert.equal(textRes.exitCode, 0, `${textRes.stdout} ${textRes.stderr}`);
  assert.ok(textRes.stdout.includes("recover-spec-amend PLUG-480-TEXT: recovered"), textRes.stdout);
  assert.ok(textRes.stdout.includes(`prev=${m}`), textRes.stdout);
  assert.ok(textRes.stdout.includes(`pre=${c}`), textRes.stdout);
  assert.ok(textRes.stdout.includes(`bb orchestrator delegate PLUG-480-TEXT --level spec --from ${c}`), textRes.stdout);

  insertStuck("PLUG-480-RPC");
  const rpcBody = await host.harness.callRpc("recover-spec-amend", {
    taskKey: " plug-480-rpc ",
    callerThreadId: "thr_coord",
  }) as any;
  assert.equal(rpcBody.ok, true);
  assert.equal(rpcBody.outcome, "recovered");
  assert.equal(rpcBody.preSpecAmendSha, c);
  assert.equal(rpcBody.previousPreSpecAmendSha, m);
  assert.equal(rpcBody.nextCommand, `bb orchestrator delegate PLUG-480-RPC --level spec --from ${c}`);
  assert.deepEqual(Object.keys(cliBody).sort(), Object.keys(rpcBody).sort(), "CLI --json and RPC share the exact same schema");
  assert.equal(store.getTask("PLUG-480-RPC")!.result_sha, c);
  assert.ok(store.listTransitions("PLUG-480-RPC").some((row) => row.reason === "spec-amend-base-recovered"));

  // Acceptance 13: active delegation -> task-busy with cancel <id> (CLI and RPC)
  insertStuck("PLUG-480-BUSY");
  const activeRow = store.insert({
    taskKey: "PLUG-480-BUSY",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "spec",
    route: "simple",
    preset: "simple",
    provider: "p",
    now: 200,
  });
  store.setStatus(activeRow.id, "running");
  const busyCli = await host.harness.runCli(
    ["recover-spec-amend", "PLUG-480-BUSY", "--json"],
    { threadId: "thr_coord" },
  );
  assert.notEqual(busyCli.exitCode, 0);
  assert.match(`${busyCli.stdout} ${busyCli.stderr}`, /task-busy/);
  assert.match(`${busyCli.stdout} ${busyCli.stderr}`, new RegExp(`bb orchestrator cancel ${activeRow.id}`));
  await assert.rejects(
    host.harness.callRpc("recover-spec-amend", {
      taskKey: "PLUG-480-BUSY",
      callerThreadId: "thr_coord",
    }),
    new RegExp(`task-busy.*bb orchestrator cancel ${activeRow.id}`),
  );

  insertStuck("PLUG-480-DENIED");
  const denied = await host.harness.runCli(
    ["recover-spec-amend", "PLUG-480-DENIED", "--json"],
    { threadId: "thr_other" },
  );
  assert.notEqual(denied.exitCode, 0);
  assert.match(`${denied.stdout} ${denied.stderr}`, /permission-denied/);

  // Acceptance 13: workGraph=off -> graph-disabled (CLI and RPC) + English --help i18n
  const offHost = await hostWith({ workGraph: "off", language: "en" }, cli);
  const offStore = new DelegationStore(offHost.bb.storage.database());
  offStore.insertTask({
    taskKey: "PLUG-480-OFF",
    projectId: "proj_main",
    coordinatorThreadId: "thr_c",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
  } as any);
  const offCli = await offHost.harness.runCli(
    ["recover-spec-amend", "PLUG-480-OFF", "--json"],
    { threadId: "thr_c" },
  );
  assert.notEqual(offCli.exitCode, 0);
  assert.match(`${offCli.stdout} ${offCli.stderr}`, /graph-disabled/);
  await assert.rejects(
    offHost.harness.callRpc("recover-spec-amend", {
      taskKey: "PLUG-480-OFF",
      callerThreadId: "thr_c",
    }),
    /graph-disabled/,
  );
  const recoverCmdEn = offHost.harness.registrations.cli?.commands.find((entry) => entry.name === "recover-spec-amend");
  assert.equal(recoverCmdEn?.summary, "Recover a post-code spec amendment cycle");
  const recoverCmdRu = host.harness.registrations.cli?.commands.find((entry) => entry.name === "recover-spec-amend");
  assert.equal(recoverCmdRu?.summary, "Восстановить цикл правки спецификации после кода");
});

test("PLUG-480 review regression: server delegate path rejects post-code spec opening when repo context is unavailable before insert", async () => {
  const policy = JSON.parse(POLICY_TEXT);
  policy.levels.spec = { chain: ["simple"] };
  const host = await hostWith(
    { workGraph: "shadow", policy: JSON.stringify(policy) },
    fakeCli().cli,
    {
      threads: {
        get: async (a: { threadId?: string } = {}) => ({
          id: a.threadId ?? "thr_coord",
          projectId: "proj_bb",
          environmentId: "missing_env",
        }),
      } as any,
      projects: { list: async () => [] } as any,
    },
  );
  const store = new DelegationStore(host.bb.storage.database());
  const key = "P480-SERVER-NO-REPO";
  const s1 = "1".repeat(40);
  const c = "2".repeat(40);
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_bb",
    kind: "behavior_change",
    specPath: "docs/specs/spec.md",
    specSha: s1,
    approvalId: `appr:${key}`,
  });
  const done = store.insert({
    taskKey: key,
    projectId: "proj_bb",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "simple",
    preset: "simple",
    provider: "p",
  });
  store.setStatus(done.id, "done");
  (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(c, done.id);
  const beforeDelegations = store.delegationsByTask(key).length;

  const res = await host.harness.runCli(
    ["delegate", key, "--level", "spec", "--from", c, "--json"],
    { threadId: "thr_coord" },
  );

  assert.notEqual(res.exitCode, 0, res.stdout);
  assert.match(`${res.stdout} ${res.stderr}`, /git-error/);
  assert.equal(store.delegationsByTask(key).length, beforeDelegations, "server path must reject before store.insert");
  assert.equal(store.getTask(key), null);
});

test("PLUG-480 review regression: recover-spec-amend rejects wrong cwd and missing RPC repo context before any write", async () => {
  const dir = makeTempDir("plug480-trusted-repo-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Tester"]);
  git(["config", "user.email", "test@example.com"]);
  const commit = (file: string, text: string, message: string) => {
    mkdirSync(join(dir, file.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(dir, file), text);
    git(["add", file]);
    git(["commit", "-qm", message]);
    return git(["rev-parse", "HEAD"]);
  };
  commit("README.md", "root\n", "initial");
  const s1 = commit("docs/specs/T.md", "# S1\n", "docs: accepted spec");
  git(["checkout", "-qb", "task-code", s1]);
  const c = commit("src/code.ts", "export const c = 1;\n", "feat: delivered code");
  git(["checkout", "-q", "main"]);
  const m = commit("docs/specs/MAIN.md", "main without C\n", "docs: main after S1");

  const foreign = makeTempDir("plug480-foreign-repo-");
  const foreignGit = (args: string[]) => execFileSync("git", args, { cwd: foreign, encoding: "utf8" }).trim();
  foreignGit(["init", "-q", "-b", "main"]);
  foreignGit(["config", "user.name", "Tester"]);
  foreignGit(["config", "user.email", "test@example.com"]);
  writeFileSync(join(foreign, "README.md"), "foreign\n");
  foreignGit(["add", "README.md"]);
  foreignGit(["commit", "-qm", "foreign initial"]);

  const host = await hostWith(
    { workGraph: "shadow" },
    fakeCli().cli,
    {
      threads: {
        get: async (a: { threadId?: string } = {}) => ({
          id: a.threadId ?? "thr_coord",
          projectId: "proj_main",
          environmentId: "missing_env",
        }),
      } as any,
      projects: { list: async () => [] } as any,
    },
  );
  const store = new DelegationStore(host.bb.storage.database());
  const insertStuck = (key: string) => {
    store.insertTask({
      taskKey: key,
      projectId: "proj_main",
      projectSource: "tracker",
      coordinatorThreadId: "thr_coord",
      route: "feature",
      level: "complex",
      confirmationMode: "auto",
    } as any);
    store.updateTask(key, {
      node: "spec",
      status: "running",
      result_sha: null,
      payload: JSON.stringify({
        pre_spec_amend_sha: m,
        previous_spec_sha: s1,
        spec_amend_started_at: 100,
      }),
    } as any);
    store.saveSpecContract({
      taskKey: key,
      projectId: "proj_main",
      kind: "behavior_change",
      specPath: "docs/specs/T.md",
      specSha: s1,
      approvalId: `appr:${key}`,
    });
    const row = store.insert({
      taskKey: key,
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "complex",
      route: "simple",
      preset: "simple",
      provider: "p",
    });
    store.setStatus(row.id, "done");
    (store as any).db.prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(c, row.id);
  };

  insertStuck("P480-WRONG-CWD");
  const beforeWrong = store.getTask("P480-WRONG-CWD")!;
  const beforeWrongTransitions = store.listTransitions("P480-WRONG-CWD").length;
  const wrong = await host.harness.runCli(
    ["recover-spec-amend", "P480-WRONG-CWD", "--json"],
    { threadId: "thr_coord", cwd: foreign },
  );
  assert.notEqual(wrong.exitCode, 0, wrong.stdout);
  assert.match(`${wrong.stdout} ${wrong.stderr}`, /git-error/);
  const afterWrong = store.getTask("P480-WRONG-CWD")!;
  assert.equal(afterWrong.payload, beforeWrong.payload, "wrong cwd must not reset or recover the cycle");
  assert.equal(afterWrong.result_sha, null);
  assert.equal(store.listTransitions("P480-WRONG-CWD").length, beforeWrongTransitions, "no audit write before git-error");

  const worktrees = new CoordinatorWorktreeStore(host.bb.storage.database());
  worktrees.register({
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    envId: "missing_env",
    hostId: "host_test",
    repoRoot: dir,
    worktreePath: dir,
    branch: "main",
  }, 100);
  insertStuck("P480-CONFIRMED-CWD");
  const confirmed = await host.harness.runCli(
    ["recover-spec-amend", "P480-CONFIRMED-CWD", "--json"],
    { threadId: "thr_coord", cwd: dir },
  );
  assert.equal(confirmed.exitCode, 0, `${confirmed.stdout} ${confirmed.stderr}`);
  const confirmedBody = JSON.parse(confirmed.stdout);
  assert.equal(confirmedBody.outcome, "recovered");
  assert.equal(confirmedBody.preSpecAmendSha, c);
  assert.equal(confirmedBody.previousPreSpecAmendSha, m);
  assert.equal(store.getTask("P480-CONFIRMED-CWD")!.result_sha, c);

  insertStuck("P480-RPC-NO-REPO");
  const beforeRpc = store.getTask("P480-RPC-NO-REPO")!;
  const beforeRpcTransitions = store.listTransitions("P480-RPC-NO-REPO").length;
  await assert.rejects(
    host.harness.callRpc("recover-spec-amend", {
      taskKey: "P480-RPC-NO-REPO",
      callerThreadId: "thr_coord",
    }),
    /git-error/,
  );
  const afterRpc = store.getTask("P480-RPC-NO-REPO")!;
  assert.equal(afterRpc.payload, beforeRpc.payload, "RPC without trusted repo context must not write");
  assert.equal(afterRpc.result_sha, null);
  assert.equal(store.listTransitions("P480-RPC-NO-REPO").length, beforeRpcTransitions, "no RPC audit write before git-error");
});

test("PLUG-480 review regression: ownerApprove RPC and approve CLI fail closed before reset when repo context is missing or foreign", async () => {
  const foreign = makeTempDir("plug480-approve-foreign-");
  const foreignGit = (args: string[]) => execFileSync("git", args, { cwd: foreign, encoding: "utf8" }).trim();
  foreignGit(["init", "-q", "-b", "main"]);
  foreignGit(["config", "user.name", "Tester"]);
  foreignGit(["config", "user.email", "test@example.com"]);
  writeFileSync(join(foreign, "README.md"), "foreign\n");
  foreignGit(["add", "README.md"]);
  foreignGit(["commit", "-qm", "foreign initial"]);

  const host = await hostWith(
    { workGraph: "strict" },
    fakeCli().cli,
    {
      threads: {
        get: async (a: { threadId?: string } = {}) => ({
          id: a.threadId ?? "coord-thread",
          projectId: "main-project",
          environmentId: "missing-env",
        }),
      } as any,
      projects: { list: async () => [] } as any,
    },
  );
  const store = new DelegationStore(host.bb.storage.database());
  const key = "P480-APPROVE-NO-REPO";
  const s1 = "1".repeat(40);
  const c = "2".repeat(40);
  const s2 = "3".repeat(40);
  store.insertTask({
    taskKey: key,
    projectId: "main-project",
    coordinatorThreadId: "coord-thread",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
  } as any);
  store.updateTask(key, {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s2,
    result_sha: c,
    payload: JSON.stringify({
      gate_stage: "pre_code",
      pre_spec_amend_sha: c,
      previous_spec_sha: s1,
      spec_amend_started_at: 100,
    }),
  } as any);
  store.saveSpecContract({
    taskKey: key,
    projectId: "main-project",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    specSha: s1,
    approvalId: `appr:${key}`,
  });
  const before = store.getTask(key)!;
  const beforeTransitions = store.listTransitions(key).length;

  const prevThreadEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    await assert.rejects(
      host.harness.callRpc("ownerApprove", { taskKey: key }),
      /spec-gate-violation/,
    );
    const afterRpc = store.getTask(key)!;
    assert.equal(afterRpc.payload, before.payload, "ownerApprove RPC must not reset valid cycle without trusted repo");
    assert.equal(afterRpc.node, "owner_gate");
    assert.equal(store.listTransitions(key).length, beforeTransitions);

    const cliRes = await host.harness.runCli(
      ["approve", key, "--json"],
      { cwd: foreign },
    );
    assert.notEqual(cliRes.exitCode, 0, cliRes.stdout);
    assert.match(`${cliRes.stdout} ${cliRes.stderr}`, /spec-gate-violation/);
    const afterCli = store.getTask(key)!;
    assert.equal(afterCli.payload, before.payload, "approve CLI must not reset valid cycle from a foreign cwd");
    assert.equal(afterCli.node, "owner_gate");
    assert.equal(store.listTransitions(key).length, beforeTransitions);
  } finally {
    if (prevThreadEnv !== undefined) process.env.BB_THREAD_ID = prevThreadEnv;
  }
});

test("PLUG-480 review #4879: ownerReject RPC and reject --target spec CLI never prove the code tip in a foreign cwd", async () => {
  const foreign = makeTempDir("plug480-reject-foreign-");
  const foreignGit = (args: string[]) => execFileSync("git", args, { cwd: foreign, encoding: "utf8" }).trim();
  foreignGit(["init", "-q", "-b", "main"]);
  foreignGit(["config", "user.name", "Tester"]);
  foreignGit(["config", "user.email", "test@example.com"]);
  writeFileSync(join(foreign, "README.md"), "foreign\n");
  foreignGit(["add", "README.md"]);
  foreignGit(["commit", "-qm", "foreign initial"]);
  const foreignHead = foreignGit(["rev-parse", "HEAD"]);

  const host = await hostWith(
    { workGraph: "strict" },
    fakeCli().cli,
    {
      threads: {
        get: async (a: { threadId?: string } = {}) => ({
          id: a.threadId ?? "coord-thread",
          projectId: "main-project",
          environmentId: "missing-env",
        }),
        send: async () => ({}),
      } as any,
      projects: { list: async () => [] } as any,
    },
  );
  const store = new DelegationStore(host.bb.storage.database());
  const insertReviewTask = (key: string, codeSha: string | null) => {
    store.insertTask({
      taskKey: key,
      projectId: "main-project",
      coordinatorThreadId: "coord-thread",
      route: "feature",
      level: "complex",
      confirmationMode: "manual",
    } as any);
    store.updateTask(key, { node: "review", status: "running", result_sha: null, payload: null } as any);
    if (codeSha) {
      const row = store.insert({
        taskKey: key,
        coordinatorThreadId: "coord-thread",
        projectId: "main-project",
        level: "complex",
        route: "simple",
        preset: "simple",
        provider: "p",
        now: 200,
      });
      store.setStatus(row.id, "done");
      (host.bb.storage.database() as any).prepare("UPDATE delegations SET result_sha = ? WHERE id = ?").run(codeSha, row.id);
    }
  };

  const prevThreadEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    // RPC: coordinator worktree is unresolvable → git-error, no fallback to process.cwd().
    const rpcKey = "P480-REJECT-RPC";
    insertReviewTask(rpcKey, foreignHead);
    const rpcBefore = store.getTask(rpcKey)!;
    const rpcTransitions = store.listTransitions(rpcKey).length;
    await assert.rejects(
      host.harness.callRpc("ownerReject", { taskKey: rpcKey, target: "spec", reason: "amend" }),
      /git-error/,
    );
    assert.equal(store.getTask(rpcKey)!.node, "review");
    assert.equal(store.getTask(rpcKey)!.payload, rpcBefore.payload);
    assert.equal(store.listTransitions(rpcKey).length, rpcTransitions);

    // CLI from a foreign repository cwd: the foreign HEAD is a valid commit
    // there, but the cwd is not the task repository → git-error, no cycle.
    const cliRef = "P480-REJECT-CLI";
    insertReviewTask(cliRef, foreignHead);
    const cliTransitions = store.listTransitions(cliRef).length;
    const cliRes = await host.harness.runCli(
      ["reject", cliRef, "--target", "spec", "--reason", "amend", "--json"],
      { cwd: foreign },
    );
    assert.notEqual(cliRes.exitCode, 0, cliRes.stdout);
    assert.match(`${cliRes.stdout} ${cliRes.stderr}`, /git-error/);
    const cliTask = store.getTask(cliRef)!;
    assert.equal(cliTask.node, "review");
    assert.equal(JSON.parse(cliTask.payload ?? "{}").pre_spec_amend_sha, undefined, "foreign HEAD never becomes pre_spec_amend_sha");
    assert.equal(store.listTransitions(cliRef).length, cliTransitions);

    // Without any code evidence the return into spec needs no repository.
    const noCodeKey = "P480-REJECT-NO-CODE";
    insertReviewTask(noCodeKey, null);
    const ok = await host.harness.callRpc("ownerReject", { taskKey: noCodeKey, target: "spec", reason: "amend" }) as any;
    assert.equal(ok.ok, true);
    assert.equal(store.getTask(noCodeKey)!.node, "spec");
    assert.equal(JSON.parse(store.getTask(noCodeKey)!.payload ?? "{}").pre_spec_amend_sha, undefined);
  } finally {
    if (prevThreadEnv !== undefined) process.env.BB_THREAD_ID = prevThreadEnv;
  }
});

test("EXT-TASKS-RPC (R1, R9) run-queue and watchdog share SDK admission and ignore SQLite paths", async (t) => {
  const dataDir = makeTempDir("orch-tracker-rpc-");
  const tasksDir = join(dataDir, "plugins", "tasks");
  const marker = join(tasksDir, "data.db");
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(marker, "Tasks database marker");
  const mtime = statSync(marker).mtimeMs;
  for (const [name, value] of [["BB_TASKS_DB_PATH", marker], ["BB_DATA_DIR", dataDir]]) {
    const saved = process.env[name!];
    process.env[name!] = value;
    t.after(() => {
      if (saved === undefined) delete process.env[name!];
      else process.env[name!] = saved;
    });
  }

  const rpcKeys: string[] = [];
  let down = false;
  const { cli, calls } = fakeCli();
  const host = await hostWith(
    { workGraph: "off", workGraphProjects: JSON.stringify({ proj_bb: "shadow" }) },
    cli,
    {
      plugins: {
        async callRpc({ pluginId, method, input, outputSchema, signal }) {
          assert.equal(pluginId, "tasks");
          assert.equal(method, "getTaskByKey");
          assert.ok(signal instanceof AbortSignal);
          assert.ok(input && typeof input === "object" && "taskKey" in input);
          const resource = String(input.taskKey);
          rpcKeys.push(resource);
          assert.deepEqual(input, { taskKey: resource });
          assert.deepEqual(outputSchema.parse({ task: null }), { task: null });
          assert.throws(() => outputSchema.parse({}));
          const result = { task: { status: "done", key: resource } };
          assert.deepEqual(outputSchema.parse(result), result);
          if (down) throw { status: 503, code: "plugin_not_running" };
          return outputSchema.parse(result);
        },
      },
    },
    undefined,
    undefined,
    dataDir,
  );
  const store = new DelegationStore(host.bb.storage.database());
  const insertShadow = (taskKey: string) => {
    store.insertTask({
      taskKey, projectId: "proj_bb", coordinatorThreadId: "thr_coord",
      route: "simple", level: "simple", confirmationMode: "auto",
    });
  };
  const insertPending = (taskKey: string) => {
    store.setThreadRole("thr_coord", "orchestrator", "hook");
    const row = store.insert({
      taskKey, projectId: "proj_bb", coordinatorThreadId: "thr_coord",
      route: "simple", level: "simple", preset: "simple", provider: "acp-opencode",
    });
    store.setStatus(row.id, "failed");
  };
  const runQueue = () => host.harness.runCli(["run-queue", "--once", "--json"]);
  const reconcile = () => host.harness.runCli(["reconcile", "--json"]);

  insertShadow("PLUG-7");
  assert.equal((await runQueue()).exitCode, 0);
  assert.deepEqual(rpcKeys, ["PLUG-7"]);
  assert.equal(store.getTask("PLUG-7")?.status, "done");

  insertPending("PLUG-8");
  insertShadow("PLUG-9");
  const first = await reconcile();
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).upstream.trackerChecked, 1);
  assert.deepEqual(rpcKeys, ["PLUG-7", "PLUG-9", "PLUG-8"]);
  assert.equal(store.getTask("PLUG-9")?.status, "done");

  down = true;
  for (const key of ["PLUG-11", "PLUG-12", "PLUG-13"]) insertShadow(key);
  assert.equal((await runQueue()).exitCode, 0);
  assert.deepEqual(rpcKeys.slice(3), ["PLUG-11", "PLUG-12", "PLUG-13"]);
  insertPending("PLUG-14");
  const duringOutage = await reconcile();
  assert.equal(duringOutage.exitCode, 0, duringOutage.stderr);
  assert.equal(JSON.parse(duringOutage.stdout).upstream.trackerChecked, 2);
  assert.equal(rpcKeys.length, 6);
  assert.equal(calls.filter(([area, method]) => area === "tasks" && method === "show").length, 0);

  assert.equal(readFileSync(marker, "utf8"), "Tasks database marker");
  assert.equal(statSync(marker).mtimeMs, mtime);
  assert.deepEqual(readdirSync(tasksDir), ["data.db"]);
});

test("PLUG-591 (§52.5 п.4–5): `holds` lists and clears quota holds only", async () => {
  // The suite itself may run inside a bb thread — here the owner calls.
  const savedThread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const host = await hostWith({}, fakeCli().cli, {
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          parentThreadId: null,
          title: null,
          titleFallback: null,
          originPluginId: null,
          projectId: "proj_main",
        }),
      } as never,
    });
    const store = new DelegationStore(host.bb.storage.database());
    const until = Date.now() + 3_600_000;
    const run = (args: string[], threadId?: string) =>
      host.harness.runCli(["holds", ...args], threadId ? { threadId } : undefined);

    assert.match((await run([])).stdout, /удержаний квоты нет/);
    const place = () =>
      store.hold("ultra", until, "monthly limit", "quota", {
        kind: "long", token: "t", probeAt: until - 60_000, probeRoute: "r1",
      });
    place();
    store.hold("boxed", until, "sandbox-unavailable: no bwrap", "sandbox");
    store.hold("ultra", until, "sandbox-unavailable: no bwrap", "sandbox");
    store.hold("past", Date.now() - 1, "expired");

    const text = await run([]);
    assert.equal(text.exitCode, 0);
    assert.match(text.stdout, /^ultra: long .*monthly limit\n$/);
    assert.ok(text.stdout.includes(new Date(until).toISOString()));
    assert.deepEqual(JSON.parse((await run(["--json"])).stdout), {
      ok: true,
      holds: [{ group: "ultra", kind: "long", until, probeAt: until - 60_000, reason: "monthly limit" }],
    });

    const code = async (args: string[], threadId?: string) => {
      const res = await run([...args, "--json"], threadId);
      return res.exitCode === 0 ? "ok" : JSON.parse(res.stdout).error.code;
    };
    assert.equal(await code(["clear", "boxed"]), "not-found");
    assert.equal(await code(["clear", "nope"]), "not-found");
    assert.equal(await code(["clear"]), "invalid-arguments");
    assert.equal(await code(["drop", "ultra"]), "invalid-arguments");

    store.setThreadRole("thr_exec", "executor", "delegate");
    store.setThreadRole("thr_help", "helper", "delegate");
    store.setThreadRole("thr_deleg_arch", "architect", "delegate");
    store.setThreadRole("thr_coord", "orchestrator", "owner");
    store.setThreadRole("thr_arch", "architect", "owner");
    for (const thread of ["thr_exec", "thr_help", "thr_deleg_arch"]) {
      assert.equal(await code(["clear", "ultra"], thread), "caller-not-allowed", thread);
      assert.ok(store.isHeld("ultra", Date.now(), "quota"));
    }
    for (const thread of [undefined, "thr_coord", "thr_arch"]) {
      assert.equal(await code(["clear", "ultra"], thread), "ok", String(thread));
      assert.equal(store.isHeld("ultra", Date.now(), "quota"), false);
      place();
    }
    assert.ok(store.isHeld("ultra", Date.now(), "sandbox"), "the sandbox block stays");
    assert.ok(store.isHeld("boxed", Date.now(), "sandbox"));
  } finally {
    if (savedThread !== undefined) process.env.BB_THREAD_ID = savedThread;
  }
});

// ── §53.4 (PLUG-631): `bb orchestrator wait` ──────────────────────────

async function waitHost(settings: Record<string, string | boolean> = {}) {
  const host = await hostWith(settings);
  const db = host.bb.storage.database();
  const store = new DelegationStore(db);
  const add = (
    taskKey: string,
    opts: { noCode?: boolean; status?: "running" | "done" | "failed" } = {},
  ) => {
    const row = store.insert({
      taskKey, projectId: "proj_main", coordinatorThreadId: "thr_demo_c1",
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode", noCode: opts.noCode,
    });
    store.setStatus(row.id, opts.status ?? "done");
    return row.id;
  };
  const run = (args: string[], threadId?: string) =>
    host.harness.runCli(args, threadId ? { threadId } : undefined);
  const json = async (args: string[], threadId?: string) =>
    JSON.parse((await run([...args, "--json"], threadId)).stdout);
  /** `ok` or the refusal's code. */
  const code = async (args: string[], threadId?: string): Promise<string> => {
    const body = await json(args, threadId);
    return body.ok ? "ok" : body.error.code;
  };
  return { store, add, run, json, code };
}

test("PLUG-631 §53.4 п.2 (N14): the refusals of `wait` and their order", () => asOwner(async () => {
  const h = await waitHost({ workGraph: "strict" });
  h.add("DEMO-1", { noCode: true });
  h.add("DEMO-2", { status: "running" });
  h.add("DEMO-3");
  h.add("DEMO-4", { status: "running" });
  for (const key of ["DEMO-3", "DEMO-4"]) {
    h.store.insertTask({
      taskKey: key, projectId: "proj_main", coordinatorThreadId: "thr_demo_c1",
      route: "simple", level: "simple", confirmationMode: "auto",
    });
  }
  const C = "thr_demo_c1";
  const X = "thr_demo_exec";
  const why = ["--reason", "ждём ответа"];
  const cases: [string[], string | undefined, string][] = [
    [["wait"], C, "invalid-arguments"],
    [["wait", ...why], C, "invalid-arguments"],
    [["wait", "DEMO-1"], C, "invalid-arguments"],
    [["wait", "DEMO-1", ...why, "--clear"], C, "invalid-arguments"],
    [["wait", "DEMO-1", "--reason"], C, "invalid-arguments"],
    [["wait", "DEMO-1", "--reason", "   "], C, "invalid-arguments"],
    [["wait", "DEMO-1", "--reason", "a\nb"], C, "invalid-arguments"],
    [["wait", "DEMO-1", "--reason", "я".repeat(301)], C, "invalid-arguments"],
    [["wait", "DEMO-1", "--reason", "ждём", "ответа"], C, "invalid-arguments"],
    [["wait", "DEMO-9", ...why], C, "no-delegation"],
    [["wait", "DEMO-9", "--clear"], C, "no-delegation"],
    [["wait", "DEMO-1", ...why], X, "caller-not-allowed"],
    [["wait", "DEMO-1", "--clear"], X, "caller-not-allowed"],
    [["wait", "DEMO-3", ...why], C, "graph-managed"],
    [["wait", "DEMO-2", ...why], C, "task-active"],
    // Several reasons at once — the first in the order answers.
    [["wait", "DEMO-9", "--reason", ""], X, "invalid-arguments"],
    [["wait", "DEMO-9", ...why], X, "no-delegation"],
    [["wait", "DEMO-4", ...why], X, "caller-not-allowed"],
    [["wait", "DEMO-4", ...why], C, "graph-managed"],
    // `--clear` is not stopped by the graph or a live round.
    [["wait", "DEMO-2", "--clear"], C, "ok"],
    [["wait", "DEMO-4", "--clear"], C, "ok"],
    // Outside `task_queue` the task is not the graph's, strict or not.
    [["wait", "DEMO-1", "--reason", "я".repeat(300)], C, "ok"],
    [["wait", "demo-1", ...why], undefined, "ok"],
  ];
  for (const [args, thread, expected] of cases) {
    assert.equal(await h.code(args, thread), expected, `${args.join(" ").slice(0, 60)} (${thread})`);
  }
  assert.equal((await h.run(["wait", "DEMO-2", ...why], C)).exitCode, 1);
}));

test("PLUG-631 §53.4 п.6 (N15): the mark is seen in status and show of every row of the task", () => asOwner(async () => {
  const h = await waitHost();
  const code = h.add("DEMO-1");
  const review = h.add("DEMO-1", { noCode: true });
  h.add("DEMO-2", { noCode: true });
  h.store.setThreadRole("thr_demo_c1", "orchestrator", "owner");
  const views = async () => ({
    status: await h.json(["status"]),
    key: await h.json(["status", "DEMO-1"]),
    code: await h.json(["show", String(code)]),
    review: await h.json(["show", String(review)]),
  });
  const before = await views();
  assert.deepEqual(before.status.delegations.map((d: { wait: unknown }) => d.wait), [null, null, null]);
  assert.equal(before.key.wait, null);
  assert.equal(before.code.delegation.wait, null);
  assert.doesNotMatch((await h.run(["status"])).stdout, /ждёт человека/);

  const t0 = Date.now();
  const set = await h.json(["wait", "DEMO-1", "--reason", " владелец смотрит спеку "], "thr_demo_c1");
  assert.deepEqual(Object.keys(set).sort(), ["ok", "task_key", "wait"]);
  assert.equal(set.task_key, "DEMO-1");
  assert.ok(set.wait.set_at >= t0);
  assert.deepEqual(set.wait, {
    reason: "владелец смотрит спеку", set_at: set.wait.set_at,
    delegation_id: review, coordinator_thread_id: "thr_demo_c1",
  });
  assert.ok(h.store.coordinatorWatchdogGet("thr_demo_c1")!.last_activity_at >= t0, "a productive action");

  const after = await views();
  for (const d of after.status.delegations as { task_key: string; wait: unknown }[]) {
    assert.deepEqual(d.wait, d.task_key === "DEMO-1" ? set.wait : null);
  }
  assert.deepEqual(after.key.wait, set.wait);
  for (const d of after.key.delegations) assert.deepEqual(d.wait, set.wait);
  assert.deepEqual(after.code.delegation.wait, set.wait, "the code row too");
  assert.deepEqual(after.review.delegation.wait, set.wait);
  const line = `DEMO-1: ждёт человека с ${new Date(set.wait.set_at).toISOString()}: владелец смотрит спеку`;
  for (const args of [["status"], ["status", "DEMO-1"], ["show", String(code)], ["show", String(review)]]) {
    assert.equal((await h.run(args)).stdout.split(line).length - 1, 1, args.join(" "));
  }

  // A repeat replaces, `--clear` removes and is fine without a mark.
  assert.equal((await h.json(["wait", "DEMO-1", "--reason", "другое"])).wait.reason, "другое");
  assert.equal((await h.run(["wait", "DEMO-1", "--clear"])).exitCode, 0);
  assert.deepEqual(await h.json(["wait", "DEMO-1", "--clear"]), { ok: true, task_key: "DEMO-1", wait: null });
  assert.equal((await h.json(["status", "DEMO-1"])).wait, null);
}));

test("PLUG-631 §53.4 п.6: a refused `wait` is not a productive action", () => asOwner(async () => {
  const h = await waitHost();
  h.add("DEMO-1", { status: "running" });
  h.store.setThreadRole("thr_demo_c1", "orchestrator", "owner");
  assert.equal(await h.code(["wait", "DEMO-1", "--reason", "рано"], "thr_demo_c1"), "task-active");
  assert.equal(h.store.coordinatorWatchdogGet("thr_demo_c1"), undefined);
}));

test("PLUG-631 §53.4 (N5): after a handover the successor marks, the old coordinator may not", () => asOwner(async () => {
  const h = await waitHost();
  for (const id of [h.add("DEMO-1"), h.add("DEMO-1", { noCode: true })]) {
    h.store.setResultNotified(id, "plugin");
  }
  const why = ["wait", "DEMO-1", "--reason", "ждём"];
  assert.equal(await h.code(why, "thr_demo_c1"), "ok");
  h.store.rebindCoordinator("thr_demo_c1", "thr_demo_c2");
  assert.equal((await h.json(["status", "DEMO-1"])).wait, null, "the old mark is void");
  assert.equal(await h.code(why, "thr_demo_c1"), "caller-not-allowed");
  assert.equal(await h.code(why, "thr_demo_c2"), "ok");
  const owner = await h.json(["wait", "DEMO-1", "--reason", "ждём владельца"]);
  assert.equal(owner.wait.coordinator_thread_id, "thr_demo_c2", "a call without a thread records the successor");
}));

test("PLUG-631 §53.4 п.4 (N12, N13): `cancel` clears the mark by any reference and caller, its refusals do not", () => asOwner(async () => {
  const h = await waitHost();
  const settled = h.add("DEMO-1", { noCode: true });
  const failed = h.add("DEMO-2", { status: "failed" });
  const other = h.add("DEMO-3", { status: "failed" });
  for (const key of ["DEMO-1", "DEMO-2", "DEMO-3"]) {
    assert.equal(await h.code(["wait", key, "--reason", "ждём"], "thr_demo_c1"), "ok");
  }
  const marked = async (key: string) => (await h.json(["status", key])).wait !== null;
  assert.equal(await h.code(["cancel", String(settled)]), "not-active");
  assert.ok(await marked("DEMO-1"), "nothing to cancel");
  assert.equal(await h.code(["cancel", String(failed)], "thr_demo_c2"), "not-a-coordinator");
  assert.ok(await marked("DEMO-2"), "a foreign thread");
  assert.equal(await h.code(["cancel", String(failed)]), "ok");
  assert.equal(h.store.clearCoordinatorWait("DEMO-2"), false, "the owner, without a thread");
  assert.equal(await h.code(["cancel", String(other)], "thr_demo_c1"), "ok");
  assert.equal(h.store.clearCoordinatorWait("DEMO-3"), false);
}));

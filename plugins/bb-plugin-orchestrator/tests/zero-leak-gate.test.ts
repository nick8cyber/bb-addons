import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { parsePolicy, pickRoute } from "../src/policy.js";
import {
  ZERO_LEAK_SANDBOX_AVAILABLE,
  effectiveRouteTrust,
  normalizeGitOrigin,
  isConfidentialProject,
  zeroLeakGate,
  attachPresetSnapshot,
  attachReleaseRepoBinding,
  presetSnapshotFrom,
  withPresetSnapshot,
  withReleaseRepoBinding,
} from "../src/zero-leak-gate.js";
import { runDelegate, dispatchToRoute, finishDispatchSteps, retrySetupSteps, type DispatchStepsDeps } from "../src/delegate.js";
import { runHelper, type HelperDeps } from "../src/helper.js";
import { runRelease, pumpReleases } from "../src/release.js";
import { zlGitR, zlMakeDeps, zlMakeRepo, ZL_COORD } from "./zero-leak-release-harness.js";
import { createWatchdog, type WatchdogThreads } from "../src/watchdog.js";
import { OrchestratorError } from "../src/errors.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const opaqueOrigin = "ext::ssh -i /key user@example.com %S /repo";
const caller: ThreadFacts = {
  threadId: "thr_c",
  parentThreadId: null,
  title: "coord",
  originPluginId: null,
  projectId: "proj_m",
};
const preset = {
  providerId: "acp-opencode",
  modelId: null,
  reasoningLevel: null,
  serviceTier: null,
  permissionMode: "full",
  environmentKind: "project-default",
  baseBranch: null,
  machineId: null,
  instructions: "",
};
const taskJson = JSON.stringify({
  task: { id: "task-1", key: "PLUG-1", title: "do", status: "todo" },
  project: { linkedBbProjectId: "proj_m" },
  subtasks: [],
  attachments: [],
  comments: [],
});
const policyText = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["pub", "safe"] } },
    routes: {
      pub: { preset: "pub", provider: "acp-opencode" },
      safe: { preset: "safe", provider: "acp-devin" },
    },
    ...extra,
  });
const presets = new Set(["pub", "safe", "one"]);
function store() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}
function cliWithPreset(provider = "acp-opencode", task = true): BbCli {
  return {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return task
          ? ok(taskJson)
          : ok(JSON.stringify({ task: { id: "task-1", key: "PLUG-1" }, project: {} }));
      }
      if (key.startsWith("tasks preset show")) {
        const candidate = args[3] === "pub" && provider === "acp-devin" ? "acp-opencode" : provider;
        return ok(JSON.stringify({ preset: { ...preset, providerId: candidate, ...(provider === "acp-devin" ? { modelId: "swe-2-1-medium", reasoningLevel: "max" } : {}) } }));
      }
      if (key.startsWith("thread show")) {
        return ok(JSON.stringify({ thread: { parentThreadId: "thr_c", parentNotifications: "auto", visibility: "hidden" } }));
      }
      if (key.startsWith("thread options")) return ok(JSON.stringify({ options: [] }));
      return ok();
    },
  };
}
function delegateDeps(policy: string, cli: BbCli) {
  const s = store();
  const spawnArgs: Record<string, unknown>[] = [];
  const cliCalls: string[] = [];
  const wrapped: BbCli = {
    run: async (args, opts) => {
      cliCalls.push(args.join(" "));
      return cli.run(args, opts);
    },
  };
  const deps = {
    store: s,
    bbCli: wrapped,
    threads: {
      spawn: async (args: Record<string, unknown>) => {
        spawnArgs.push(args);
        return { id: "thr_e" };
      },
      list: async () => [],
      update: async () => ({}),
      stop: async () => ({}),
      updatePluginMetadata: async () => ({}),
    },
    loadPolicy: async () => parsePolicy(policy, presets),
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => undefined,
    },
    primaryHostId: async () => "host_1",
  };
  return { deps: deps as never, store: s, spawnArgs, cliCalls };
}

test("§33.0 п.1: provider trust defaults and explicit elevation", () => {
  assert.equal(effectiveRouteTrust({ provider: "acp-devin" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "claude-code" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "codex" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "agy" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "acp-antigravity" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "acp-opencode" }).trust, "public");
  assert.equal(effectiveRouteTrust({ provider: "acp-web-gemini" }).trust, "public");
  assert.equal(effectiveRouteTrust({ provider: "unknown" }).trust, "public");
  const explicit = effectiveRouteTrust({ provider: "agy", trust: "trusted-local" });
  assert.deepEqual(explicit, { trust: "trusted-local", trustSource: "explicit" });
});

test("PLUG-522 (T1): agy and acp-antigravity default to trusted-cloud while public defaults and explicit overrides hold", () => {
  assert.deepEqual(effectiveRouteTrust({ provider: "agy" }), {
    trust: "trusted-cloud",
    trustSource: "provider-default",
  });
  assert.deepEqual(effectiveRouteTrust({ provider: "acp-antigravity" }), {
    trust: "trusted-cloud",
    trustSource: "provider-default",
  });
  for (const provider of [
    "acp-opencode",
    "acp-web-gemini",
    "acp-web-gemini-aistudio",
    "acp-cline",
    "unknown-provider",
  ]) {
    assert.deepEqual(
      effectiveRouteTrust({ provider }),
      { trust: "public", trustSource: "provider-default" },
      provider,
    );
  }
  assert.deepEqual(effectiveRouteTrust({ provider: "agy", trust: "public" }), {
    trust: "public",
    trustSource: "explicit",
  });
  assert.deepEqual(effectiveRouteTrust({ provider: "acp-antigravity", trust: "public" }), {
    trust: "public",
    trustSource: "explicit",
  });
  assert.deepEqual(effectiveRouteTrust({ provider: "agy", trust: "trusted-local" }), {
    trust: "trusted-local",
    trustSource: "explicit",
  });
  assert.deepEqual(effectiveRouteTrust({ provider: "agy", trust: "trusted-cloud" }), {
    trust: "trusted-cloud",
    trustSource: "explicit",
  });
  assert.deepEqual(effectiveRouteTrust({ provider: "acp-opencode", trust: "trusted-cloud" }), {
    trust: "trusted-cloud",
    trustSource: "explicit",
  });
});

test("PLUG-522 (T2): parsePolicy emits no route-trust-elevated for agy or acp-antigravity, keeps warning for acp-opencode", () => {
  const knownPresets = new Set(["p-agy", "p-agy-exp", "p-antig", "p-antig-exp", "p-pub"]);
  const warningText = (w: string | { message: string }) => (typeof w === "string" ? w : w.message);

  const agyLoaded = parsePolicy(
    JSON.stringify({
      version: 1,
      levels: { simple: { chain: ["r-agy", "r-agy-exp", "r-antig", "r-antig-exp"] } },
      routes: {
        "r-agy": { preset: "p-agy", provider: "agy" },
        "r-agy-exp": { preset: "p-agy-exp", provider: "agy", trust: "trusted-cloud" },
        "r-antig": { preset: "p-antig", provider: "acp-antigravity" },
        "r-antig-exp": { preset: "p-antig-exp", provider: "acp-antigravity", trust: "trusted-cloud" },
      },
    }),
    knownPresets,
  );
  assert.deepEqual(agyLoaded.errors, []);
  assert.equal(
    agyLoaded.warnings.some((w) => warningText(w).includes("route-trust-elevated")),
    false,
  );

  const elevatedPub = parsePolicy(
    JSON.stringify({
      version: 1,
      levels: { simple: { chain: ["r-pub"] } },
      routes: {
        "r-pub": { preset: "p-pub", provider: "acp-opencode", trust: "trusted-cloud" },
      },
    }),
    knownPresets,
  );
  assert.deepEqual(elevatedPub.errors, []);
  assert.equal(
    elevatedPub.warnings.some((w) => warningText(w).includes("route-trust-elevated")),
    true,
  );
});

test("PLUG-522 (T3): confidential project admits agy and acp-antigravity in standard mode and skips preceding public routes", () => {
  assert.equal(ZERO_LEAK_SANDBOX_AVAILABLE, false);
  const privatePolicy = { publicProjects: [] as string[] };
  const privateProject = "confidential-project";

  for (const [routeName, provider] of [
    ["r-agy", "agy"],
    ["r-antig", "acp-antigravity"],
  ] as const) {
    const gate = zeroLeakGate(
      {
        route: { provider },
        routeName,
        projectId: privateProject,
        policy: privatePolicy,
      },
      T_RU,
    );
    assert.equal(gate.allowed, true, provider);
    assert.equal(gate.executionMode, "standard", provider);
    assert.equal(gate.trust, "trusted-cloud", provider);
    assert.equal(gate.trustSource, "provider-default", provider);
    assert.deepEqual(gate.reasons, ["private-project"], provider);

    const parsed = parsePolicy(
      JSON.stringify({
        version: 1,
        publicProjects: [],
        levels: { simple: { chain: ["pub", routeName] } },
        routes: {
          pub: { preset: "pub", provider: "acp-opencode" },
          [routeName]: { preset: "safe", provider },
        },
      }),
      presets,
    );
    assert.deepEqual(parsed.errors, [], provider);
    const picked = pickRoute(parsed.policy!, "simple", {
      zeroLeak: { projectId: privateProject },
    });
    assert.equal(picked.name, routeName, provider);
    assert.equal(picked.executionMode, "standard", provider);
    assert.match(String(picked.warning ?? ""), /pub/);
  }
});

test("release origin normalization removes userinfo from URL and SCP remotes", () => {
  for (const scheme of ["http", "https", "ssh"]) {
    for (const userinfo of ["fixture:password", "token", "fixture:p%40ss"]) {
      assert.equal(
        normalizeGitOrigin(scheme + "://" + userinfo + "@EXAMPLE.TEST/org/repo.git"),
        scheme + "://example.test/org/repo",
      );
    }
  }
  assert.equal(normalizeGitOrigin("fixture:password@EXAMPLE.TEST:org/repo.git"), "ssh://example.test/org/repo");
  assert.equal(normalizeGitOrigin("fixture@EXAMPLE.TEST:org/repo.git"), "ssh://example.test/org/repo");
  assert.equal(normalizeGitOrigin("https://example.test/org/repo.git?token=fixture#fragment"), "https://example.test/org/repo");
  const attach = withReleaseRepoBinding(null, {
    project_id: "proj_m",
    origin: "https://fixture:password@example.test/org/repo.git",
    git_common_dir: "/repo/.git",
    has_untrusted_operator_metadata: false,
    release_id: 1,
  });
  assert.ok(attach);
  assert.doesNotMatch(attach, /fixture:password/);
  assert.equal(attachReleaseRepoBinding(attach)?.origin, "https://example.test/org/repo");
});

test("release origin normalization unwraps supported helpers and rejects opaque origins", () => {
  const expected = "https://example.com/org/repo";
  assert.equal(normalizeGitOrigin("https::https://user:secret@example.com/org/repo.git"), expected);
  assert.equal(normalizeGitOrigin("git::https://tok@example.com/org/repo.git"), expected);
  assert.equal(normalizeGitOrigin("git::ssh::fixture@example.com:org/repo.git"), "ssh://example.com/org/repo");
  for (const origin of [
    opaqueOrigin,
    "git::local/path.git",
    "custom::https://tok@example.com/org/repo.git",
    "https::file:///tmp/repo.git",
    "https::https://[invalid",
    "https://user:secret@[invalid",
    "invalid user@example.com",
  ]) {
    assert.equal(normalizeGitOrigin(origin), "", origin);
  }
  const binding = {
    project_id: "proj_m",
    origin: opaqueOrigin,
    git_common_dir: "/repo/.git",
    has_untrusted_operator_metadata: false,
    release_id: 1,
  };
  assert.equal(withReleaseRepoBinding(null, binding), null);
  assert.equal(attachReleaseRepoBinding(JSON.stringify({ release_repo_binding: binding })), null);
});

test("§33.0 п.3: private project, confidential paths and strict privacy are fail-closed", () => {
  assert.deepEqual(isConfidentialProject("proj_m", { publicProjects: ["proj_m"] }), []);
  assert.deepEqual(isConfidentialProject("proj_m", { publicProjects: [] }), ["private-project"]);
  assert.deepEqual(
    isConfidentialProject("proj_m", { publicProjects: ["proj_m"], confidentialPaths: ["src"] }),
    ["confidential-paths"],
  );
  assert.deepEqual(
    isConfidentialProject("proj_m", { publicProjects: ["proj_m"] }, "strict"),
    ["privacy-strict"],
  );
  const denied = zeroLeakGate({
    route: { provider: "acp-opencode" },
    routeName: "pub",
    projectId: "proj_m",
    policy: { publicProjects: [] },
  }, T_RU);
  assert.equal(denied.allowed, false);
  assert.equal(denied.error?.code, "sandbox-not-implemented");
  assert.equal(denied.details?.trust, "public");
  assert.equal(denied.details?.trustSource, "provider-default");
  assert.deepEqual(denied.details?.reasons, ["private-project"]);
  const trusted = zeroLeakGate({
    route: { provider: "acp-devin" },
    routeName: "safe",
    projectId: "proj_m",
    policy: { publicProjects: [] },
  }, T_RU);
  assert.equal(trusted.allowed, true);
});

test("§33.0 п.6: invalid trust is a policy error; elevation is a warning", () => {
  const bad = parsePolicy(JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["x"] } },
    routes: { x: { preset: "pub", provider: "acp-opencode", trust: "bad" } },
  }), presets);
  assert.ok(bad.errors.some((e) => e.path === "routes.x.trust"));
  const elevated = parsePolicy(policyText({
    routes: {
      pub: { preset: "pub", provider: "acp-opencode", trust: "trusted-cloud" },
      safe: { preset: "safe", provider: "acp-devin" },
    },
  }), presets);
  assert.ok(elevated.warnings.some((w) => (typeof w === "string" ? w : w.message).includes("route-trust-elevated")));
});

test("§33.0 п.2: chain admission skips a forbidden public route and picks the trusted successor", async () => {
  const { deps, spawnArgs } = delegateDeps(policyText(), cliWithPreset("acp-devin"));
  const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", caller }, deps);
  assert.equal(res.route, "safe");
  assert.equal(spawnArgs.length, 1);
  assert.match(String(spawnArgs[0]!.prompt), /route-trust-zero-leak-skip|zero-leak|пропущен/);
});

test("§33.0 п.2: an explicitly requested forbidden public route refuses after verifying the preset and before row or spawn", async () => {
  const { deps, store, spawnArgs, cliCalls } = delegateDeps(policyText(), cliWithPreset());
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps),
    (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
  assert.ok(cliCalls.includes("tasks preset show pub --json"));
});

test("§33.0 п.3а: publicProjects admits exactly the linked bb project", async () => {
  const { deps, spawnArgs } = delegateDeps(
    policyText({ publicProjects: ["proj_m"] }),
    cliWithPreset(),
  );
  const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps);
  assert.equal(res.route, "pub");
  assert.equal(spawnArgs.length, 1);
});

test("§33.0 п.1: provider mismatch refuses needs-configuration before row and spawn", async () => {
  const { deps, store, spawnArgs } = delegateDeps(
    policyText({ publicProjects: ["proj_m"] }),
    cliWithPreset("agy"),
  );
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps),
    (e: unknown) => (e as OrchestratorError).code === "needs-configuration",
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
});

test("§33.0 п.5: a changed preset snapshot refuses a deferred row before spawn", async () => {
  const first = presetSnapshotFrom("pub", preset)!;
  const s = store();
  const row = s.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "pub",
    preset: "pub",
    provider: "acp-opencode",
    projectId: "proj_m",
    attach: withPresetSnapshot(null, first),
  });
  const changed = cliWithPreset("acp-opencode");
  const baseRun = changed.run.bind(changed);
  changed.run = async (args, opts) => {
    if (args.join(" ").startsWith("tasks preset show")) {
      return ok(JSON.stringify({ preset: { ...preset, instructions: "changed" } }));
    }
    return baseRun(args, opts);
  };
  const { deps, spawnArgs } = delegateDeps(
    policyText({ publicProjects: ["proj_m"] }),
    changed,
  );
  (deps as { store: DelegationStore }).store = s;
  await assert.rejects(
    dispatchToRoute(row, { onDispatchFailure: "fail" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "needs-configuration",
  );
  assert.equal(spawnArgs.length, 0);
});

test("§33.0 §7: reissue drops preset_snapshot but keeps release_repo_binding", () => {
  const s = store();
  const snap = presetSnapshotFrom("pub", preset)!;
  const attach = withPresetSnapshot(null, snap);
  const obj = JSON.parse(attach!);
  obj.release_repo_binding = {
    project_id: "proj_m",
    origin: "https://example.test/r",
    git_common_dir: "/repo/.git",
    has_untrusted_operator_metadata: true,
    release_id: 7,
  };
  const row = s.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "pub",
    preset: "pub",
    provider: "acp-opencode",
    attach: JSON.stringify(obj),
  });
  s.setStatus(row.id, "stalled");
  const next = s.reissue(row.id, { route: "safe", preset: "safe", provider: "acp-devin" })!;
  assert.equal(attachPresetSnapshot(next.attach), null);
  assert.equal(attachReleaseRepoBinding(next.attach)?.release_id, 7);
});

test("§33.0 п.9: helper refuses a forbidden public route before row and thread creation", async () => {
  const s = store();
  let spawns = 0;
  const deps = {
    store: s,
    threads: {
      spawn: async () => { spawns++; return { id: "thr_h" }; },
    },
    enqueue: async <T>(fn: () => Promise<T>) => fn(),
    loadPolicy: async () => parsePolicy(policyText(), presets),
    helpers: () => ({ maxActive: 3 }),
    callerFacts: async () => ({
      threadId: "thr_c",
      parentThreadId: null,
      originPluginId: "orchestrator",
      projectId: "proj_m",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async () => ({ providerId: "acp-opencode" }),
    t: T_RU,
  } as unknown as HelperDeps;
  s.setThreadRole("thr_c", "orchestrator", "hook");
  await assert.rejects(
    runHelper({ prompt: "x", preset: "pub", threadId: "thr_c" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
  );
  assert.equal(spawns, 0);
  assert.equal(s.listActiveHelpers().length, 0);
});

test("§33.0 п.1: explicit trust values are authoritative; one-off --preset is classified by its provider", async () => {
  assert.equal(effectiveRouteTrust({ provider: "acp-opencode", trust: "trusted-local" }).trust, "trusted-local");
  assert.equal(effectiveRouteTrust({ provider: "acp-opencode", trust: "trusted-cloud" }).trust, "trusted-cloud");
  assert.equal(effectiveRouteTrust({ provider: "acp-devin", trust: "public" }).trust, "public");

  const denied = delegateDeps(policyText(), cliWithPreset("acp-opencode"));
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, denied.deps),
    (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
  );
  assert.equal(denied.store.list().length, 0);
  assert.equal(denied.spawnArgs.length, 0);

  const trusted = delegateDeps(policyText(), cliWithPreset("acp-devin"));
  const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, trusted.deps);
  assert.equal(res.route, "preset:one");
  assert.equal(trusted.spawnArgs.length, 1);
});

test("§33.0 п.3: empty and unknown project ids fail closed", () => {
  for (const id of [undefined, null, "", "proj_unk"]) {
    assert.deepEqual(isConfidentialProject(id, { publicProjects: ["proj_m"] }), ["private-project"]);
  }
});

test("§33.0 п.4: trusted-local is allowed; confidentialPathsAllowed and foreign policy keys never lift the refusal", () => {
  const trustedLocal = zeroLeakGate({
    route: { provider: "acp-opencode", trust: "trusted-local" },
    routeName: "local",
    projectId: "proj_m",
    policy: { publicProjects: [] },
  }, T_RU);
  assert.equal(trustedLocal.allowed, true);

  for (const route of [
    { provider: "acp-opencode", confidentialPathsAllowed: true },
    { provider: "acp-opencode" },
  ]) {
    const denied = zeroLeakGate({
      route,
      routeName: "pub",
      projectId: "proj_m",
      policy: { publicProjects: ["proj_m"], confidentialPaths: ["secrets/"], sandbox: true } as never,
    }, T_RU);
    assert.equal(denied.allowed, false);
    assert.equal(denied.error?.code, "sandbox-not-implemented");
    assert.deepEqual(denied.details?.reasons, ["confidential-paths"]);
    assert.equal(denied.details?.route, "pub");
    assert.equal(denied.details?.projectId, "proj_m");
  }
});

test("§33.0 п.6: a chain containing only forbidden public routes returns sandbox-not-implemented with full details", () => {
  const load = parsePolicy(JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["pub"], autoFallback: true } },
    routes: { pub: { preset: "pub", provider: "acp-opencode" } },
  }), presets).policy!;
  assert.throws(
    () => pickRoute(load, "simple", { zeroLeak: { projectId: "proj_m" } }),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.equal(err.details?.route, "pub");
      assert.equal(err.details?.projectId, "proj_m");
      assert.deepEqual(err.details?.reasons, ["private-project"]);
      assert.deepEqual(err.details?.skippedRoutes, ["pub"]);
      return true;
    },
  );
});

test("§33.0 п.5: explicit trust does not waive exact provider equality", async () => {
  const policy = policyText({
    routes: {
      pub: { preset: "pub", provider: "acp-opencode" },
      safe: { preset: "safe", provider: "acp-devin", trust: "trusted-cloud" },
    },
  });
  const { deps, store, spawnArgs } = delegateDeps(policy, cliWithPreset("acp-opencode"));
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "safe", caller }, deps),
    (e: unknown) => (e as OrchestratorError).code === "needs-configuration",
  );
  assert.equal(store.list().length, 0);
  assert.equal(spawnArgs.length, 0);
});

test("§33.0 п.5: a changed helper preset refuses needs-configuration and no helper thread is spawned", async () => {
  const s = store();
  let spawns = 0;
  let reads = 0;
  const deps = {
    store: s,
    threads: { spawn: async () => { spawns++; return { id: "thr_h" }; } },
    enqueue: async <T>(fn: () => Promise<T>) => fn(),
    loadPolicy: async () => parsePolicy(policyText({ publicProjects: ["proj_m"] }), presets),
    helpers: () => ({ maxActive: 3 }),
    callerFacts: async () => ({
      threadId: "thr_c",
      parentThreadId: null,
      originPluginId: "orchestrator",
      projectId: "proj_m",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async () => {
      reads++;
      return { providerId: "acp-opencode", modelId: reads === 1 ? "m1" : "m2" };
    },
    t: T_RU,
  } as unknown as HelperDeps;
  s.setThreadRole("thr_c", "orchestrator", "hook");
  await assert.rejects(
    runHelper({ prompt: "x", preset: "pub", threadId: "thr_c" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "needs-configuration",
  );
  assert.equal(spawns, 0);
});

test("§33.0 п.5: matching verified preset data is what threads.spawn receives", async () => {
  const { deps, spawnArgs } = delegateDeps(policyText(), cliWithPreset("acp-devin"));
  await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "safe", caller }, deps);
  assert.equal(spawnArgs.length, 1);
  assert.equal(spawnArgs[0]!.providerId, "acp-devin");
  assert.equal(spawnArgs[0]!.model, "swe-2-1-medium");
  assert.equal(spawnArgs[0]!.reasoningLevel, "max");
});

test("§33.0 п.6/§4 r30: a spawn schema refusal never falls back to bb tasks dispatch", async () => {
  const cli = cliWithPreset("acp-devin");
  const calls: string[] = [];
  const wrapped: BbCli = {
    run: async (args, opts) => {
      calls.push(args.join(" "));
      return cli.run(args, opts);
    },
  };
  const { deps, spawnArgs } = delegateDeps(policyText(), wrapped);
  (deps as { threads: { spawn: (a: Record<string, unknown>) => Promise<never> } }).threads.spawn = async () => {
    spawnArgs.push({});
    throw Object.assign(
      new Error("unrecognized keys: parentThreadId, parentNotifications, visibility"),
      { code: "invalid_params", status: 400 },
    );
  };
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "safe", caller }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  assert.equal(spawnArgs.length, 1);
  assert.ok(!calls.some((c) => c.startsWith("tasks dispatch")));
});

test("§33.0 п.3а: the checked project is the task link, never the coordinator project", async () => {
  const foreignCaller = { ...caller, projectId: "proj_pub" };
  const denied = delegateDeps(
    policyText({ publicProjects: ["proj_pub"] }),
    cliWithPreset(),
  );
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller: foreignCaller }, denied.deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.equal(err.details?.projectId, "proj_m");
      assert.deepEqual(err.details?.reasons, ["private-project"]);
      return true;
    },
  );

  const reverse = delegateDeps(
    policyText({ publicProjects: ["proj_m"] }),
    cliWithPreset(),
  );
  const res = await runDelegate({
    taskKey: "PLUG-1",
    level: "simple",
    route: "pub",
    caller: { ...caller, projectId: "proj_priv" },
  }, reverse.deps);
  assert.equal(res.route, "pub");
  assert.equal(reverse.spawnArgs.length, 1);
});

test("§33.0 п.3а: a missing task link is private-project; failed tasks show is task-project-unavailable", async () => {
  for (const fail of [false, true]) {
    const cli = cliWithPreset("acp-opencode", false);
    if (fail) {
      const base = cli.run.bind(cli);
      cli.run = async (args, opts) => args.join(" ").startsWith("tasks show")
        ? { exitCode: 1, stdout: "", stderr: "boom" }
        : base(args, opts);
    }
    const { deps, store, spawnArgs } = delegateDeps(
      policyText({ publicProjects: ["proj_m"] }),
      cli,
    );
    (deps as { sleep?: (ms: number) => Promise<void> }).sleep = async () => {};
    await assert.rejects(
      runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps),
      (e: unknown) => {
        const err = e as OrchestratorError;
        if (fail) {
          assert.equal(err.code, "task-project-unavailable");
        } else {
          assert.equal(err.code, "sandbox-not-implemented");
          assert.deepEqual(err.details?.reasons, ["private-project"]);
        }
        return true;
      },
    );
    assert.equal(store.list().length, 0);
    assert.equal(spawnArgs.length, 0);
  }
});

test("§33.0 п.9 helper: level chain skips public for a trusted successor; busy trusted then public ends in sandbox-not-implemented", async () => {
  const make = (policy: string, presetProvider: string) => {
    const s = store();
    const spawnArgs: Record<string, unknown>[] = [];
    const deps = {
      store: s,
      threads: { spawn: async (a: Record<string, unknown>) => { spawnArgs.push(a); return { id: "thr_h" }; } },
      enqueue: async <T>(fn: () => Promise<T>) => fn(),
      loadPolicy: async () => parsePolicy(policy, presets),
      helpers: () => ({ maxActive: 3 }),
      callerFacts: async () => ({
        threadId: "thr_c", parentThreadId: null, originPluginId: "orchestrator",
        projectId: "proj_m", environmentId: "env_1", status: "active",
      }),
      presetShow: async (name: string) => name === "safe" && presetProvider === "acp-devin"
        ? { providerId: presetProvider, modelId: "swe-2-1-medium", reasoningLevel: "max" }
        : { providerId: "acp-opencode" },
      t: T_RU,
    } as unknown as HelperDeps;
    s.setThreadRole("thr_c", "orchestrator", "hook");
    return { s, deps, spawnArgs };
  };

  const chain = make(policyText(), "acp-devin");
  await runHelper({ prompt: "x", level: "simple", threadId: "thr_c" }, chain.deps);
  assert.equal(chain.spawnArgs.length, 1);
  assert.equal(chain.spawnArgs[0]!.providerId, "acp-devin");

  const busyPolicy = JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["safe", "pub"] } },
    routes: {
      safe: { preset: "safe", provider: "acp-devin", maxActive: 1 },
      pub: { preset: "pub", provider: "acp-opencode" },
    },
  });
  const busy = make(busyPolicy, "acp-devin");
  const occupying = busy.s.insert({
    taskKey: "PLUG-9", coordinatorThreadId: "thr_c", level: "simple",
    route: "safe", preset: "safe", provider: "acp-devin", projectId: "proj_m",
  });
  busy.s.setThreadInfo(occupying.id, "thr_busy");
  await assert.rejects(
    runHelper({ prompt: "x", level: "simple", threadId: "thr_c" }, busy.deps),
    (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
  );
  assert.equal(busy.spawnArgs.length, 0);

  const explicit = make(policyText({
    routes: {
      pub: { preset: "pub", provider: "acp-opencode", maxActive: 1 },
      safe: { preset: "safe", provider: "acp-devin" },
    },
  }), "acp-devin");
  const publicSlot = explicit.s.insert({
    taskKey: "SYN-8", coordinatorThreadId: "thr_c", level: "simple",
    route: "pub", preset: "pub", provider: "acp-opencode", projectId: "proj_m",
  });
  explicit.s.setThreadInfo(publicSlot.id, "thr_pub");
  await assert.rejects(runHelper({
    prompt: "x", preset: "pub", threadId: "thr_c",
  }, explicit.deps), expectPrivateRefusal);
  assert.equal(explicit.spawnArgs.length, 0);

  const changed = make(policyText({ publicProjects: ["proj_m"] }), "acp-devin");
  let helperReads = 0;
  const readPreset = changed.deps.presetShow;
  changed.deps.presetShow = async (name) => {
    if (++helperReads === 2) {
      changed.deps.loadPolicy = async () => parsePolicy(policyText({
        routes: {
          pub: { preset: "safe", provider: "acp-devin" },
          safe: { preset: "safe", provider: "acp-devin" },
        },
      }), presets);
    }
    return readPreset(name);
  };
  await assert.rejects(runHelper({
    prompt: "x", preset: "pub", threadId: "thr_c",
  }, changed.deps), { code: "needs-configuration" });
  assert.equal(changed.spawnArgs.length, 0);
});

test("§33.0 п.7/п.8: a deferred row is revalidated when its slot frees; retained admission still launches", async () => {
  const snap = presetSnapshotFrom("pub", preset)!;
  const makeRow = (s: DelegationStore) => s.insert({
      taskKey: "PLUG-1", coordinatorThreadId: "thr_c", level: "simple",
      route: "pub", preset: "pub", provider: "acp-opencode", projectId: "proj_m",
      attach: withPresetSnapshot(null, snap),
    });

  for (const stillPublic of [false, true]) {
    const s = store();
    const row = makeRow(s);
    const cli = cliWithPreset();
    const policyRef = { text: policyText({
      publicProjects: ["proj_m"],
      routes: {
        pub: { preset: "pub", provider: "acp-opencode", maxActive: 1 },
        safe: { preset: "safe", provider: "acp-devin" },
      },
    }) };
    const built = delegateDeps(policyRef.text, cli);
    (built.deps as { store: DelegationStore }).store = s;
    (built.deps as { policy: () => unknown }).policy = () => parsePolicy(policyRef.text, presets).policy;
    const rowInStore = s.get(row.id)!;
    const busyRow = s.insert({
      taskKey: "PLUG-2", coordinatorThreadId: "thr_c", level: "simple",
      route: "pub", preset: "pub", provider: "acp-opencode", projectId: "proj_m",
    });
    s.setThreadInfo(busyRow.id, "thr_busy");
    s.setStatus(busyRow.id, "running");
    const first = await dispatchToRoute(rowInStore, {
      onDispatchFailure: "fail",
    }, built.deps);
    assert.equal(first.status, "queued");
    s.setStatus(busyRow.id, "done");
    if (!stillPublic) policyRef.text = policyText({ publicProjects: [] });
    if (stillPublic) {
      await dispatchToRoute(s.get(row.id)!, { onDispatchFailure: "fail" }, built.deps);
      assert.equal(built.spawnArgs.length, 1);
    } else {
      await assert.rejects(
        dispatchToRoute(s.get(row.id)!, { onDispatchFailure: "fail" }, built.deps),
        (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
      );
      assert.equal(built.spawnArgs.length, 0);
      assert.equal(s.get(row.id)!.status, "failed");
    }
  }
});

const zlPublicAuditPolicy = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
  routes: { ra: { preset: "ra", provider: "p" } },
});

test("§33.0 п.5 release: docs-only public audit refuses --no-docs before provider spawn; trusted audit proceeds", async () => {
  const { repo } = zlMakeRepo("docs/specs/docs-only.md");
  const denied = zlMakeDeps(repo, { policyText: zlPublicAuditPolicy });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: ZL_COORD, noDocs: "docs not needed" }, denied.deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.deepEqual(err.details?.reasons, ["untrusted-operator-metadata"]);
      return true;
    },
  );
  assert.equal(denied.spawnCalls.length, 0);
  assert.ok(!denied.sent.some((x) => x.includes("do x")));

  const trusted = zlMakeDeps(repo);
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: ZL_COORD, noDocs: "docs not needed" },
    trusted.deps,
  );
  assert.equal(res.status, "auditing");
  assert.equal(trusted.spawnCalls.length, 1);
});

test("§33.0 п.5 release: Docs-not-needed already in the audited range is untrusted on a repeat release", async () => {
  const { repo } = zlMakeRepo();
  const first = zlMakeDeps(repo);
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: ZL_COORD, noDocs: "docs not needed" },
    first.deps,
  );
  assert.equal(res.status, "auditing");
  assert.match(zlGitR(repo, ["log", "-1", "--format=%B"]), /Docs-not-needed:/);
  first.store.updateRelease(res.releaseId, { status: "failed" });
  const firstAudit = first.store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  first.store.setStatus(firstAudit.id, "done");

  const second = zlMakeDeps(repo, { policyText: zlPublicAuditPolicy });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, second.deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.deepEqual(err.details?.reasons, ["untrusted-operator-metadata"]);
      return true;
    },
  );
  assert.equal(second.spawnCalls.length, 0);
});

test("§33.0 п.5 release: Adr-not-needed already in the audited range is untrusted on a repeat release", async () => {
  const { repo } = zlMakeRepo();
  const first = zlMakeDeps(repo);
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: ZL_COORD, noAdr: "adr not needed" },
    first.deps,
  );
  assert.equal(res.status, "auditing");
  assert.match(zlGitR(repo, ["log", "-1", "--format=%B"]), /Adr-not-needed:/);
  first.store.updateRelease(res.releaseId, { status: "failed" });
  const firstAudit = first.store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  first.store.setStatus(firstAudit.id, "done");

  const second = zlMakeDeps(repo, { policyText: zlPublicAuditPolicy });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, second.deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.deepEqual(err.details?.reasons, ["untrusted-operator-metadata"]);
      return true;
    },
  );
  assert.equal(second.spawnCalls.length, 0);
});

test("§33.0 п.3а release: a legacy audit row without release_repo_binding recovers or refuses before spawn", async () => {
  const makeLegacy = (policyText?: string, missingCopy = false) => {
    const { repo } = zlMakeRepo();
    const harness = zlMakeDeps(repo, policyText ? { policyText } : {});
    const repoPath = missingCopy ? join(repo, "missing-copy") : repo;
    writeFileSync(join(repo, "packet.md"), "legacy audit packet");
    const release = harness.store.insertRelease({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      settingsProjectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath,
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
    });
    const row = harness.store.insert({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "release-audit",
      route: "ra",
      preset: "ra",
      provider: "p",
    });
    harness.store.updateRelease(release.id, {
      auditDelegationId: row.id,
      auditRootDelegationId: row.id,
      auditPacketPath: join(repo, "packet.md"),
      auditHeadSha: zlGitR(repo, ["rev-parse", "HEAD"]),
    });
    return { ...harness, row };
  };

  const trusted = makeLegacy();
  const launched = await dispatchToRoute(
    trusted.row,
    { auditRootDelegationId: trusted.row.id },
    trusted.deps.stepsDeps as never,
  );
  assert.equal(launched.status, "running");
  assert.equal(trusted.spawnCalls.length, 1);
  assert.equal((trusted.spawnCalls[0] as { projectId?: string }).projectId, "proj_main");

  const publicPolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_bb", "proj_main"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p" } },
  });
  const denied = makeLegacy(publicPolicy);
  await assert.rejects(
    dispatchToRoute(
      denied.row,
      { auditRootDelegationId: denied.row.id, onDispatchFailure: "fail" },
      denied.deps.stepsDeps as never,
    ),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-not-implemented");
      assert.match(err.message, /proj_main/);
      return true;
    },
  );
  assert.equal(denied.spawnCalls.length, 0);
  assert.equal(denied.store.get(denied.row.id)!.status, "failed");

  const queuedLegacy = makeLegacy(publicPolicy);
  queuedLegacy.store.setQueuedAt(queuedLegacy.row.id, Date.now());
  await auditWatchdog(queuedLegacy).reconcile();
  const refusedLegacy = queuedLegacy.store.get(queuedLegacy.row.id)!;
  assert.equal(queuedLegacy.spawnCalls.length, 0);
  assert.equal(refusedLegacy.status, "failed");
  assert.deepEqual(JSON.parse(
    queuedLegacy.store.findSetupError(refusedLegacy, "sandbox-not-implemented")!.message,
  ).details.reasons, ["private-project"]);

  const missing = makeLegacy(undefined, true);
  await assert.rejects(
    dispatchToRoute(
      missing.row,
      { auditRootDelegationId: missing.row.id, onDispatchFailure: "fail" },
      missing.deps.stepsDeps as never,
    ),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
  );
  assert.equal(missing.spawnCalls.length, 0);
});

test("§33.0 п.5/п.10 release packet is neutral: no task title, comments, preset prose, repo path, or branch", async () => {
  const { repo } = zlMakeRepo();
  const { deps, store, spawnCalls } = zlMakeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, deps);
  assert.equal(res.status, "auditing");
  const prompt = (spawnCalls[0] as { prompt?: string }).prompt ?? "";
  const row = store.getRelease(res.releaseId)!;
  assert.ok(prompt.includes(row.head_sha!));
  assert.ok(!prompt.includes("do x"));
  assert.ok(!prompt.includes("the task body"));
  assert.ok(!prompt.includes(repo));
  assert.ok(!prompt.includes("feat-x"));
  assert.ok(!prompt.includes("preset instructions"));
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  const attach = JSON.parse(audit.attach ?? "{}") as Record<string, unknown>;
  assert.ok(attach.preset_snapshot, "verified preset snapshot retained");
  assert.ok(attach.release_repo_binding, "release repository binding retained");
});

type AuditHarness = ReturnType<typeof zlMakeDeps>;

function auditPolicy({ trusted = false, busy = false, fallback = false } = {}) {
  return JSON.stringify({
    version: 1,
    publicProjects: ["proj_main"],
    levels: { "release-audit": { chain: fallback ? ["ra", "rb"] : ["ra"], autoFallback: true } },
    routes: {
      ra: { preset: "ra", provider: "p", trust: trusted ? "trusted-cloud" : "public", ...(busy ? { maxActive: 1 } : {}) },
      ...(fallback ? { rb: { preset: "rb", provider: "p" } } : {}),
    },
  });
}

function auditDocsConfig(paths: string[]) {
  return JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: { proj_main: { docsMap: { "f.txt": paths } } },
  });
}

test("public release-audit receives only the canonical Git diff", async () => {
  const { repo } = zlMakeRepo();
  const externalMarker = "/fixture/local-diff-output";
  const textconvMarker = "/fixture/local-textconv-output";
  zlGitR(repo, ["config", "diff.external", "printf '" + externalMarker + "\\n'"]);
  zlGitR(repo, ["config", "diff.fixture.textconv", "printf '" + textconvMarker + "\\n'"]);
  // §37.11 п.2: diff=<driver> на текстовом файле блокируется ещё в scanReleaseRange
  // (attribute-hides-content), поэтому драйвер вешаем на бинарный по содержимому blob —
  // textconv для него git всё равно вызывает.
  writeFileSync(join(repo, "b.bin"), Buffer.from([0, 1, 2]));
  zlGitR(repo, ["add", "b.bin"]);
  zlGitR(repo, ["commit", "-m", "feat: binary fixture"]);
  writeFileSync(join(repo, ".git", "info", "attributes"), "b.bin diff=fixture\n");
  const range = ["origin/main", "HEAD"];
  assert.ok(zlGitR(repo, ["diff", "--ext-diff", "--no-textconv", ...range]).includes(externalMarker));
  assert.ok(zlGitR(repo, ["diff", "--no-ext-diff", "--textconv", ...range]).includes(textconvMarker));

  const h = zlMakeDeps(repo, { policyText: auditPolicy() });
  const started = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
  assert.equal(h.spawnCalls.length, 1);
  const release = h.store.getRelease(started.releaseId)!;
  const packet = readFileSync(release.audit_packet_path!, "utf8");
  const diff = zlGitR(repo, [
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0",
    release.remote_base_sha!, release.audit_head_sha!,
  ]);
  assert.match(diff, /^\+hello$/m);
  assert.ok(packet.includes("\n" + diff + "\n"));
  const { prompt, environment } = h.spawnCalls[0] as { prompt: string; environment: unknown };
  assert.ok(prompt.endsWith(packet));
  for (const marker of [externalMarker, textconvMarker]) {
    assert.ok(!packet.includes(marker));
    assert.ok(!prompt.includes(marker));
  }
  assert.deepEqual(environment, {
    type: "host", hostId: "host_test", workspace: { type: "unmanaged", path: realpathSync(repo) },
  });
});

test("public release-audit refuses policy revocation during final environment confirmation", async () => {
  const { repo } = zlMakeRepo();
  const h = zlMakeDeps(repo, { policyText: auditPolicy() });
  const stepsDeps: DispatchStepsDeps = h.deps.stepsDeps;
  const policy = stepsDeps.policy!()!;
  let currentPolicy = policy;
  stepsDeps.policy = () => currentPolicy;
  let confirmations = 0;
  stepsDeps.localHostId = async () => {
    if (++confirmations === 2) currentPolicy = { ...policy, publicProjects: [] };
    return "host_test";
  };

  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), expectPrivateRefusal);
  assert.equal(confirmations, 2);
  assert.equal(h.spawnCalls.length, 0);
});

test("public release-audit records a late policy refusal in the same turn as the policy read", async () => {
  const { repo } = zlMakeRepo();
  const h = zlMakeDeps(repo, { policyText: auditPolicy() });
  const stepsDeps: DispatchStepsDeps = h.deps.stepsDeps;
  const publicPolicy = stepsDeps.policy!()!;
  let confirmations = 0;
  let policyReadYielded = false;
  stepsDeps.localHostId = async () => {
    confirmations++;
    return "host_test";
  };
  stepsDeps.policy = () => {
    if (confirmations < 2) return publicPolicy;
    queueMicrotask(() => { policyReadYielded = true; });
    return { ...publicPolicy, publicProjects: [] };
  };
  const fail = h.store.failUnspawnedDelegation.bind(h.store);
  let refusalAfterYield: boolean | undefined;
  h.store.failUnspawnedDelegation = (...args) => {
    refusalAfterYield = policyReadYielded;
    return fail(...args);
  };

  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), expectPrivateRefusal);
  assert.equal(confirmations, 2);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(refusalAfterYield, false);
});

test("public managed-worktree audit refuses a source changed during final Git confirmation", async () => {
  const { repo, seed } = zlMakeRepo();
  const source = { type: "local_path", path: repo, isDefault: true };
  const h = zlMakeDeps(repo, {
    policyText: auditPolicy(),
    presetEnvironmentKind: "new-worktree",
    projects: [{ id: "proj_main", sources: [source] }],
  });
  const stepsDeps: DispatchStepsDeps = h.deps.stepsDeps;
  const cmd = stepsDeps.cmd!;
  let originReads = 0;
  stepsDeps.cmd = {
    run: async (file, args, opts) => {
      const result = await cmd.run(file, args, opts);
      if (file === "git" && args.slice(2).join(" ") === "remote get-url origin" && ++originReads === 2) {
        source.path = seed;
      }
      return result;
    },
  };

  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), expectPrivateRefusal);
  assert.equal(originReads, 2);
  assert.equal(source.path, seed);
  assert.equal(h.spawnCalls.length, 0);
});

for (const trusted of [false, true]) {
  test(`${trusted ? "trusted" : "public"} managed-worktree audit refuses a changed source in final confirmation`, async () => {
    const { repo, seed } = zlMakeRepo();
    const source = { type: "local_path", path: repo, isDefault: true };
    const h = zlMakeDeps(repo, {
      policyText: auditPolicy({ trusted }),
      presetEnvironmentKind: "new-worktree",
      projects: [{ id: "proj_main", sources: [source] }],
    });
    const stepsDeps: DispatchStepsDeps = h.deps.stepsDeps;
    let hostReads = 0;
    stepsDeps.localHostId = async () => {
      // The base check reads the host before the two environment confirmations.
      if (++hostReads === 3) source.path = seed;
      return "host_test";
    };

    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps),
      trusted ? { code: "release-repository-unconfirmed" } : expectPrivateRefusal,
    );
    assert.equal(source.path, seed);
    assert.equal(h.spawnCalls.length, 0);
  });
}

test("public managed-worktree audit pins the canonical source and its local host", async () => {
  const { repo } = zlMakeRepo();
  const alias = join(dirname(repo), "repo-alias");
  symlinkSync(repo, alias, "dir");
  const h = zlMakeDeps(repo, {
    policyText: auditPolicy(),
    presetEnvironmentKind: "new-worktree",
    projects: [{ id: "proj_main", sources: [{ type: "local_path", path: alias, isDefault: true }] }],
  });

  const started = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
  assert.equal(started.status, "auditing");
  assert.equal(h.spawnCalls.length, 1);
  const { environment } = h.spawnCalls[0] as { environment: unknown };
  assert.deepEqual(environment, {
    type: "host", hostId: "host_test", workspace: { type: "unmanaged", path: realpathSync(repo) },
  });
});

for (const trusted of [false, true]) {
  test((trusted ? "trusted" : "public") + " release-audit refuses a source changed during final preset read", async () => {
    const { repo, seed } = zlMakeRepo();
    const h = zlMakeDeps(repo, { policyText: auditPolicy({ trusted }) });
    const threads: DispatchStepsDeps["threads"] = h.deps.stepsDeps.threads;
    const coord = threads.get!;
    let confirmedParent = false;
    threads.get = async (args) => {
      const thread = await coord(args);
      if (args.include !== "environment" || args.threadId !== ZL_COORD.threadId) return thread;
      confirmedParent = true;
      return { ...thread, projectId: "proj_oth" };
    };
    let sourcePath = repo;
    const run = h.deps.bbCli.run;
    h.deps.bbCli.run = async (args, opts) => {
      if (args.slice(0, 3).join(" ") === "tasks preset show" && confirmedParent) {
        sourcePath = seed;
      }
      if (args.slice(0, 2).join(" ") === "project list") {
        return ok(JSON.stringify([{
          id: "proj_main",
          sources: [{ type: "local_path", path: sourcePath, isDefault: true }],
        }]));
      }
      return run(args, opts);
    };
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps),
      trusted ? { code: "release-repository-unconfirmed" } : expectPrivateRefusal,
    );
    assert.equal(sourcePath, seed);
    assert.equal(h.spawnCalls.length, 0);
  });
}

test("public release-audit rejects an opaque origin before binding or spawn", async () => {
  const h = zlMakeDeps(zlMakeRepo().repo, { policyText: auditPolicy() });
  const run = h.deps.cmd.run;
  h.deps.cmd.run = async (file, args, opts) => {
    if (file === "git" && args.slice(2).join(" ") === "remote get-url origin") {
      return ok(opaqueOrigin);
    }
    return run(file, args, opts);
  };
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), expectPrivateRefusal);
  assert.equal(h.spawnCalls.length, 0);
  assert.ok(!h.store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit"));
});

for (const path of ["/etc/passwd", "../secret.md", "docs/missing.md", "base.*"]) {
  test("public release-audit rejects unconfirmed docsMap entry " + path, async () => {
    const { repo } = zlMakeRepo();
    const h = zlMakeDeps(repo, {
      policyText: auditPolicy(),
      releaseText: auditDocsConfig(["base.txt", path]),
    });
    const dir = h.deps.packetDir();
    h.deps.packetDir = () => dir;
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps),
      expectPrivateRefusal,
    );
    assert.equal(h.spawnCalls.length, 0);
    const release = h.store.latestReleaseByTask("PLUG-1")!;
    const packet = readFileSync(join(dir, "release-" + release.id + "-audit.md"), "utf8");
    assert.ok(packet.includes("\n- base.txt\n"));
    assert.ok(!packet.includes(path));
  });
}

test("trusted release-audit can start with an unconfirmed docsMap entry", async () => {
  const h = zlMakeDeps(zlMakeRepo().repo, {
    policyText: auditPolicy({ trusted: true }),
    releaseText: auditDocsConfig(["base.txt", "docs/missing.md"]),
  });
  const started = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
  assert.equal(h.spawnCalls.length, 1);
  const release = h.store.getRelease(started.releaseId)!;
  const row = h.store.get(release.audit_delegation_id!)!;
  assert.equal(attachReleaseRepoBinding(row.attach)?.has_unconfirmed_docs_map, true);
  const { environment, prompt } = h.spawnCalls[0] as { prompt: string; environment: unknown };
  assert.ok(prompt.includes(release.audit_packet_path!));
  assert.deepEqual(environment, { type: "project-default" });
});

function occupyAuditSlot(store: DelegationStore) {
  const occupying = store.insert({
    taskKey: "SYN-20", coordinatorThreadId: "thr_coord", level: "release-audit",
    route: "ra", preset: "ra", provider: "p", projectId: "proj_main",
  });
  store.setThreadInfo(occupying.id, "thr_busy");
  store.setStatus(occupying.id, "running");
  return () => store.setStatus(occupying.id, "done");
}

function auditWatchdog(h: AuditHarness, store = h.store) {
  const stepsDeps = { ...h.deps.stepsDeps, store };
  const threads = h.deps.threads as unknown as WatchdogThreads;
  return createWatchdog({
    ...h.deps,
    store,
    threads: {
      ...threads,
      stop: stepsDeps.threads.stop,
      update: stepsDeps.threads.update,
      queuedMessages: stepsDeps.threads.queuedMessages,
      list: stepsDeps.threads.list,
    },
    dispatch: (row, opts) => dispatchToRoute(row, opts ?? {}, stepsDeps),
    finalize: (row) => finishDispatchSteps(row, stepsDeps),
    retrySetup: (row) => retrySetupSteps(row, stepsDeps),
  });
}

function expectPrivateRefusal(error: unknown) {
  assert.ok(error instanceof OrchestratorError);
  assert.equal(error.code, "sandbox-not-implemented");
  assert.ok(error.hint);
  assert.ok((error.details?.reasons as string[]).includes("private-project"));
  return true;
}

const metadataCases = [
  ["--force-drop-unmerged", { forceDropUnmerged: "SYNTHETIC_OPERATOR_REASON" }, ""],
  ["--no-adr", { noAdr: "SYNTHETIC_OPERATOR_REASON" }, ""],
  ["--no-docs", { noDocs: "SYNTHETIC_OPERATOR_REASON" }, ""],
  ["--kb", { kb: "SYNTHETIC_OPERATOR_REASON" }, ""],
  ["--no-kb", { noKb: "SYNTHETIC_OPERATOR_REASON" }, ""],
  ["mixed-case Docs-not-needed", {}, "dOCS-nOt-needed : SYNTHETIC_OPERATOR_REASON"],
  ["mixed-case Adr-not-needed", {}, "aDR-NOT-needed: SYNTHETIC_OPERATOR_REASON"],
] as const;

for (const [label, flags, trailer] of metadataCases) {
  test(`§33.0 release audit: ${label} blocks public dispatch, restart and reissue`, async () => {
    const { repo } = zlMakeRepo("docs/specs/example.md");
    if (trailer) zlGitR(repo, ["commit", "--amend", "-m", `feat: fixture\n\n${trailer}`]);
    const input = { taskKey: "PLUG-1", caller: ZL_COORD, ...flags };
    const denied = zlMakeDeps(repo, { policyText: auditPolicy() });
    await assert.rejects(runRelease(input, denied.deps), (e: unknown) => {
      assert.ok(e instanceof OrchestratorError);
      assert.equal(e.code, "sandbox-not-implemented");
      assert.deepEqual(e.details?.reasons, ["untrusted-operator-metadata"]);
      return true;
    });
    assert.equal(denied.spawnCalls.length, 0);

    const configuration = { policyText: auditPolicy({ trusted: true, busy: true, fallback: true }) };
    const h = zlMakeDeps(repo, configuration);
    const free = occupyAuditSlot(h.store);
    const res = await runRelease(input, h.deps);
    assert.equal(res.auditThreadId, null);
    assert.equal(h.spawnCalls.length, 0);
    const audit = h.store.getRelease(res.releaseId)!.audit_delegation_id!;
    free();

    // Restart from the durable SQLite image with the same route now public.
    const restartedDb = new Database(h.db.serialize());
    try {
      const restarted = new DelegationStore(restartedDb);
      configuration.policyText = auditPolicy({ busy: true, fallback: true });
      const wd = auditWatchdog(h, restarted);
      await wd.reconcile();
      await wd.reconcile();
      const refused = restarted.get(audit)!;
      assert.equal(refused.status, "failed");
      const error = JSON.parse(restarted.findSetupError(refused, "sandbox-not-implemented")!.message);
      assert.deepEqual(error.details.reasons, ["untrusted-operator-metadata"]);
      assert.ok(error.hint);
      assert.equal(h.spawnCalls.length, 0);
      const pumpDeps = { ...h.deps, store: restarted, stepsDeps: { ...h.deps.stepsDeps, store: restarted } };
      await pumpReleases(pumpDeps);
      await pumpReleases(pumpDeps);
      assert.match(restarted.getRelease(res.releaseId)!.error ?? "", /^sandbox-not-implemented:/);
      assert.equal(h.sent.filter((line) => line.includes("sandbox-not-implemented")).length, 1);
    } finally {
      restartedDb.close();
    }

    configuration.policyText = auditPolicy({ trusted: true, busy: true, fallback: true });
    const wd = auditWatchdog(h);
    await wd.reconcile();
    assert.equal(h.spawnCalls.length, 1);
    const before = h.store.get(audit)!;
    assert.equal(before.status, "running");
    await wd.onThreadFailed({ id: before.thread_id!, status: "error" }, "synthetic audit failure");
    assert.equal(h.spawnCalls.length, 1, "public successor never received packet");
    assert.equal(h.store.getRelease(res.releaseId)!.audit_delegation_id, audit);
    const refused = h.store.get(audit)!;
    const error = JSON.parse(h.store.findSetupError(refused, "sandbox-not-implemented")!.message);
    assert.equal(error.details.route, "rb");
    assert.deepEqual(error.details.reasons, ["untrusted-operator-metadata"]);
  });
}

test("§33.0 public audit uses only the release repository and neutral material on spawn, reissue and queued retry", async () => {
  const taskMarkers = {
    title: "SYNTHETIC_CARD_TITLE", description: "SYNTHETIC_CARD_DESCRIPTION",
    subtask: "SYNTHETIC_SUBTASK_TITLE", attachment: "SYNTHETIC_ATTACHMENT_NAME",
  };
  const config = {
    policyText: auditPolicy({ fallback: true }),
    releaseText: auditDocsConfig(["base.txt"]),
    taskMarkers,
    comments: [
      { kind: "user", body: "SYNTHETIC_CARD_COMMENT" },
      { kind: "agent", threadId: "thr_rev", body: '{"verdict":"OK","blockers":0}' },
    ],
    presetInstructions: "SYNTHETIC_PRESET_INSTRUCTIONS",
    gitInstructions: "SYNTHETIC_POLICY_GIT_INSTRUCTIONS",
    taskProjectId: "proj_prv",
  };
  const markers = [
    ...Object.values(taskMarkers), config.comments[0]!.body,
    config.presetInstructions, config.gitInstructions, "PLUG-1",
  ];
  const verify = (h: AuditHarness, releaseId: number, count: number) => {
    assert.equal(h.spawnCalls.length, count);
    const release = h.store.getRelease(releaseId)!;
    assert.equal(h.store.get(release.audit_delegation_id!)!.project_id, "proj_main");
    const packet = readFileSync(release.audit_packet_path!, "utf8");
    assert.match(packet, /diff --git/);
    assert.match(packet, /feat: x/);
    for (const spawn of h.spawnCalls as { prompt: string; projectId: string; title: string }[]) {
      assert.equal(spawn.projectId, "proj_main");
      assert.ok(spawn.prompt.includes(`${release.remote_base_sha}..${release.audit_head_sha}`));
      assert.ok(spawn.prompt.endsWith(packet));
      assert.ok(packet.includes("\n- base.txt\n"));
      for (const path of [release.audit_packet_path!, dirname(release.audit_packet_path!), release.repo_path!]) {
        assert.ok(!spawn.prompt.includes(path));
        assert.ok(!packet.includes(path));
      }
      for (const marker of markers) {
        assert.ok(!spawn.title.includes(marker), marker);
        assert.ok(!spawn.prompt.includes(marker), marker);
        assert.ok(!packet.includes(marker), marker);
      }
    }
  };

  const h = zlMakeDeps(zlMakeRepo().repo, config);
  const input = { taskKey: "PLUG-1", caller: ZL_COORD };
  const started = await runRelease(input, h.deps);
  const firstAuditId = h.store.getRelease(started.releaseId)!.audit_delegation_id!;
  verify(h, started.releaseId, 1);
  await auditWatchdog(h).onThreadFailed({ id: started.auditThreadId!, status: "error" }, "synthetic failure");
  verify(h, started.releaseId, 2);
  assert.equal(h.store.get(firstAuditId)!.project_id, "proj_main");
  assert.equal(h.store.get(h.store.getRelease(started.releaseId)!.audit_delegation_id!)!.route, "rb");

  const queued = zlMakeDeps(zlMakeRepo().repo, {
    ...config, taskProjectId: null, policyText: auditPolicy({ busy: true }),
  });
  const free = occupyAuditSlot(queued.store);
  const pending = await runRelease(input, queued.deps);
  assert.equal(pending.auditThreadId, null);
  free();
  await auditWatchdog(queued).reconcile();
  verify(queued, pending.releaseId, 1);
});

for (const corruption of ["missing", "empty", "substituted"] as const) {
  test("release-audit watchdog ends the predecessor when the packet is " + corruption, async (t) => {
    const h = zlMakeDeps(zlMakeRepo().repo, {
      policyText: auditPolicy({ fallback: true }),
    });
    const started = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
    const release = h.store.getRelease(started.releaseId)!;
    const auditId = release.audit_delegation_id!;
    if (corruption === "missing") {
      unlinkSync(release.audit_packet_path!);
    } else {
      writeFileSync(release.audit_packet_path!, corruption === "empty" ? "" : "replacement\n");
    }
    h.spawnCalls.length = 0;
    const reissue = t.mock.method(h.store, "reissue");
    await auditWatchdog(h).onThreadFailed({ id: started.auditThreadId!, status: "error" }, "synthetic failure");
    assert.equal(reissue.mock.callCount(), 0);
    assert.equal(h.spawnCalls.length, 0);
    const predecessor = h.store.get(auditId)!;
    assert.equal(predecessor.status, "failed");
    assert.ok(predecessor.finished_at);
    assert.ok(h.store.findSetupError(predecessor, "audit-input-lost"));
    assert.equal(h.store.findSetupError(predecessor, "reissue-pending"), undefined);
    assert.equal(h.store.reissueChainLeaf(auditId)?.id, auditId);
    await pumpReleases(h.deps);
    const failed = h.store.getRelease(started.releaseId)!;
    assert.equal(failed.audit_delegation_id, auditId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, T_RU("rel.auditInputLost"));
  });
}

test("§33.0 denies a remote managed worktree even if its path matches a local repository", async () => {
  const { repo } = zlMakeRepo();
  const h = zlMakeDeps(repo, {
    policyText: auditPolicy(),
    presetEnvironmentKind: "new-worktree",
    presetMachineId: "host_remote_fixture",
    localHostId: "host_local_fixture",
    projects: [{
      id: "proj_main",
      sources: [
        { type: "local_path", hostId: "host_local_fixture", isDefault: true, path: repo },
        { type: "local_path", hostId: "host_remote_fixture", path: repo },
      ],
    }],
  });
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), expectPrivateRefusal);
  assert.equal(h.spawnCalls.length, 0);
});

test("§33.0 Object.prototype provider keys default to public", () => {
  for (const provider of ["toString", "constructor", "__proto__"]) {
    assert.deepEqual(effectiveRouteTrust({ provider }), { trust: "public", trustSource: "provider-default" });
  }
});

test("§33.0 missing providerId in an explicit preset is a configuration refusal", async () => {
  for (const validReads of [0, 1]) {
    let remaining = validReads;
    const cli = cliWithPreset();
    const bbCli: BbCli = {
      run: (args, opts) => args[1] === "preset" && args[2] === "show" && remaining-- <= 0
        ? Promise.resolve(ok(JSON.stringify({ preset: { ...preset, providerId: undefined } })))
        : cli.run(args, opts),
    };
    const h = delegateDeps(policyText({ publicProjects: ["proj_m"] }), bbCli);
    await assert.rejects(runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, h.deps), {
      code: "needs-configuration",
    });
    assert.equal(h.store.list().length, 0);
    assert.equal(h.spawnArgs.length, 0);
  }
});

for (const state of ["legacy", "fail-closed", "cancel", "provider-changed", "preset-changed"] as const) {
  test(`§33.0 watchdog restart preserves queue admission and cancellation CAS (${state})`, async () => {
    const makePolicy = (project: string, route = { preset: "ra", provider: "p", trust: "public" }) =>
      JSON.stringify({
        version: 1,
        publicProjects: [project],
        levels: { simple: { chain: ["ra"] } },
        routes: { ra: route },
      });
    const h = zlMakeDeps(zlMakeRepo().repo, { policyText: makePolicy("proj_bb") });
    const row = h.store.insert({
      taskKey: "SYN-30", coordinatorThreadId: "thr_coord", level: "simple",
      route: "ra", preset: "ra", provider: "p", projectId: "proj_bb",
      attach: withPresetSnapshot(null, presetSnapshotFrom("ra", {
        providerId: "p", modelId: "m1", reasoningLevel: "medium",
        permissionMode: "auto", environmentKind: "project-default",
      })!),
    });
    h.store.setQueuedAt(row.id, Date.now());
    if (state === "legacy" || state === "fail-closed") {
      h.store.clearSetupError(row.id, "queue-waiting");
    }
    const reopened = new Database(h.db.serialize());
    try {
      const current = new DelegationStore(reopened);
      let policy = makePolicy("proj_bb");
      if (state === "fail-closed") policy = makePolicy("proj_other");
      const oldRun = h.deps.bbCli.run;
      h.deps.bbCli.run = async (args, opts) => {
        if (args.slice(0, 3).join(" ") === "tasks preset show") {
          if (state === "cancel") current.cancelQueuedPreSpawn(row.id, "thr_coord", { selfCancel: true });
          if (state === "provider-changed") {
            policy = makePolicy("proj_other", { preset: "ra", provider: "codex", trust: "trusted-cloud" });
          }
          if (state === "preset-changed") {
            policy = makePolicy("proj_other", { preset: "new", provider: "p", trust: "trusted-cloud" });
          }
        }
        return oldRun(args, opts);
      };
      h.deps.loadPolicy = async () => parsePolicy(policy);
      h.deps.stepsDeps.policy = () => parsePolicy(policy).policy;
      const wd = auditWatchdog(h, current);
      await wd.reconcile();
      await wd.reconcile();
      const resolved = current.get(row.id)!;
      assert.equal(resolved.queued_at, null);
      assert.equal(h.spawnCalls.length, state === "legacy" ? 1 : 0);
      if (state === "legacy") {
        assert.equal(resolved.status, "running");
        assert.ok(!current.hasQueueClaim(resolved));
      } else if (state === "cancel") {
        assert.equal(resolved.status, "cancelled");
        assert.equal(resolved.result_notice, "self-cancel");
        assert.equal(current.findSetupError(resolved, "sandbox-not-implemented"), undefined);
      } else {
        assert.equal(resolved.status, "failed");
        if (state === "fail-closed") {
          const refusal = JSON.parse(current.findSetupError(resolved, "sandbox-not-implemented")!.message);
          assert.deepEqual(refusal.details.reasons, ["private-project"]);
          assert.ok(refusal.hint);
          assert.equal(h.calls.filter((args) => args[0] === "thread" && args[1] === "tell").length, 1);
        }
      }
    } finally {
      reopened.close();
    }
  });
}

function schemaRefusal() {
  return Object.assign(new Error('HTTP 400: unrecognized field "parentNotifications" in createThread'), {
    status: 400, code: "invalid_request",
  });
}

for (const trusted of [false, true]) {
  const trust = trusted ? "trusted-cloud" : "public";
  test(`§33.0 schema refusal after a preset change has no fallback (${trust})`, async () => {
    const defaults = cliWithPreset();
    let instruction = "verified";
    const h = delegateDeps(policyText({
      publicProjects: ["proj_m"],
      routes: {
        pub: { preset: "pub", provider: "acp-opencode", trust },
        safe: { preset: "safe", provider: "acp-devin" },
      },
    }), {
      run: (args, opts) => args[1] === "preset" && args[2] === "show"
        ? Promise.resolve(ok(JSON.stringify({ preset: { ...preset, instructions: instruction } })))
        : defaults.run(args, opts),
    });
    const steps = h.deps as DispatchStepsDeps;
    steps.threads.spawn = async (args) => {
      h.spawnArgs.push(args as unknown as Record<string, unknown>);
      instruction = "changed";
      throw schemaRefusal();
    };
    await assert.rejects(
      runDelegate({ taskKey: "PLUG-1", level: "simple", caller }, h.deps),
      { code: "dispatch-failed" },
    );
    assert.equal(h.spawnArgs.length, 1);
    assert.ok(!h.cliCalls.some((call) => call.startsWith("tasks dispatch")));
    assert.match(String(h.spawnArgs[0]!.prompt), /verified/);
    assert.equal(h.store.activeByTaskKey("PLUG-1"), undefined);
  });

  test(`ADR-0049 audit schema refusal ends the release and retains the task slot (${trust})`, async () => {
    const configuration = {
      policyText: auditPolicy({ trusted, fallback: true }),
      presetInstructions: "before",
      spawnError: () => {
        configuration.presetInstructions = "after";
        return schemaRefusal();
      },
    };
    const h = zlMakeDeps(zlMakeRepo().repo, configuration);
    await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps), {
      code: "spawn-schema-rejected",
    });
    const audit = h.store.activeByTaskKey("PLUG-1")!;
    assert.equal(audit.status, "dispatching");
    assert.ok(h.store.findSetupError(audit, "coordinator-cancel-pending"));
    const release = h.store.auditingReleaseByAuditRoot(audit.id)!;
    await pumpReleases(h.deps);
    assert.equal(h.store.getRelease(release.id)!.error, T_RU("rel.auditDispatchFailed"));
    assert.equal(h.store.activeByTaskKey("PLUG-1")?.id, audit.id);
    assert.equal(h.spawnCalls.length, 1);
    assert.ok(!h.calls.some((args) => args[0] === "tasks" && args[1] === "dispatch"));
  });
}

for (const corruption of ["empty", "substituted"] as const) {
  test(`§33.0 queued public release-audit refuses a ${corruption} packet before spawn`, async () => {
    const h = zlMakeDeps(zlMakeRepo().repo, {
      policyText: auditPolicy({ busy: true }),
    });
    const free = occupyAuditSlot(h.store);
    const pending = await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
    assert.equal(pending.auditThreadId, null);
    const release = h.store.getRelease(pending.releaseId)!;
    const auditId = release.audit_delegation_id!;
    // Corrupt the packet only when the queued redispatch reads the preset
    // for the second time. The first read, the repository-environment proof,
    // and prompt construction have already passed; only the immediate
    // pre-spawn revalidation can still stop this launch.
    const run = h.deps.bbCli.run;
    let presetReads = 0;
    h.deps.bbCli.run = async (args, opts) => {
      const result = await run(args, opts);
      if (args.join(" ").startsWith("tasks preset show")) {
        presetReads++;
        if (presetReads === 2) {
          writeFileSync(
            release.audit_packet_path!,
            corruption === "empty" ? "" : "substituted audit packet\n",
          );
        }
      }
      return result;
    };
    free();
    await auditWatchdog(h).reconcile();
    await auditWatchdog(h).reconcile();
    assert.equal(h.spawnCalls.length, 0);
    const refused = h.store.get(auditId)!;
    assert.equal(refused.status, "failed");
    assert.ok(
      h.store.findSetupError(refused, "sandbox-not-implemented") ||
        h.store.findSetupError(refused, "audit-input-lost"),
      "machine refusal recorded",
    );
  });
}

test("§33.0 project-default refuses unproven parent, extra remote source, and empty local host", async () => {
  const cases: {
    name: string;
    prepare: (h: AuditHarness, repo: string) => void;
  }[] = [
    {
      name: "same-project parent without verifiable environment",
      prepare(h) {
        (h.deps.stepsDeps.threads as { get?: unknown }).get = async () => ({
          id: "thr_coord",
          projectId: "proj_main",
          environment: null,
        });
      },
    },
    {
      name: "an additional remote project source",
      prepare(h, repo) {
        const run = h.deps.bbCli.run;
        h.deps.bbCli.run = async (args, opts) => {
          if (args.join(" ").startsWith("project list")) {
            return ok(JSON.stringify([{
              id: "proj_main",
              sources: [
                { type: "local_path", path: repo, isDefault: true },
                { type: "local_path", hostId: "host_remote_fixture", path: repo },
              ],
            }]));
          }
          return run(args, opts);
        };
      },
    },
    {
      name: "empty localHostId",
      prepare(h) {
        (h.deps.stepsDeps as { localHostId?: () => Promise<string> }).localHostId = async () => "";
      },
    },
  ];
  for (const c of cases) {
    const repo = zlMakeRepo().repo;
    const h = zlMakeDeps(repo);
    c.prepare(h, repo);
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps),
      (e: unknown) => (e as OrchestratorError).code === "dispatch-failed",
      c.name,
    );
    assert.equal(h.spawnCalls.length, 0, c.name);
  }
});

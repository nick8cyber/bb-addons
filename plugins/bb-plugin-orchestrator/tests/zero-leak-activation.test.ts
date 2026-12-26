/**
 * PLUG-460 part 2: activation of the Snapshot Sandbox gate.
 * §33.0 п.3–9 (orchestrator.md) and Zero-Leak §3.2 п.3, §5.2, Б5.
 *
 * Covers both states of `ZERO_LEAK_SANDBOX_AVAILABLE` (the shipped
 * `false` and the target `true`) through `sandboxImplementedOverride` and
 * the test-only module override, the `executionMode` hand-off through
 * every launch point, `--privacy` validation, the diff-based confidential
 * touch, the fresh final gate, the live preflight without a cache and the
 * run-queue Б5 block.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { parsePolicy, pickRoute, type Policy } from "../src/policy.js";
import {
  ZERO_LEAK_SANDBOX_AVAILABLE,
  setSandboxImplementedOverrideForTests,
  zeroLeakSandboxImplemented,
  attachZeroLeakLaunch,
  isUntrustedRouteForProject,
  isZeroLeakRefusal,
  matchesConfidentialPaths,
  parseZeroLeakPrivacy,
  presetSnapshotFrom,
  withPresetSnapshot,
  withZeroLeakLaunch,
  zeroLeakGate,
  type ZeroLeakGateInput,
} from "../src/zero-leak-gate.js";
import {
  SANDBOX_REMOTE_HOST_REASON_PREFIX,
  SANDBOX_UNAVAILABLE_REASON_PREFIX,
  liveSandboxAvailable,
  probeSandbox,
  probeSandboxForTarget,
  recordSandboxProbe,
  registerSandboxProber,
  sandboxAdmission,
  sandboxDiagnostics,
  syncSandboxRouteHolds,
  type CmdResult,
  type SandboxProbeResult,
  type SandboxProbeTarget,
} from "../src/zero-leak-sandbox.js";
import { createCmd } from "../src/cmd.js";
import { runDelegate, dispatchToRoute, finishDispatchSteps, retrySetupSteps } from "../src/delegate.js";
import { runHelper, type HelperDeps } from "../src/helper.js";
import { runRelease } from "../src/release.js";
import { runEnqueue, runRunQueue } from "../src/workgraph.js";
import { createWatchdog, type WatchdogThreads } from "../src/watchdog.js";
import { zlMakeDeps, zlMakeRepo, ZL_COORD } from "./zero-leak-release-harness.js";
import { OrchestratorError } from "../src/errors.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";
import { makeTempDir } from "./helpers/temp.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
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
const presets = new Set(["pub", "safe", "one"]);
const policyText = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["pub", "safe"] }, pubonly: { chain: ["pub"], autoFallback: true } },
    routes: {
      pub: { preset: "pub", provider: "acp-opencode" },
      safe: { preset: "safe", provider: "acp-devin" },
    },
    ...extra,
  });

function store() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

/** A tracker/preset CLI double; `pub`/`one` → public opencode, `safe` → devin. */
function cli(): BbCli {
  return {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok(JSON.stringify({
          task: { id: "task-1", key: "PLUG-1", title: "do", status: "todo" },
          project: { linkedBbProjectId: "proj_m" },
          subtasks: [], attachments: [], comments: [],
        }));
      }
      if (key.startsWith("tasks preset show")) {
        const name = args[3];
        return ok(JSON.stringify({
          preset: name === "safe"
            ? { ...preset, providerId: "acp-devin", modelId: "swe-2-1-medium", reasoningLevel: "max" }
            : preset,
        }));
      }
      if (key.startsWith("thread show")) {
        return ok(JSON.stringify({ thread: { parentThreadId: "thr_c", parentNotifications: "auto", visibility: "hidden" } }));
      }
      if (key.startsWith("thread options")) return ok(JSON.stringify({ options: [] }));
      return ok();
    },
  };
}

/** A checkout root on this machine: `git: true` — a git source (`.git`
 * entry), `false` — a plain directory. */
function checkoutDir(git = true): string {
  const dir = join(makeTempDir("zl-src-"), "repo");
  mkdirSync(git ? join(dir, ".git") : dir, { recursive: true });
  return dir;
}

function delegateDeps(policy: string) {
  const s = store();
  const spawnArgs: Record<string, unknown>[] = [];
  // Б4: a project-default snapshot-sandbox launch needs a git source of
  // the project on the probed host (BB makes the managed worktree from it).
  const source = checkoutDir();
  const inner = cli();
  const deps = {
    store: s,
    bbCli: {
      run: async (args, o) => args.join(" ") === "project list --json"
        ? ok(JSON.stringify([{ id: "proj_m", sources: [{ type: "local_path", path: source, isDefault: true, hostId: "host_1" }] }]))
        : inner.run(args, o),
    } satisfies BbCli,
    threads: {
      get: async () => ({ projectId: "proj_m", environment: { hostId: "host_1", path: "/workspace/repo", isGitRepo: true } }),
      spawn: async (args: Record<string, unknown>) => {
        spawnArgs.push(args);
        return { id: `thr_e${spawnArgs.length}` };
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
    localHostId: () => "host_1",
  };
  return { deps: deps as never, store: s, spawnArgs };
}

const base: Omit<ZeroLeakGateInput, "route" | "routeName"> = {
  projectId: "proj_m",
  policy: { publicProjects: [] },
};
const pub = { route: { provider: "acp-opencode" }, routeName: "pub" } as const;

const PROBE_FAIL: SandboxProbeResult = {
  available: false, code: "sandbox-unavailable", reason: "test", stderr: "",
};

/** Run `fn` in one state of the activation constant with a live prober
 * that answers `available` on EVERY call (no cached state is used);
 * `null` — the probe fails (no sandbox on the host). */
function withSandbox<T>(
  available: boolean | null,
  fn: () => Promise<T>,
  implemented = true,
): Promise<T> {
  setSandboxImplementedOverrideForTests(implemented);
  registerSandboxProber(async () => (available === true ? { available: true } : PROBE_FAIL));
  return fn().finally(() => {
    registerSandboxProber(null);
    recordSandboxProbe(null);
    setSandboxImplementedOverrideForTests(undefined);
  });
}

// ── zeroLeakGate matrix, both states (§33.0 п.4, п.9) ────────────────

test("§33.0 п.8: the activation constant stays off in PLUG-460; only the test seam (NODE_ENV=test) flips it", () => {
  assert.equal(ZERO_LEAK_SANDBOX_AVAILABLE, false);
  assert.equal(zeroLeakSandboxImplemented(), false);
  setSandboxImplementedOverrideForTests(true);
  try {
    assert.equal(zeroLeakSandboxImplemented(), true);
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.equal(zeroLeakSandboxImplemented(), false, "outside tests the override is ignored");
    } finally {
      process.env.NODE_ENV = env;
    }
  } finally {
    setSandboxImplementedOverrideForTests(undefined);
  }
  // Default gate (no override): a private public-route launch is refused.
  const gate = zeroLeakGate({ ...base, ...pub, sandboxAvailable: true }, T_RU);
  assert.equal(gate.allowed, false);
  assert.ok(!gate.allowed && gate.error.code === "sandbox-not-implemented");
});

test("§33.0 п.9: trusted-cloud and trusted-local are standard in both states", () => {
  for (const sandboxImplemented of [false, true]) {
    for (const route of [
      { provider: "acp-devin" },
      { provider: "codex" },
      { provider: "acp-opencode", trust: "trusted-local" as const },
      { provider: "acp-opencode", trust: "trusted-cloud" as const },
    ]) {
      const gate = zeroLeakGate({
        ...base, route, routeName: "t", sandboxImplementedOverride: sandboxImplemented,
        privacy: "strict", touchesConfidentialPaths: true, unconfirmedRepository: true,
        hasUntrustedOperatorMetadata: true, sandboxAvailable: false,
      }, T_RU);
      assert.equal(gate.allowed, true);
      assert.ok(gate.allowed && gate.executionMode === "standard");
    }
  }
});

test("§33.0 п.9 (false): public is refused on any reason, standard only without reasons", () => {
  const cases: [Partial<ZeroLeakGateInput>, string[]][] = [
    [{}, ["private-project"]],
    [{ policy: { publicProjects: ["proj_m"], confidentialPaths: ["secrets/"] } }, ["confidential-paths"]],
    [{ policy: { publicProjects: ["proj_m"] }, privacy: "strict" }, ["privacy-strict"]],
    [{ policy: { publicProjects: ["proj_m"] }, unconfirmedRepository: true }, ["private-project"]],
    [{ policy: { publicProjects: ["proj_m"] }, hasUntrustedOperatorMetadata: true }, ["untrusted-operator-metadata"]],
  ];
  for (const [extra, reasons] of cases) {
    const gate = zeroLeakGate({ ...base, ...pub, ...extra, sandboxImplementedOverride: false, sandboxAvailable: true }, T_RU);
    assert.equal(gate.allowed, false);
    assert.ok(!gate.allowed);
    assert.equal(gate.error.code, "sandbox-not-implemented");
    assert.deepEqual(gate.details.reasons, reasons);
    assert.equal(gate.details.route, "pub");
    assert.equal(gate.details.projectId, "proj_m");
  }
  const open = zeroLeakGate({
    ...base, ...pub, policy: { publicProjects: ["proj_m"] }, sandboxImplementedOverride: false,
  }, T_RU);
  assert.ok(open.allowed && open.executionMode === "standard");
  // Foreign policy keys and confidentialPathsAllowed never lift the block.
  const foreign = zeroLeakGate({
    ...base, route: { provider: "acp-opencode", confidentialPathsAllowed: true } as never, routeName: "pub",
    policy: { publicProjects: ["proj_m"], confidentialPaths: ["s/"], sandbox: true } as never,
    sandboxImplementedOverride: false,
  }, T_RU);
  assert.equal(foreign.allowed, false);
});

test("§33.0 п.9 (true): strict/touch → route-unavailable; untrusted/unconfirmed → sandbox-not-implemented", () => {
  for (const extra of [
    { privacy: "strict" as const },
    { touchesConfidentialPaths: true },
    { privacy: "strict" as const, touchesConfidentialPaths: true, hasUntrustedOperatorMetadata: true },
  ]) {
    for (const policy of [{ publicProjects: [] }, { publicProjects: ["proj_m"] }]) {
      const gate = zeroLeakGate({ ...base, ...pub, policy, ...extra, sandboxImplementedOverride: true, sandboxAvailable: true }, T_RU);
      assert.ok(!gate.allowed);
      assert.equal(gate.error.code, "route-unavailable");
      assert.equal(gate.details.zeroLeak, true);
      assert.ok(isZeroLeakRefusal(gate.error));
      assert.match(gate.error.message, /автоматический фоллбэк на public-маршруты запрещён/);
    }
  }
  const untrusted = zeroLeakGate({
    ...base, ...pub, policy: { publicProjects: ["proj_m"] },
    hasUntrustedOperatorMetadata: true, sandboxImplementedOverride: true, sandboxAvailable: true,
  }, T_RU);
  assert.ok(!untrusted.allowed);
  assert.equal(untrusted.error.code, "sandbox-not-implemented");
  assert.deepEqual(untrusted.details.reasons, ["untrusted-operator-metadata"]);
  const unconfirmed = zeroLeakGate({
    ...base, ...pub, policy: { publicProjects: ["proj_m"] },
    unconfirmedRepository: true, sandboxImplementedOverride: true, sandboxAvailable: true,
  }, T_RU);
  assert.ok(!unconfirmed.allowed);
  assert.equal(unconfirmed.error.code, "sandbox-not-implemented");
  assert.deepEqual(unconfirmed.details.reasons, ["private-project"]);
});

test("§33.0 п.9 (true): sandbox-unavailable without a live sandbox, else strictly snapshot-sandbox — for private and public projects", () => {
  for (const policy of [
    { publicProjects: [] },
    { publicProjects: ["proj_m"] },
    { publicProjects: ["proj_m"], confidentialPaths: ["secrets/**"] },
  ]) {
    for (const sandboxAvailable of [undefined, false]) {
      const gate = zeroLeakGate({ ...base, ...pub, policy, sandboxImplementedOverride: true, sandboxAvailable }, T_RU);
      assert.ok(!gate.allowed);
      assert.equal(gate.error.code, "sandbox-unavailable");
      assert.ok(gate.error.hint);
    }
    const admitted = zeroLeakGate({ ...base, ...pub, policy, sandboxImplementedOverride: true, sandboxAvailable: true }, T_RU);
    assert.equal(admitted.allowed, true);
    assert.ok(admitted.allowed && admitted.executionMode === "snapshot-sandbox");
    assert.equal(isUntrustedRouteForProject({ ...base, ...pub, policy, sandboxImplementedOverride: true, sandboxAvailable: true }, T_RU), false);
    assert.equal(isUntrustedRouteForProject({ ...base, ...pub, policy, sandboxImplementedOverride: true, sandboxAvailable: false }, T_RU), true);
  }
  // Default (no seam) is the shipped `false` state: a private project is refused.
  const def = zeroLeakGate({ ...base, ...pub, sandboxAvailable: true }, T_RU);
  assert.ok(!def.allowed && def.error.code === "sandbox-not-implemented");
});

test("isZeroLeakRefusal separates the gate's route-unavailable from an ordinary one", () => {
  assert.equal(isZeroLeakRefusal(new OrchestratorError("route-unavailable", "x")), false);
  assert.equal(isZeroLeakRefusal(new OrchestratorError("route-unavailable", "x", undefined, { zeroLeak: true })), true);
  assert.equal(isZeroLeakRefusal(new OrchestratorError("sandbox-unavailable", "x")), true);
  assert.equal(isZeroLeakRefusal(new OrchestratorError("sandbox-not-implemented", "x")), true);
  assert.equal(isZeroLeakRefusal(new OrchestratorError("dispatch-failed", "x")), false);
});

test("§18.5 matchesConfidentialPaths: files, directories, ** and ancestor coverage", () => {
  const patterns = ["src/auth/secret.ts", "secrets/keys/**", "**/*.pem", "config/prod/"];
  assert.equal(matchesConfidentialPaths(["src/auth/secret.ts"], patterns), true);
  assert.equal(matchesConfidentialPaths(["secrets/keys/a/b.txt"], patterns), true);
  assert.equal(matchesConfidentialPaths(["deep/x/server.pem"], patterns), true);
  assert.equal(matchesConfidentialPaths(["config/prod/db.yml"], patterns), true);
  assert.equal(matchesConfidentialPaths(["./src/auth/secret.ts"], patterns), true);
  assert.equal(matchesConfidentialPaths(["src/auth/public.ts", "README.md"], patterns), false);
  assert.equal(matchesConfidentialPaths(["src/auth/secret.ts"], []), false);
  assert.equal(matchesConfidentialPaths(["src/auth/secret.ts"], undefined), false);
});

test("--privacy accepts only normal|strict", () => {
  assert.equal(parseZeroLeakPrivacy(undefined), "normal");
  assert.equal(parseZeroLeakPrivacy("normal"), "normal");
  assert.equal(parseZeroLeakPrivacy("strict"), "strict");
  for (const bad of ["", "STRICT", "secret", 1]) {
    assert.throws(() => parseZeroLeakPrivacy(bad), (e: unknown) =>
      (e as OrchestratorError).code === "invalid-arguments");
  }
});

test("attach zero_leak keys survive serialization; normal adds nothing", () => {
  assert.equal(withZeroLeakLaunch(null, { privacy: "normal" }), null);
  const attach = withZeroLeakLaunch(withPresetSnapshot(null, presetSnapshotFrom("pub", preset)!), {
    privacy: "strict", touchesConfidentialPaths: true,
  });
  assert.deepEqual(attachZeroLeakLaunch(attach), {
    privacy: "strict", touchesConfidentialPaths: true, executionMode: "standard",
  });
});

// ── Sandbox availability (§3.2 п.1, §33.0 п.3) ───────────────────────

test("§3.2 п.1 (false): sandboxAdmission runs no bwrap and reads only quota holds", async () => {
  const s = store();
  const policy = parsePolicy(policyText(), presets).policy!;
  let calls = 0;
  registerSandboxProber(async () => { calls++; return PROBE_FAIL; });
  try {
    const view = await sandboxAdmission(s, policy, { implemented: false });
    assert.equal(calls, 0, "no live probe while the sandbox is not implemented");
    assert.equal(view.probe, null);
    assert.equal(view.holdScope, "quota");
    assert.equal(await liveSandboxAvailable(s, policy, "pub", { implemented: false }), false);
    assert.equal(calls, 0);
  } finally {
    registerSandboxProber(null);
  }
});

test("§3.2 п.1 (true): every admission runs a fresh probe (no cache) and syncs only sandbox-scope holds", async () => {
  const s = store();
  const policy = parsePolicy(policyText(), presets).policy!;
  let calls = 0;
  let next: "ok" | "fail" = "fail";
  registerSandboxProber(async () => {
    calls++;
    return next === "ok"
      ? { available: true }
      : { available: false, code: "sandbox-unavailable", reason: "unprivileged userns restricted", stderr: "" };
  });
  try {
    s.hold("pub", Date.now() + 60_000, "quota: daily");
    const first = await sandboxAdmission(s, policy, { implemented: true });
    assert.equal(first.probe?.available, false);
    assert.equal(first.available("pub"), false);
    assert.equal(first.holdScope, undefined, "both scopes count in snapshot-sandbox mode");
    assert.ok(s.hasSandboxHold("pub"));
    assert.ok(s.isHeld("pub", Date.now(), "quota"), "the quota hold on the same key stays");
    assert.ok(!s.holds().some((h) => h.quota_group === "safe"));
    await sandboxAdmission(s, policy, { implemented: true });
    assert.equal(calls, 2, "a second admission probes again");
    next = "ok";
    const third = await sandboxAdmission(s, policy, { implemented: true });
    assert.equal(calls, 3);
    assert.equal(third.available("pub"), true);
    assert.ok(!s.hasSandboxHold("pub"));
    assert.ok(s.isHeld("pub", Date.now(), "quota"), "foreign quota hold stays");
  } finally {
    registerSandboxProber(null);
    recordSandboxProbe(null);
  }
});

test("Б4: bwrap breaks right after a successful probe → the next public admission (also a one-off --preset) is refused at once", async () => {
  let broken = false;
  const runCmd = async (): Promise<CmdResult> => broken
    ? { exitCode: 1, signal: null, stdout: "", stderr: "bwrap: setting up uid map: Permission denied", timedOut: false }
    : { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false };
  setSandboxImplementedOverrideForTests(true);
  registerSandboxProber(() => probeSandbox({ runCmd, lib64: false }));
  try {
    const okRun = delegateDeps(policyText());
    const admitted = await runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, okRun.deps);
    assert.equal(admitted.executionMode, "snapshot-sandbox");
    broken = true;
    for (const params of [{ preset: "one" }, { route: "pub" }]) {
      const next = delegateDeps(policyText());
      await assert.rejects(
        runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params }, next.deps),
        (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
      );
      assert.equal(next.spawnArgs.length, 0);
      assert.equal(next.store.list().length, 0);
    }
  } finally {
    registerSandboxProber(null);
    recordSandboxProbe(null);
    setSandboxImplementedOverrideForTests(undefined);
  }
});

test("Б4 SQLite: a failed then successful probe on the key of an active quota hold keeps that hold and its TTL", () => {
  const s = store();
  const policy = parsePolicy(policyText(), presets).policy!;
  const now = 1_000_000;
  const quotaUntil = now + 3_600_000;
  // `pub` has no own quotaGroup — its route name IS the quota key.
  s.hold("pub", quotaUntil, "quota: daily limit");
  syncSandboxRouteHolds(s, policy, PROBE_FAIL, now);
  assert.equal(s.getHold("pub", now, "quota")?.until, quotaUntil);
  assert.equal(s.getHold("pub", now, "quota")?.reason, "quota: daily limit");
  assert.ok(s.getHold("pub", now, "sandbox")?.reason.startsWith(SANDBOX_UNAVAILABLE_REASON_PREFIX));
  assert.equal(s.listHolds(now).filter((h) => h.quota_group === "pub").length, 2);
  syncSandboxRouteHolds(s, policy, { available: true }, now + 1);
  assert.equal(s.hasSandboxHold("pub", now + 1), false);
  const quota = s.getHold("pub", now + 1, "quota");
  assert.equal(quota?.until, quotaUntil, "the original quota TTL is intact");
  assert.ok(s.heldGroups(now + 1, "quota").has("pub"));
  assert.ok(s.isHeld("pub", now + 1));
  assert.equal(s.unhold("pub", "", "quota"), false, "an empty prefix lifts nothing");
  assert.equal(s.unhold("pub", SANDBOX_UNAVAILABLE_REASON_PREFIX), false);
  assert.ok(s.isHeld("pub", now + 1, "quota"));
});

// ── pickRoute (§33.0 п.6, п.9) ───────────────────────────────────────

const policy: Policy = parsePolicy(policyText(), presets).policy!;

test("§33.0 п.9 pickRoute: refused public in [public, trusted] → trusted standard + skip line, in both states", () => {
  const refusals: { zeroLeak: Parameters<typeof pickRoute>[2] extends infer O ? O extends { zeroLeak?: infer Z } ? Z : never : never }[] = [
    { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: false, sandboxAvailable: true } },
    { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, privacy: "strict", sandboxAvailable: true } },
    { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, touchesConfidentialPaths: true, sandboxAvailable: true } },
    { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, sandboxAvailable: false } },
    { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, unconfirmedRepository: true, sandboxAvailable: true } },
  ];
  for (const opts of refusals) {
    const picked = pickRoute(policy, "simple", opts as never);
    assert.equal(picked.name, "safe");
    assert.equal(picked.executionMode, "standard");
    assert.match(picked.warning ?? "", /zero-leak: пропущены public-маршруты pub/);
  }
});

test("§33.0 п.9 pickRoute: a public-only chain returns the matching fail-closed code; a requested public route refuses despite autoFallback", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ sandboxImplementedOverride: false, sandboxAvailable: true }, "sandbox-not-implemented"],
    [{ sandboxImplementedOverride: true, privacy: "strict", sandboxAvailable: true }, "route-unavailable"],
    [{ sandboxImplementedOverride: true, touchesConfidentialPaths: true, sandboxAvailable: true }, "route-unavailable"],
    [{ sandboxImplementedOverride: true, sandboxAvailable: false }, "sandbox-unavailable"],
    [{ sandboxImplementedOverride: true, unconfirmedRepository: true, sandboxAvailable: true }, "sandbox-not-implemented"],
  ];
  for (const [zl, code] of cases) {
    assert.throws(
      () => pickRoute(policy, "pubonly", { zeroLeak: { projectId: "proj_m", ...zl } }),
      (e: unknown) => {
        const err = e as OrchestratorError;
        assert.equal(err.code, code);
        assert.deepEqual(err.details?.skippedRoutes, ["pub"]);
        assert.ok(isZeroLeakRefusal(err));
        return true;
      },
    );
    assert.throws(
      () => pickRoute(policy, "simple", { requested: "pub", zeroLeak: { projectId: "proj_m", ...zl } }),
      (e: unknown) => (e as OrchestratorError).code === code,
    );
  }
});

test("§33.0 п.9 pickRoute: an admitted public route returns snapshot-sandbox (also per-route lookup)", () => {
  const picked = pickRoute(policy, "simple", { zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, sandboxAvailable: true } });
  assert.equal(picked.name, "pub");
  assert.equal(picked.executionMode, "snapshot-sandbox");
  const viaLookup = pickRoute(policy, "simple", {
    zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, sandboxAvailable: (name) => name !== "pub" },
  });
  assert.equal(viaLookup.name, "safe");
  const trusted = pickRoute(policy, "simple", { requested: "safe", zeroLeak: { projectId: "proj_m" } });
  assert.equal(trusted.executionMode, "standard");
});

test("Б4 pickRoute: a public route held by sandbox-unavailable reports sandbox-unavailable, not a bare route-unavailable", () => {
  const held = new Set(["pub"]);
  assert.throws(
    () => pickRoute(policy, "pubonly", {
      heldGroups: held,
      zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, sandboxAvailable: (name) => name !== "pub" },
    }),
    (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
  );
  // A quota hold with a live sandbox stays the ordinary refusal.
  assert.throws(
    () => pickRoute(policy, "pubonly", { heldGroups: held, zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: true, sandboxAvailable: true } }),
    (e: unknown) => (e as OrchestratorError).code === "route-unavailable" && !isZeroLeakRefusal(e),
  );
});

// ── runDelegate: --route, --preset, --privacy, --attach (§33.0 п.6) ───

test("§33.0 п.9 runDelegate --route: admitted public route launches only in snapshot-sandbox (attach + spawn metadata + result)", async () => {
  await withSandbox(true, async () => {
    const { deps, store: s, spawnArgs } = delegateDeps(policyText());
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps);
    assert.equal(res.executionMode, "snapshot-sandbox");
    assert.equal(spawnArgs.length, 1);
    assert.deepEqual(spawnArgs[0]!.pluginMetadata, { delegationId: res.delegationId, executionMode: "snapshot-sandbox" });
    assert.equal(attachZeroLeakLaunch(s.get(res.delegationId)!.attach).executionMode, "snapshot-sandbox");
  });
});

test("§33.0 п.9 runDelegate --preset: a one-off public preset follows the same matrix", async () => {
  await withSandbox(true, async () => {
    const { deps, spawnArgs } = delegateDeps(policyText());
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, deps);
    assert.equal(res.executionMode, "snapshot-sandbox");
    assert.equal((spawnArgs[0]!.pluginMetadata as { executionMode?: string }).executionMode, "snapshot-sandbox");
  });
  await withSandbox(false, async () => {
    const { deps, store: s, spawnArgs } = delegateDeps(policyText());
    await assert.rejects(
      runDelegate({ taskKey: "PLUG-1", level: "simple", preset: "one", caller }, deps),
      (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
    );
    assert.equal(s.list().length, 0);
    assert.equal(spawnArgs.length, 0);
  });
});

test("§33.0 п.9 runDelegate: trusted route stays standard with no executionMode metadata", async () => {
  await withSandbox(true, async () => {
    const { deps, spawnArgs } = delegateDeps(policyText());
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "safe", caller }, deps);
    assert.equal(res.executionMode, undefined);
    assert.deepEqual(spawnArgs[0]!.pluginMetadata, { delegationId: res.delegationId });
  });
});

test("Б5 runDelegate: --privacy strict and a confidential --attach refuse public before row/thread; the chain falls to trusted", async () => {
  await withSandbox(true, async () => {
    const confidential = policyText({ confidentialPaths: ["secrets/**"] });
    for (const params of [
      { privacy: "strict" as const },
      { attach: ["secrets/keys/prod.pem"] },
    ]) {
      const { deps, store: s, spawnArgs } = delegateDeps(confidential);
      await assert.rejects(
        runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller, ...params }, deps),
        (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
      );
      assert.equal(s.list().length, 0);
      assert.equal(spawnArgs.length, 0);

      const chain = delegateDeps(confidential);
      const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params }, chain.deps);
      assert.equal(res.route, "safe");
      assert.equal(res.executionMode, undefined);
      const stored = attachZeroLeakLaunch(chain.store.get(res.delegationId)!.attach);
      assert.equal(stored.privacy, params.privacy ?? "normal");
      assert.equal(stored.touchesConfidentialPaths, params.attach !== undefined);
    }
  });
});

test("--privacy: an invalid value refuses invalid-arguments before any row or spawn", async () => {
  const { deps, store: s, spawnArgs } = delegateDeps(policyText());
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", caller, privacy: "secret" as never }, deps),
    (e: unknown) => (e as OrchestratorError).code === "invalid-arguments",
  );
  assert.equal(s.list().length, 0);
  assert.equal(spawnArgs.length, 0);
});

test("§33.0 п.3а runDelegate: a private task on public route without preflight is sandbox-unavailable, with it snapshot-sandbox", async () => {
  await withSandbox(null, async () => {
    const { deps, spawnArgs } = delegateDeps(policyText());
    await assert.rejects(
      runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps),
      (e: unknown) => {
        const err = e as OrchestratorError;
        assert.equal(err.code, "sandbox-unavailable");
        assert.equal(err.details?.projectId, "proj_m");
        return true;
      },
    );
    assert.equal(spawnArgs.length, 0);
  });
});

// ── dispatchToRoute / deferred row (§33.0 п.6) ───────────────────────

test("§33.0 п.9 dispatchToRoute: a stored strict row is refused before spawn and ends failed; a normal row launches in snapshot-sandbox", async () => {
  await withSandbox(true, async () => {
    for (const strict of [true, false]) {
      const built = delegateDeps(policyText());
      const s = built.store;
      const snap = presetSnapshotFrom("pub", preset)!;
      const row = s.insert({
        taskKey: "PLUG-1", coordinatorThreadId: "thr_c", level: "simple",
        route: "pub", preset: "pub", provider: "acp-opencode", projectId: "proj_m",
        attach: withZeroLeakLaunch(withPresetSnapshot(null, snap), { privacy: strict ? "strict" : "normal" }),
      });
      (built.deps as { policy: () => unknown }).policy = () => parsePolicy(policyText(), presets).policy;
      if (strict) {
        await assert.rejects(
          dispatchToRoute(row, { onDispatchFailure: "fail" }, built.deps),
          (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
        );
        assert.equal(built.spawnArgs.length, 0);
        assert.equal(s.get(row.id)!.status, "failed");
        assert.ok(s.findSetupError(s.get(row.id)!, "route-unavailable"));
      } else {
        const res = await dispatchToRoute(row, { onDispatchFailure: "fail" }, built.deps);
        assert.equal(res.status, "running");
        assert.equal((built.spawnArgs[0]!.pluginMetadata as { executionMode?: string }).executionMode, "snapshot-sandbox");
      }
    }
  });
});

test("§33.0 п.9 dispatchToRoute: a confidential touch detected under the CURRENT policy is refused", async () => {
  await withSandbox(true, async () => {
    const built = delegateDeps(policyText());
    const s = built.store;
    const row = s.insert({
      taskKey: "PLUG-1", coordinatorThreadId: "thr_c", level: "simple",
      route: "pub", preset: "pub", provider: "acp-opencode", projectId: "proj_m",
      attach: withPresetSnapshot(JSON.stringify({ paths: ["secrets/a.pem"], from: null }), presetSnapshotFrom("pub", preset)!),
    });
    (built.deps as { policy: () => unknown }).policy = () =>
      parsePolicy(policyText({ confidentialPaths: ["secrets/"] }), presets).policy;
    await assert.rejects(
      dispatchToRoute(row, { onDispatchFailure: "fail" }, built.deps),
      (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
    );
    assert.equal(built.spawnArgs.length, 0);
  });
});

// ── watchdog: deferred retry re-runs the gate (§33.0 п.6, п.9) ───────

for (const state of ["strict", "no-sandbox", "admitted"] as const) {
  test(`§33.0 п.9 watchdog: a queued public row is re-gated with its stored privacy (${state})`, async () => {
    await withSandbox(state === "no-sandbox" ? false : true, async () => {
      const policyT = JSON.stringify({
        version: 1,
        publicProjects: ["proj_bb"],
        levels: { simple: { chain: ["ra"] } },
        routes: { ra: { preset: "ra", provider: "p", trust: "public" } },
      });
      const { repo } = zlMakeRepo();
      const h = zlMakeDeps(repo, {
        policyText: policyT,
        projects: [{ id: "proj_bb", sources: [{ type: "local_path", path: repo, hostId: "host_test" }] }],
      });
      const row = h.store.insert({
        taskKey: "SYN-30", coordinatorThreadId: "thr_coord", level: "simple",
        route: "ra", preset: "ra", provider: "p", projectId: "proj_bb",
        attach: withZeroLeakLaunch(withPresetSnapshot(null, presetSnapshotFrom("ra", {
          providerId: "p", modelId: "m1", reasoningLevel: "medium",
          permissionMode: "auto", environmentKind: "project-default",
        })!), { privacy: state === "strict" ? "strict" : "normal" }),
      });
      h.store.setQueuedAt(row.id, Date.now());
      h.store.clearSetupError(row.id, "queue-waiting");
      const rowsBefore = h.store.list().length;
      h.deps.loadPolicy = async () => parsePolicy(policyT);
      h.deps.stepsDeps.policy = () => parsePolicy(policyT).policy;
      const stepsDeps = { ...h.deps.stepsDeps, store: h.store };
      const threads = h.deps.threads as unknown as WatchdogThreads;
      const wd = createWatchdog({
        ...h.deps,
        store: h.store,
        threads: {
          ...threads,
          stop: stepsDeps.threads.stop,
          update: stepsDeps.threads.update,
          queuedMessages: stepsDeps.threads.queuedMessages,
          list: stepsDeps.threads.list,
        },
        dispatch: (r, opts) => dispatchToRoute(r, opts ?? {}, stepsDeps),
        finalize: (r) => finishDispatchSteps(r, stepsDeps),
        retrySetup: (r) => retrySetupSteps(r, stepsDeps),
      });
      await wd.reconcile();
      await wd.reconcile();
      const resolved = h.store.get(row.id)!;
      if (state === "admitted") {
        assert.equal(h.spawnCalls.length, 1);
        assert.equal(resolved.status, "running");
        const meta = (h.spawnCalls[0] as { pluginMetadata?: { executionMode?: string } }).pluginMetadata;
        assert.equal(meta?.executionMode, "snapshot-sandbox");
      } else {
        assert.equal(h.spawnCalls.length, 0);
        assert.equal(resolved.status, "failed");
        const code = state === "strict" ? "route-unavailable" : "sandbox-unavailable";
        assert.ok(h.store.findSetupError(resolved, code), code);
        assert.equal(h.store.list().length, rowsBefore, "no new delegation rows");
      }
    });
  });
}

// ── helper: three paths (§33.0 п.6) ──────────────────────────────────

function helperDeps(policy: string, providers: Record<string, string>) {
  const s = store();
  const spawns: Record<string, unknown>[] = [];
  const deps = {
    store: s,
    threads: {
      spawn: async (args: Record<string, unknown>) => { spawns.push(args); return { id: `thr_h${spawns.length}` }; },
    },
    enqueue: async <T>(fn: () => Promise<T>) => fn(),
    loadPolicy: async () => parsePolicy(policy, presets),
    helpers: () => ({ maxActive: 3 }),
    callerFacts: async () => ({
      threadId: "thr_c",
      parentThreadId: null,
      originPluginId: "orchestrator",
      projectId: "proj_m",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (name: string) => ({
      providerId: providers[name] ?? "acp-opencode",
      ...(providers[name] === "acp-devin" ? { modelId: "swe-2-1-medium", reasoningLevel: "max" } : {}),
    }),
    t: T_RU,
  } as unknown as HelperDeps;
  s.setThreadRole("thr_c", "orchestrator", "hook");
  return { deps, store: s, spawns };
}

test("§33.0 п.9 helper: chain/--preset admitted public carries snapshot-sandbox; without a sandbox the chain falls to trusted and --preset refuses", async () => {
  const providers = { pub: "acp-opencode", safe: "acp-devin" };
  await withSandbox(true, async () => {
    for (const input of [{ level: "simple" }, { preset: "pub" }]) {
      const { deps, spawns } = helperDeps(policyText(), providers);
      const res = await runHelper({ prompt: "x", threadId: "thr_c", ...input }, deps);
      assert.equal(res.route, "pub");
      assert.equal(res.executionMode, "snapshot-sandbox");
      assert.equal((spawns[0]!.pluginMetadata as { executionMode?: string }).executionMode, "snapshot-sandbox");
    }
  });
  await withSandbox(false, async () => {
    const chain = helperDeps(policyText(), providers);
    const res = await runHelper({ prompt: "x", threadId: "thr_c", level: "simple" }, chain.deps);
    assert.equal(res.route, "safe");
    assert.equal(res.executionMode, undefined);
    const one = helperDeps(policyText(), providers);
    await assert.rejects(
      runHelper({ prompt: "x", threadId: "thr_c", preset: "pub" }, one.deps),
      (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
    );
    assert.equal(one.spawns.length, 0);
    assert.equal(one.store.listActiveHelpers().length, 0);
  });
});

test("§33.0 п.9 helper advanceChain: busy trusted then a public route without sandbox → sandbox-unavailable, not route-busy", async () => {
  const text = JSON.stringify({
    version: 1,
    levels: { simple: { chain: ["safe", "pub"] } },
    routes: {
      safe: { preset: "safe", provider: "acp-devin", maxActive: 1 },
      pub: { preset: "pub", provider: "acp-opencode" },
    },
  });
  await withSandbox(false, async () => {
    const { deps, store: s, spawns } = helperDeps(text, { pub: "acp-opencode", safe: "acp-devin" });
    const busy = s.insert({
      taskKey: "PLUG-9", coordinatorThreadId: "thr_x", level: "simple",
      route: "safe", preset: "safe", provider: "acp-devin", projectId: "proj_m",
    });
    s.setThreadInfo(busy.id, "thr_busy");
    s.setStatus(busy.id, "running");
    await assert.rejects(
      runHelper({ prompt: "x", threadId: "thr_c", level: "simple" }, deps),
      (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
    );
    assert.equal(spawns.length, 0);
  });
});

// ── release-audit (§33.0 п.6) ────────────────────────────────────────

test("§33.0 п.9 release: an admitted public auditor runs in snapshot-sandbox; without a sandbox 0 provider calls", async () => {
  const auditPolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_main"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "public" } },
  });
  await withSandbox(true, async () => {
    const h = zlMakeDeps(zlMakeRepo().repo, { policyText: auditPolicy });
    await runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps);
    assert.equal(h.spawnCalls.length, 1);
    const meta = (h.spawnCalls[0] as { pluginMetadata?: { executionMode?: string } }).pluginMetadata;
    assert.equal(meta?.executionMode, "snapshot-sandbox");
  });
  await withSandbox(false, async () => {
    const h = zlMakeDeps(zlMakeRepo().repo, { policyText: auditPolicy });
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD }, h.deps),
      (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
    );
    assert.equal(h.spawnCalls.length, 0);
  });
});

test("§33.0 п.9 release: untrusted operator metadata is sandbox-not-implemented even with a live sandbox", async () => {
  const auditPolicy = JSON.stringify({
    version: 1,
    publicProjects: ["proj_main"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "public" } },
  });
  await withSandbox(true, async () => {
    const h = zlMakeDeps(zlMakeRepo().repo, { policyText: auditPolicy });
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: ZL_COORD, noAdr: "operator reason" } as never, h.deps),
      (e: unknown) => {
        const err = e as OrchestratorError;
        assert.equal(err.code, "sandbox-not-implemented");
        assert.ok((err.details?.reasons as string[]).includes("untrusted-operator-metadata"));
        return true;
      },
    );
    assert.equal(h.spawnCalls.length, 0);
  });
});

// ── run-queue + enqueue: Б5 (Zero-Leak §5.2) ─────────────────────────

const ownerCtx = { threadId: "thr_coord", projectId: "proj_m", callerThreadId: "thr_coord" } as never;

function queueRepo(): string {
  const repo = join(makeTempDir("zl-queue-"), "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  return repo;
}

async function runQueueOnce(
  s: DelegationStore,
  policyStr: string,
  dispatched: unknown[],
  extra: { repoRoot?: string; cmd?: unknown } = {},
) {
  const load = parsePolicy(policyStr, presets);
  return runRunQueue({
    store: s,
    policy: load.policy,
    routePolicy: () => load,
    bbCli: cli(),
    workGraphMode: "strict",
    repoRoot: extra.repoRoot ?? queueRepo(),
    ...(extra.cmd ? { cmd: extra.cmd } : {}),
    t: T_RU,
    dispatchNode: async (...args: unknown[]) => { dispatched.push(args); },
  } as never);
}

test("Б5 run-queue: --privacy strict / confidential task files → blocked route-unavailable with a transition, 0 public dispatch", async () => {
  await withSandbox(true, async () => {
    const policyStr = JSON.stringify({
      version: 1,
      confidentialPaths: ["secrets/**"],
      levels: { simple: { chain: ["pub", "safe"] } },
      routes: {
        pub: { preset: "pub", provider: "acp-opencode" },
        safe: { preset: "safe", provider: "acp-devin" },
      },
    });
    for (const payload of [{ privacy: "strict" }, { attach_paths: ["secrets/keys/a.pem"] }]) {
      const s = store();
      // Every trusted route is out (held): no fallback onto public.
      s.hold("safe", Date.now() + 60_000, "quota: daily");
      s.insertTask({
        taskKey: "SYN-1", projectId: "proj_m", coordinatorThreadId: "thr_coord",
        route: "simple", level: "simple", confirmationMode: "auto",
        payload: JSON.stringify(payload),
      });
      const dispatched: unknown[] = [];
      await runQueueOnce(s, policyStr, dispatched);
      const task = s.getTask("SYN-1")!;
      assert.equal(task.status, "blocked");
      assert.equal(s.listTransitions("SYN-1").at(-1)?.reason, "route-unavailable");
      assert.equal(dispatched.length, 0);
    }
  });
});

test("§33.0 п.9 run-queue: a public-only level without sandbox is blocked sandbox-unavailable", async () => {
  await withSandbox(false, async () => {
    const policyStr = JSON.stringify({
      version: 1,
      levels: { simple: { chain: ["pub"] } },
      routes: { pub: { preset: "pub", provider: "acp-opencode" } },
    });
    const s = store();
    s.insertTask({
      taskKey: "SYN-2", projectId: "proj_m", coordinatorThreadId: "thr_coord",
      route: "simple", level: "simple", confirmationMode: "auto",
    });
    await runQueueOnce(s, policyStr, []);
    assert.equal(s.getTask("SYN-2")!.status, "blocked");
    assert.equal(s.listTransitions("SYN-2").at(-1)?.reason, "sandbox-unavailable");
  });
});

test("enqueue: --privacy is validated before any write and persisted in payload.privacy", async () => {
  const s = store();
  const makeDeps = (taskKey: string) => ({
    store: s,
    ctx: ownerCtx,
    workGraphMode: "strict" as const,
    confirmedProject: {
      status: "confirmed" as const,
      taskKey,
      projectId: "proj_m",
      attempts: 1,
      elapsedMs: 1,
    },
    repoRoot: process.cwd(),
    hasChecksCommands: true,
  });
  await assert.rejects(
    runEnqueue({ taskKey: "SYN-5", route: "research", privacy: "loud" }, makeDeps("SYN-5")),
    (e: unknown) => (e as OrchestratorError).code === "invalid-arguments",
  );
  assert.ok(!s.getTask("SYN-5"), "no queue row before validation passes");
  const res = await runEnqueue({ taskKey: "SYN-5", route: "research", privacy: "strict", attach: ["secrets/a.pem"] }, makeDeps("SYN-5"));
  const payload = JSON.parse(res.task.payload ?? "{}");
  assert.equal(payload.privacy, "strict");
  assert.deepEqual(payload.attach_paths, ["secrets/a.pem"]);
  const normal = await runEnqueue({ taskKey: "SYN-6", route: "research" }, makeDeps("SYN-6"));
  assert.equal(normal.task.payload ?? null, null);
});

// ── PLUG-460: the shipped `false` mode end-to-end (§33.0 п.4, п.9) ────

const publicProjectPolicy = (extra: Record<string, unknown> = {}) =>
  policyText({ publicProjects: ["proj_m"], ...extra });

test("§33.0 (false): a private project on a public route is sandbox-not-implemented with 0 provider calls", async () => {
  await withSandbox(true, async () => {
    for (const params of [{ route: "pub" }, { preset: "one" }]) {
      const { deps, store: s, spawnArgs } = delegateDeps(policyText());
      await assert.rejects(
        runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params }, deps),
        (e: unknown) => (e as OrchestratorError).code === "sandbox-not-implemented",
      );
      assert.equal(spawnArgs.length, 0);
      assert.equal(s.list().length, 0);
    }
  }, false);
});

test("§33.0 (false): publicProjects runs standard (no fake executionMode); a sandbox hold and a failing bwrap never block it", async () => {
  let probes = 0;
  setSandboxImplementedOverrideForTests(false);
  registerSandboxProber(async () => { probes++; return PROBE_FAIL; });
  try {
    for (const params of [{ route: "pub" }, {}]) {
      const { deps, store: s, spawnArgs } = delegateDeps(publicProjectPolicy());
      (deps as { policy: () => unknown }).policy = () => parsePolicy(publicProjectPolicy(), presets).policy;
      s.hold("pub", Date.now() + 60_000, `${SANDBOX_UNAVAILABLE_REASON_PREFIX} unprivileged userns restricted`, "sandbox");
      const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params }, deps);
      assert.equal(res.route, "pub");
      assert.equal(res.executionMode, undefined);
      assert.deepEqual(spawnArgs[0]!.pluginMetadata, { delegationId: res.delegationId });
      assert.equal(attachZeroLeakLaunch(s.get(res.delegationId)!.attach).executionMode, "standard");
    }
    assert.equal(probes, 0, "no bwrap run per dispatch while the sandbox is not implemented");
    // pickRoute: a quota hold still closes the route.
    const s = store();
    s.hold("pub", Date.now() + 60_000, "quota: daily");
    const held = s.heldGroups(Date.now(), "quota");
    const picked = pickRoute(parsePolicy(publicProjectPolicy(), presets).policy!, "simple", {
      heldGroups: held, zeroLeak: { projectId: "proj_m", sandboxImplementedOverride: false },
    });
    assert.equal(picked.name, "safe");
  } finally {
    registerSandboxProber(null);
    setSandboxImplementedOverrideForTests(undefined);
  }
});

test("§33.0 (false): helper on a publicProjects project runs standard; a private one falls to trusted", async () => {
  const providers = { pub: "acp-opencode", safe: "acp-devin" };
  await withSandbox(null, async () => {
    const open = helperDeps(publicProjectPolicy(), providers);
    const res = await runHelper({ prompt: "x", threadId: "thr_c", level: "simple" }, open.deps);
    assert.equal(res.route, "pub");
    assert.equal(res.executionMode, undefined);
    assert.deepEqual(open.spawns[0]!.pluginMetadata, { helperId: res.helperId });
    const priv = helperDeps(policyText(), providers);
    const fell = await runHelper({ prompt: "x", threadId: "thr_c", level: "simple" }, priv.deps);
    assert.equal(fell.route, "safe");
  }, false);
});

test("policy diagnostics: the bwrap preflight and sandbox-held routes are reported without blocking", async () => {
  const s = store();
  const policy = parsePolicy(policyText(), presets).policy!;
  registerSandboxProber(async () => PROBE_FAIL);
  try {
    const diag = await sandboxDiagnostics(s, policy, { live: true });
    assert.equal(diag.probe?.available, false);
    assert.deepEqual(diag.heldRoutes, ["pub"]);
  } finally {
    registerSandboxProber(null);
    recordSandboxProbe(null);
  }
});

// ── Б5: a confidential touch only through the task diff (§3.2 п.3) ────

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** A repo whose task branch commit touches `file` only. */
function diffRepo(file = "secrets/keys/a.pem"): { repo: string; head: string } {
  const repo = join(makeTempDir("zl-diff-"), "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  execFileSync("sh", ["-c", "mkdir -p src && echo base > src/app.ts"], { cwd: repo });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "checkout", "-q", "-b", "task");
  execFileSync("sh", ["-c", 'mkdir -p "$(dirname "$1")" && echo k > "$1"', "sh", file], { cwd: repo });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "task");
  return { repo, head: git(repo, "rev-parse", "HEAD") };
}

for (const implemented of [false, true]) {
  test(`Б5 (${implemented}): a confidential path touched ONLY by the task branch diff (no --attach) refuses public with 0 calls`, async () => {
    const { repo, head } = diffRepo();
    const confidential = policyText({ confidentialPaths: ["secrets/**"], publicProjects: ["proj_m"] });
    await withSandbox(true, async () => {
      const { deps, store: s, spawnArgs } = delegateDeps(confidential);
      Object.assign(deps as object, { cmd: createCmd(), repoRoot: repo });
      await assert.rejects(
        runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller, from: head }, deps),
        (e: unknown) => {
          const err = e as OrchestratorError;
          assert.equal(err.code, implemented ? "route-unavailable" : "sandbox-not-implemented");
          assert.ok((err.details?.reasons as string[]).includes("confidential-paths"));
          return true;
        },
      );
      assert.equal(spawnArgs.length, 0);
      assert.equal(s.list().length, 0);

      // run-queue: the same task branch through `payload.from` → blocked.
      const q = store();
      q.hold("safe", Date.now() + 60_000, "quota: daily");
      q.insertTask({
        taskKey: "SYN-7", projectId: "proj_m", coordinatorThreadId: "thr_coord",
        route: "simple", level: "simple", confirmationMode: "auto",
        payload: JSON.stringify({ from: head }),
      });
      const dispatched: unknown[] = [];
      await runQueueOnce(q, confidential, dispatched, { repoRoot: repo, cmd: createCmd() });
      assert.equal(q.getTask("SYN-7")!.status, "blocked");
      assert.equal(
        q.listTransitions("SYN-7").at(-1)?.reason,
        implemented ? "route-unavailable" : "sandbox-not-implemented",
      );
      assert.equal(dispatched.length, 0);
    }, implemented);
  });
}

test("Б5 (true) control: a task branch that touches no confidential path is admitted in snapshot-sandbox", async () => {
  const { repo, head } = diffRepo("src/other.ts");
  await withSandbox(true, async () => {
    const { deps, spawnArgs } = delegateDeps(policyText({ confidentialPaths: ["secrets/**"] }));
    Object.assign(deps as object, { cmd: createCmd(), repoRoot: repo });
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller, from: head }, deps);
    assert.equal(res.executionMode, "snapshot-sandbox");
    assert.equal(spawnArgs.length, 1);
  });
});

test("Б5 (true): an unreadable task diff with confidentialPaths set is a fail-closed touch", async () => {
  await withSandbox(true, async () => {
    const { deps, spawnArgs } = delegateDeps(policyText({ confidentialPaths: ["secrets/**"] }));
    Object.assign(deps as object, { cmd: createCmd(), repoRoot: join(makeTempDir("zl-norepo-"), "missing") });
    await assert.rejects(
      runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller, from: "a".repeat(40) }, deps),
      (e: unknown) => (e as OrchestratorError).code === "route-unavailable",
    );
    assert.equal(spawnArgs.length, 0);
  });
});

// ── Fresh final gate: the policy changes right before the spawn ────────

/** Dispatch with policy A; the policy flips to B at the last `tasks show`
 * before the spawn — i.e. between the early admission and the final
 * `preSpawnGate`. Returns the refusal and the spawn count. */
async function flipBeforeSpawn(
  policyA: string,
  policyB: string,
  params: Record<string, unknown>,
  extraDeps: Record<string, unknown> = {},
): Promise<{ error: unknown; spawns: number }> {
  // Dry run: how many `tasks show` calls precede the spawn.
  const dry = delegateDeps(policyA);
  Object.assign(dry.deps as object, extraDeps);
  (dry.deps as { policy: () => unknown }).policy = () => parsePolicy(policyA, presets).policy;
  let shows = 0;
  let showsAtSpawn = -1;
  const dryCli = (dry.deps as { bbCli: BbCli }).bbCli;
  (dry.deps as { bbCli: BbCli }).bbCli = {
    run: (args, o) => {
      if (args.join(" ").startsWith("tasks show")) shows++;
      return dryCli.run(args, o);
    },
  };
  const drySpawn = (dry.deps as { threads: { spawn: (a: Record<string, unknown>) => Promise<unknown> } }).threads.spawn;
  (dry.deps as { threads: { spawn: (a: Record<string, unknown>) => Promise<unknown> } }).threads.spawn = (a) => {
    showsAtSpawn = shows;
    return drySpawn(a);
  };
  await runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params } as never, dry.deps);
  assert.ok(showsAtSpawn > 0, "the dry run reaches the spawn");

  const live = delegateDeps(policyA);
  Object.assign(live.deps as object, extraDeps);
  let current = policyA;
  (live.deps as { policy: () => unknown }).policy = () => parsePolicy(current, presets).policy;
  let liveShows = 0;
  const liveCli = (live.deps as { bbCli: BbCli }).bbCli;
  (live.deps as { bbCli: BbCli }).bbCli = {
    run: (args, o) => {
      if (args.join(" ").startsWith("tasks show") && ++liveShows === showsAtSpawn) current = policyB;
      return liveCli.run(args, o);
    },
  };
  let error: unknown = null;
  await runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params } as never, live.deps)
    .catch((e: unknown) => { error = e; });
  return { error, spawns: live.spawnArgs.length };
}

test("Б5 (false): a policy change between the early admission and the final gate refuses with 0 provider calls", async () => {
  await withSandbox(null, async () => {
    const cases: [string, string, Record<string, unknown>][] = [
      // a confidential path is declared
      [publicProjectPolicy(), publicProjectPolicy({ confidentialPaths: ["secrets/**"] }), { route: "pub" }],
      // the project leaves publicProjects
      [publicProjectPolicy(), policyText(), { route: "pub" }],
      // a trusted route becomes public
      [policyText(), policyText({
        routes: {
          pub: { preset: "pub", provider: "acp-opencode" },
          safe: { preset: "safe", provider: "acp-devin", trust: "public" },
        },
      }), { route: "safe" }],
    ];
    for (const [a, b, params] of cases) {
      const { error, spawns } = await flipBeforeSpawn(a, b, params);
      assert.equal((error as OrchestratorError | null)?.code, "sandbox-not-implemented", JSON.stringify(params));
      assert.equal(spawns, 0);
    }
  }, false);
});

test("Б5 (true): a confidential path declared right before the spawn hits the --attach file → route-unavailable, 0 calls", async () => {
  await withSandbox(true, async () => {
    const { error, spawns } = await flipBeforeSpawn(
      policyText(),
      policyText({ confidentialPaths: ["secrets/**"] }),
      { route: "pub", attach: ["secrets/keys/a.pem"] },
    );
    assert.equal((error as OrchestratorError | null)?.code, "route-unavailable");
    assert.equal(spawns, 0);
  });
});

// ── Б5: an explicit base..head range is diffed exactly (§3.2 п.3) ──────

/** The task commit touching `secrets/keys/a.pem` is ALREADY merged into
 * `origin/main`: `merge-base origin/main <head>` is the head itself, so a
 * merge-base diff is empty while the declared `base..head` touches it. */
function mergedRangeRepo(file?: string): { repo: string; base: string; head: string } {
  const { repo, head } = diffRepo(file);
  git(repo, "update-ref", "refs/remotes/origin/main", head);
  assert.equal(git(repo, "diff", "--name-only", git(repo, "merge-base", "origin/main", head), head), "");
  return { repo, base: git(repo, "rev-parse", `${head}~1`), head };
}

for (const implemented of [false, true]) {
  const code = implemented ? "route-unavailable" : "sandbox-not-implemented";
  test(`Б5 (${implemented}): head already in origin/main, the explicit baseSha..headSha range touches a confidential path → ${code}, 0 calls`, async () => {
    const { repo, base: baseSha, head } = mergedRangeRepo();
    const confidential = publicProjectPolicy({ confidentialPaths: ["secrets/**"] });
    await withSandbox(true, async () => {
      const variants: Record<string, unknown>[] = [
        { route: "pub", from: head, baseSha, headSha: head },
        { route: "pub", kind: "spec_review", baseSha, headSha: head },
      ];
      for (const params of variants) {
        const { deps, store: s, spawnArgs } = delegateDeps(confidential);
        Object.assign(deps as object, { cmd: createCmd(), repoRoot: repo });
        await assert.rejects(
          runDelegate({ taskKey: "PLUG-1", level: "simple", caller, ...params } as never, deps),
          (e: unknown) => {
            const err = e as OrchestratorError;
            assert.equal(err.code, code, JSON.stringify(params));
            assert.ok((err.details?.reasons as string[]).includes("confidential-paths"));
            return true;
          },
        );
        assert.equal(spawnArgs.length, 0);
        assert.equal(s.list().length, 0);
      }
      if (implemented) {
        // Control: the same head WITHOUT the range — the merge-base diff is
        // empty, so only the explicit range above made the difference.
        const { deps, spawnArgs } = delegateDeps(confidential);
        Object.assign(deps as object, { cmd: createCmd(), repoRoot: repo });
        const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller, from: head }, deps);
        assert.equal(res.executionMode, "snapshot-sandbox");
        assert.equal(spawnArgs.length, 1);
      }
    }, implemented);
  });

}

// In `false` any confidentialPaths already refuses public at the early
// admission, so the final-gate re-diff is observable in `true` only.
test("Б5 (true): the final pre-spawn gate re-diffs the STORED range (also spec_review) under the current policy → route-unavailable, 0 calls", async () => {
  // A spec document of the range, already merged into origin/main.
  const file = "docs/specs/private-plan.md";
  const { repo, base: baseSha, head } = mergedRangeRepo(file);
  await withSandbox(true, async () => {
    for (const params of [
      { route: "pub", from: head, baseSha, headSha: head },
      { route: "pub", kind: "spec_review", baseSha, headSha: head },
    ]) {
      // A: a non-matching confidential list (the early range diff IS read
      // and admitted); B: the range's file becomes confidential right
      // before the spawn — only the stored exact range can see it.
      const { error, spawns } = await flipBeforeSpawn(
        policyText({ confidentialPaths: ["other/**"] }),
        policyText({ confidentialPaths: [file] }),
        params,
        { cmd: createCmd(), repoRoot: repo },
      );
      assert.equal((error as OrchestratorError | null)?.code, "route-unavailable", JSON.stringify(params));
      assert.equal(spawns, 0);
    }
  });
});

// ── Б4: the live probe is bound to the launch host (§3.2 п.1) ──────────

/** The plugin host is `host_1`; its bwrap works. Any other launch host
 * cannot be probed from here. */
function withHostBoundSandbox<T>(
  fn: (calls: { local: number }) => Promise<T>,
  onLocalProbe?: (target: SandboxProbeTarget) => void,
): Promise<T> {
  const calls = { local: 0 };
  setSandboxImplementedOverrideForTests(true);
  registerSandboxProber((target) =>
    probeSandboxForTarget(target, "host_1", async () => {
      calls.local++;
      onLocalProbe?.(target);
      return { available: true };
    }));
  return fn(calls).finally(() => {
    registerSandboxProber(null);
    recordSandboxProbe(null);
    setSandboxImplementedOverrideForTests(undefined);
  });
}

test("Б4 probeSandboxForTarget: no/own host → local probe; another or unresolved host → fail-closed without running bwrap", async () => {
  let runs = 0;
  const local = async (): Promise<SandboxProbeResult> => { runs++; return { available: true }; };
  assert.deepEqual(await probeSandboxForTarget({}, "host_1", local), { available: true });
  assert.deepEqual(await probeSandboxForTarget({ targetHostId: "host_1" }, "host_1", local), { available: true });
  assert.equal(runs, 2);
  for (const [target, localId] of [
    [{ targetHostId: "host_2" }, "host_1"],
    [{ targetHostId: "host_2" }, ""],
    [{ unresolved: true }, "host_1"],
  ] as const) {
    const res = await probeSandboxForTarget(target, localId, local);
    assert.equal(res.available, false);
    assert.equal(!res.available && res.code, "sandbox-unavailable");
    assert.ok(!res.available && res.reason.startsWith(SANDBOX_REMOTE_HOST_REASON_PREFIX), JSON.stringify(res));
  }
  assert.equal(runs, 2, "the local bwrap never stands in for another host");
});

test("Б4 runDelegate: a preset on the plugin host runs snapshot-sandbox; on another host sandbox-unavailable with 0 provider calls", async () => {
  for (const machineId of ["host_1", "host_2"]) {
    await withHostBoundSandbox(async () => {
      const { deps, store: s, spawnArgs } = delegateDeps(policyText());
      const inner = (deps as { bbCli: BbCli }).bbCli;
      (deps as { bbCli: BbCli }).bbCli = {
        run: async (args, o) => {
          if (args.join(" ").startsWith("tasks preset show") && args[3] === "pub") {
            return ok(JSON.stringify({ preset: { ...preset, environmentKind: "host", machineId } }));
          }
          return inner.run(args, o);
        },
      };
      if (machineId === "host_1") {
        const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps);
        assert.equal(res.executionMode, "snapshot-sandbox");
        assert.equal(spawnArgs.length, 1);
        assert.equal((spawnArgs[0]!.environment as { hostId?: string }).hostId, "host_1");
      } else {
        await assert.rejects(
          runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, deps),
          (e: unknown) => {
            const err = e as OrchestratorError;
            assert.equal(err.code, "sandbox-unavailable");
            return true;
          },
        );
        assert.equal(spawnArgs.length, 0, "0 provider calls on the unverifiable host");
        assert.equal(
          s.holds().filter((h) => h.scope === "sandbox").length, 0,
          "a remote-host refusal never holds the public routes of this host",
        );
      }
    });
  }
});

/** A `project-default` delegation whose launch host BB resolves from the
 * coordinator thread (`get`) or the project's sources (`project list`). */
function projectDefaultDeps(opts: {
  parent: (() => Promise<unknown>) | null;
  projects?: unknown;
}) {
  const made = delegateDeps(policyText());
  const d = made.deps as {
    bbCli: BbCli;
    threads: Record<string, unknown>;
    localHostId?: () => string;
  };
  const inner = d.bbCli;
  const reads = { get: 0, projects: 0 };
  d.bbCli = {
    run: async (args, o) => {
      if (args.join(" ") === "project list --json") {
        reads.projects++;
        return opts.projects === undefined
          ? { exitCode: 1, stdout: "", stderr: "boom" }
          : ok(JSON.stringify(opts.projects));
      }
      return inner.run(args, o);
    },
  };
  if (opts.parent) {
    const parent = opts.parent;
    d.threads.get = async () => {
      reads.get++;
      return parent();
    };
  } else {
    delete d.threads.get;
  }
  d.localHostId = () => "host_1";
  return { ...made, reads };
}

async function expectProjectDefaultRefused(made: ReturnType<typeof projectDefaultDeps>, calls: { local: number }) {
  await assert.rejects(
    runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, made.deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "sandbox-unavailable", err.message);
      return true;
    },
  );
  assert.equal(made.spawnArgs.length, 0, "0 provider calls");
  assert.equal(
    made.store.holds().filter((h) => h.scope === "sandbox").length, 0,
    "no route-wide sandbox hold for an unverifiable launch host",
  );
  assert.ok(calls.local >= 1, "only the early admission ran the local probe");
}

/** Б4: the pinned launch keeps BB's own managed git worktree. */
const PINNED_MANAGED_WORKTREE = {
  type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
};

test("Б4 runDelegate project-default (true): snapshot-sandbox spawns a managed worktree on the probed host", async () => {
  // (1) a same-project coordinator (git work tree) on the plugin host; (2) a
  // coordinator of another project → the project's sources, all on the
  // plugin host. Neither the coordinator copy nor the main checkout is
  // handed to the executor as an unmanaged workspace.
  const projects = [{ id: "proj_m", sources: [{ type: "local_path", path: checkoutDir(), isDefault: true, hostId: "host_1" }] }];
  const variants = [
    {
      parent: async () => ({
        id: "thr_c", projectId: "proj_m", environment: { hostId: "host_1", path: "/parent-copy", isGitRepo: true },
      }),
      projects,
    },
    {
      parent: async () => ({ id: "thr_c", projectId: "proj_other", environment: { hostId: "host_2" } }),
      projects,
    },
  ];
  for (const variant of variants) {
    await withHostBoundSandbox(async () => {
      const made = projectDefaultDeps(variant);
      const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, made.deps);
      assert.equal(res.executionMode, "snapshot-sandbox");
      assert.equal(made.spawnArgs.length, 1);
      assert.deepEqual(made.spawnArgs[0]!.environment, PINNED_MANAGED_WORKTREE);
      assert.ok(made.reads.get >= 1, "the coordinator thread was read before the probe");
    });
  }
});

test("Б4 runDelegate project-default (true): a source change after the probe cannot change the spawn host or workspace kind", async () => {
  const source = { type: "local_path", path: checkoutDir(), isDefault: true, hostId: "host_1" };
  let boundProbes = 0;
  await withHostBoundSandbox(async () => {
    const made = projectDefaultDeps({
      parent: async () => ({ id: "thr_c", projectId: "proj_other" }),
      projects: [{ id: "proj_m", sources: [source] }],
    });
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, made.deps);
    assert.equal(boundProbes, 1);
    assert.equal(source.hostId, "host_2");
    assert.equal(res.executionMode, "snapshot-sandbox");
    assert.equal(made.spawnArgs.length, 1);
    assert.deepEqual(made.spawnArgs[0]!.environment, PINNED_MANAGED_WORKTREE);
  }, (target) => {
    if (target.targetHostId === "host_1") {
      boundProbes++;
      Object.assign(source, { hostId: "host_2", path: "/remote-copy" });
    }
  });
});

test("Б4 runDelegate project-default (true): another launch host → sandbox-unavailable, 0 provider calls, 0 sandbox holds", async () => {
  const variants = [
    // the same-project coordinator runs on another machine
    {
      parent: async () => ({
        id: "thr_c", projectId: "proj_m", environment: { hostId: "host_2", path: "/remote-copy", isGitRepo: true },
      }),
      projects: [{ id: "proj_m", sources: [{ type: "local_path", path: checkoutDir(), isDefault: true, hostId: "host_2" }] }],
    },
    // a foreign-project coordinator; the project lives on another machine
    {
      parent: async () => ({ id: "thr_c", projectId: "proj_other", environment: { hostId: "host_1" } }),
      projects: [{ id: "proj_m", sources: [{ type: "local_path", path: checkoutDir(), isDefault: true, hostId: "host_2" }] }],
    },
  ];
  for (const variant of variants) {
    await withHostBoundSandbox(async (calls) => {
      const made = projectDefaultDeps(variant);
      await expectProjectDefaultRefused(made, calls);
    });
  }
});

test("Б4 runDelegate project-default (true): an unconfirmable launch host → sandbox-unavailable, 0 provider calls, 0 sandbox holds", async () => {
  const variants: Parameters<typeof projectDefaultDeps>[0][] = [
    // no way to read the coordinator thread
    { parent: null },
    // the coordinator read fails
    { parent: async () => { throw new Error("thread read failed"); } },
    // a same-project coordinator without an environment host
    { parent: async () => ({ id: "thr_c", projectId: "proj_m", environment: null }) },
    // a foreign-project coordinator and an unreadable project list
    { parent: async () => ({ id: "thr_c", projectId: "proj_other" }) },
    // sources on two hosts — BB's pick cannot be confirmed
    {
      parent: async () => ({ id: "thr_c", projectId: "proj_other" }),
      projects: [{
        id: "proj_m",
        sources: [
          { type: "local_path", path: "/r1", isDefault: true, hostId: "host_1" },
          { type: "local_path", path: "/r2", hostId: "host_2" },
        ],
      }],
    },
  ];
  for (const variant of variants) {
    await withHostBoundSandbox(async (calls) => {
      const made = projectDefaultDeps(variant);
      await expectProjectDefaultRefused(made, calls);
    });
  }
});

test("Б4 runDelegate project-default (true): a known local host with no resolvable workspace refuses before spawn", async () => {
  const variants = [
    { parent: async () => ({ projectId: "proj_m", environment: { hostId: "host_1" } }) },
    {
      parent: async () => ({ projectId: "proj_other" }),
      projects: [{ id: "proj_m", sources: [{ type: "local_path", hostId: "host_1" }] }],
    },
  ];
  for (const variant of variants) {
    await withHostBoundSandbox(async (calls) => {
      await expectProjectDefaultRefused(projectDefaultDeps(variant), calls);
    });
  }
});

test("Б4 runDelegate project-default (true): no confirmed git source on the probed host refuses before spawn", async () => {
  const source = (path: string, hostId = "host_1") =>
    [{ id: "proj_m", sources: [{ type: "local_path", path, isDefault: true, hostId }] }];
  const gitParent = async () => ({
    id: "thr_c", projectId: "proj_m", environment: { hostId: "host_1", path: "/parent-copy", isGitRepo: true },
  });
  const variants: Parameters<typeof projectDefaultDeps>[0][] = [
    // a same-project coordinator copy that is not a git repo (BB would reuse it)
    {
      parent: async () => ({
        id: "thr_c", projectId: "proj_m", environment: { hostId: "host_1", path: "/plain-copy", isGitRepo: false },
      }),
      projects: source(checkoutDir()),
    },
    // a same-project coordinator without the isGitRepo flag — unconfirmed
    {
      parent: async () => ({ id: "thr_c", projectId: "proj_m", environment: { hostId: "host_1", path: "/parent-copy" } }),
      projects: source(checkoutDir()),
    },
    // a git coordinator on host_1, but the project source lives on another host
    { parent: gitParent, projects: source(checkoutDir(), "host_2") },
    // a git coordinator and an unreadable project list
    { parent: gitParent },
    // the project source on the probed host is not a git checkout
    { parent: async () => ({ id: "thr_c", projectId: "proj_other" }), projects: source(checkoutDir(false)) },
    // the project source path does not exist on the probed host
    { parent: async () => ({ id: "thr_c", projectId: "proj_other" }), projects: source(join(checkoutDir(false), "missing")) },
  ];
  for (const variant of variants) {
    await withHostBoundSandbox(async (calls) => {
      await expectProjectDefaultRefused(projectDefaultDeps(variant), calls);
    });
  }
});

test("Б4 runDelegate project-default (false): the transitional mode resolves no launch host and is unaffected", async () => {
  setSandboxImplementedOverrideForTests(false);
  try {
    const made = projectDefaultDeps({ parent: async () => ({ id: "thr_c", projectId: "proj_m", environment: { hostId: "host_2" } }) });
    (made.deps as { loadPolicy: () => Promise<unknown> }).loadPolicy =
      async () => parsePolicy(policyText({ publicProjects: ["proj_m"] }), presets);
    const res = await runDelegate({ taskKey: "PLUG-1", level: "simple", route: "pub", caller }, made.deps);
    assert.equal(res.executionMode ?? "standard", "standard");
    assert.equal(made.spawnArgs.length, 1);
    assert.deepEqual(made.spawnArgs[0]!.environment, { type: "project-default" });
    assert.equal(made.reads.projects, 0, "no project list read for the launch host in the false mode");
  } finally {
    setSandboxImplementedOverrideForTests(undefined);
  }
});

test("Б4 helper: the caller environment on the plugin host runs snapshot-sandbox; on another (or unreadable) host sandbox-unavailable with 0 provider calls", async () => {
  const providers = { pub: "acp-opencode", safe: "acp-devin" };
  for (const host of ["host_1", "host_2", null] as const) {
    await withHostBoundSandbox(async () => {
      const { deps, spawns, store: s } = helperDeps(policyText(), providers);
      const seen: string[] = [];
      (deps as { environmentHostId?: (id: string) => Promise<string | null> }).environmentHostId =
        async (environmentId) => { seen.push(environmentId); return host; };
      if (host === "host_1") {
        const res = await runHelper({ prompt: "x", threadId: "thr_c", preset: "pub" }, deps);
        assert.equal(res.executionMode, "snapshot-sandbox");
        assert.equal(spawns.length, 1);
      } else {
        await assert.rejects(
          runHelper({ prompt: "x", threadId: "thr_c", preset: "pub" }, deps),
          (e: unknown) => (e as OrchestratorError).code === "sandbox-unavailable",
        );
        assert.equal(spawns.length, 0, "0 provider calls on the unverifiable host");
        assert.equal(s.listActiveHelpers().length, 0);
      }
      assert.deepEqual([...new Set(seen)], ["env_1"], "the reused environment's host is the probe target");
    });
  }
});

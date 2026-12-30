import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  RESCUE_NO_SNAPSHOT_HOLD_MS,
  RESCUE_SNAPSHOT_HOLD_MS,
  evaluateRescueProtection,
  probeRescueRef,
  probeRescueRefs,
  rescueHold,
  type RescueHoldRow,
} from "../src/rescue-protection.js";
import { DelegationStore, JanitorStore } from "../src/store.js";
import { makeTempDir } from "./helpers/temp.js";

const DAY_MS = 86_400_000;
const BASE_NOW = 1_800_000_000_000;

const POLICY_TEXT = JSON.stringify({
  version: 1,
  levels: { simple: { chain: ["s"] } },
  routes: { s: { preset: "s", provider: "p" } },
});

const stubBbCli: BbCli = {
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo(prefix = "plug629-repo-"): { dir: string; headSha: string } {
  const dir = makeTempDir(prefix);
  gitSync(dir, ["init", "-q"]);
  gitSync(dir, ["config", "user.email", "demo@example.test"]);
  gitSync(dir, ["config", "user.name", "Demo"]);
  writeFileSync(join(dir, "file.txt"), "hello\n");
  gitSync(dir, ["add", "file.txt"]);
  gitSync(dir, ["commit", "-q", "-m", "init"]);
  const headSha = gitSync(dir, ["rev-parse", "HEAD"]);
  return { dir, headSha };
}

function supportsShowRefExists(): boolean {
  const dir = makeTempDir("plug629-git-check-");
  try {
    gitSync(dir, ["init", "-q"]);
    try {
      execFileSync("git", ["-C", dir, "show-ref", "--exists", "refs/orchestrator/check"], {
        stdio: "ignore",
      });
      return true;
    } catch (e: unknown) {
      const status = (e as { status?: number })?.status;
      return status === 2;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HAS_SHOW_REF_EXISTS = supportsShowRefExists();

async function withNoThreadEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    return await fn();
  } finally {
    if (prev !== undefined) process.env.BB_THREAD_ID = prev;
  }
}

// ── §54.6 п.1 / R1–R5: pure rules in rescueHold ─────────────────────────────

test("R1–R5: rescueHold rules A, B, C, strict boundaries, and unknown created_at", () => {
  assert.equal(RESCUE_NO_SNAPSHOT_HOLD_MS, 7 * DAY_MS);
  assert.equal(RESCUE_SNAPSHOT_HOLD_MS, 14 * DAY_MS);

  const row = (overrides: Partial<RescueHoldRow>): RescueHoldRow => ({
    ref: null,
    notified: 0,
    error: null,
    created_at: BASE_NOW - DAY_MS,
    acked_at: null,
    ...overrides,
  });

  // R1: ref IS NULL — 7d - 1ms holds, 7d exact holds, 7d + 1ms releases
  assert.deepEqual(
    rescueHold(row({ created_at: BASE_NOW - (7 * DAY_MS - 1) }), BASE_NOW, "none"),
    { protects: true, releasedBy: null, ageMs: 7 * DAY_MS - 1 },
  );
  assert.deepEqual(
    rescueHold(row({ created_at: BASE_NOW - 7 * DAY_MS }), BASE_NOW, "none"),
    { protects: true, releasedBy: null, ageMs: 7 * DAY_MS },
  );
  assert.deepEqual(
    rescueHold(row({ created_at: BASE_NOW - (7 * DAY_MS + 1) }), BASE_NOW, "none"),
    { protects: false, releasedBy: "no-snapshot-expired", ageMs: 7 * DAY_MS + 1 },
  );

  // R2: ref IS NULL with error = 'coordinator-detached', 8 days -> Rule A
  assert.deepEqual(
    rescueHold(
      row({ ref: null, error: "coordinator-detached", created_at: BASE_NOW - 8 * DAY_MS }),
      BASE_NOW,
      "none",
    ),
    { protects: false, releasedBy: "no-snapshot-expired", ageMs: 8 * DAY_MS },
  );

  // R3: ref IS NOT NULL, error null or coordinator-detached — 14d - 1ms / 14d hold, 14d + 1ms releases
  for (const err of [null, "coordinator-detached"] as const) {
    const baseSnap = { ref: "refs/orchestrator/rescue/t-rescue-1", error: err };
    assert.deepEqual(
      rescueHold(row({ ...baseSnap, created_at: BASE_NOW - (14 * DAY_MS - 1) }), BASE_NOW, "present"),
      { protects: true, releasedBy: null, ageMs: 14 * DAY_MS - 1 },
    );
    assert.deepEqual(
      rescueHold(row({ ...baseSnap, created_at: BASE_NOW - 14 * DAY_MS }), BASE_NOW, "present"),
      { protects: true, releasedBy: null, ageMs: 14 * DAY_MS },
    );
    assert.deepEqual(
      rescueHold(row({ ...baseSnap, created_at: BASE_NOW - (14 * DAY_MS + 1) }), BASE_NOW, "present"),
      { protects: false, releasedBy: "snapshot-expired", ageMs: 14 * DAY_MS + 1 },
    );
  }

  // R4: ref IS NOT NULL, other error, 30 days -> still holds unless ref-missing
  const otherErrRow = row({
    ref: "refs/orchestrator/rescue/t-rescue-1",
    error: "send-failed",
    created_at: BASE_NOW - 30 * DAY_MS,
  });
  assert.deepEqual(rescueHold(otherErrRow, BASE_NOW, "present"), {
    protects: true,
    releasedBy: null,
    ageMs: 30 * DAY_MS,
  });
  assert.deepEqual(rescueHold(otherErrRow, BASE_NOW, "unknown"), {
    protects: true,
    releasedBy: null,
    ageMs: 30 * DAY_MS,
  });
  assert.deepEqual(rescueHold(otherErrRow, BASE_NOW, "missing"), {
    protects: false,
    releasedBy: "ref-missing",
    ageMs: 30 * DAY_MS,
  });

  // R5: future, zero, negative, non-finite created_at -> ageMs null, rules A & B never fire
  for (const badTs of [BASE_NOW + 1, BASE_NOW + DAY_MS, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      rescueHold(row({ ref: null, created_at: badTs }), BASE_NOW, "none"),
      { protects: true, releasedBy: null, ageMs: null },
    );
    assert.deepEqual(
      rescueHold(
        row({ ref: "refs/orchestrator/rescue/t-rescue-1", created_at: badTs }),
        BASE_NOW,
        "unknown",
      ),
      { protects: true, releasedBy: null, ageMs: null },
    );
  }

  // notified !== 0 distinguishes delivered/silent ("notified") vs manual ("acked")
  assert.deepEqual(
    rescueHold(row({ notified: 1, acked_at: null }), BASE_NOW, "none"),
    { protects: false, releasedBy: "notified", ageMs: DAY_MS },
  );
  assert.deepEqual(
    rescueHold(row({ notified: 1, acked_at: BASE_NOW - 100 }), BASE_NOW, "none"),
    { protects: false, releasedBy: "acked", ageMs: DAY_MS },
  );
});

// ── §54.6 п.2 / R6–R9: real git probeRescueRef ──────────────────────────────

test("R6–R9: probeRescueRef with real git — present, missing, corrupt, unreadable, missing-object, no-dir, non-repo, foreign parent", async () => {
  const realCmd = createCmd();
  const ref = "refs/orchestrator/rescue/t-rescue-1";
  const { dir: repo, headSha } = initTempRepo();
  const nonRepo = makeTempDir("plug629-nonrepo-");
  const outer = initTempRepo("plug629-outer-");
  const symlinkParent = makeTempDir("plug629-symlink-");
  const symlinkRepo = join(symlinkParent, "repo-link");
  symlinkSync(repo, symlinkRepo);

  try {
    // 1. Present ref
    gitSync(repo, ["update-ref", ref, headSha]);
    assert.equal(await probeRescueRef(realCmd, repo, ref), "present");
    // Symlink to repo root resolves to same realpath
    assert.equal(await probeRescueRef(realCmd, symlinkRepo, ref), "present");

    // 2. Invalid prefix or empty repo_root -> unknown (R7)
    assert.equal(await probeRescueRef(realCmd, null, ref), "unknown");
    assert.equal(await probeRescueRef(realCmd, "", ref), "unknown");
    assert.equal(await probeRescueRef(realCmd, repo, "refs/heads/main"), "unknown");

    // 3. Missing directory / non-repository -> unknown (R7)
    assert.equal(await probeRescueRef(realCmd, join(nonRepo, "does-not-exist"), ref), "unknown");
    assert.equal(await probeRescueRef(realCmd, nonRepo, ref), "unknown");

    // 4. R8: .git deleted inside an enclosing foreign git repository -> unknown
    const inner = join(outer.dir, "inner");
    mkdirSync(inner);
    gitSync(inner, ["init", "-q"]);
    rmSync(join(inner, ".git"), { recursive: true, force: true });
    assert.equal(await probeRescueRef(realCmd, inner, ref), "unknown");

    // 5. R9: ref points to missing object -> unknown (holds)
    const refFile = join(repo, ".git", ...ref.split("/"));
    writeFileSync(refFile, `${"1".repeat(40)}\n`);
    assert.equal(await probeRescueRef(realCmd, repo, ref), "unknown");

    // 6. R9: corrupt ref file -> unknown (holds)
    writeFileSync(refFile, "not-a-valid-sha\n");
    assert.equal(await probeRescueRef(realCmd, repo, ref), "unknown");

    // 7. R9: unreadable refs directory (skip only when running as root)
    writeFileSync(refFile, `${headSha}\n`);
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const refsDir = join(repo, ".git", "refs", "orchestrator");
      chmodSync(refsDir, 0o000);
      try {
        assert.equal(await probeRescueRef(realCmd, repo, ref), "unknown");
      } finally {
        chmodSync(refsDir, 0o755);
      }
    }

    // 8. R6: ref deleted in valid repo -> missing (only on git with show-ref --exists)
    gitSync(repo, ["update-ref", "-d", ref]);
    if (HAS_SHOW_REF_EXISTS) {
      assert.equal(await probeRescueRef(realCmd, repo, ref), "missing");
      assert.equal(await probeRescueRef(realCmd, symlinkRepo, ref), "missing");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonRepo, { recursive: true, force: true });
    rmSync(outer.dir, { recursive: true, force: true });
    rmSync(symlinkParent, { recursive: true, force: true });
  }
});

// ── §54.6 п.3 / R3, R10–R11: fake CmdRunner edge cases ──────────────────────

test("R3, R10, R11: fake CmdRunner — timedOut/signal/spawnError/127/128/129, budget exhaustion, Rule B skips git, dedupe pairs", async () => {
  const ref = "refs/orchestrator/rescue/t-rescue-1";
  const repo = "/repo/demo";
  const idRealpath = async (p: string) => p;

  const makeRunner = (step3: Partial<{ exitCode: number; timedOut: boolean; signal: NodeJS.Signals; spawnError: string }>, step4?: Partial<{ exitCode: number; timedOut: boolean; signal: NodeJS.Signals; spawnError: string }>): CmdRunner => ({
    run: async (_f, args) => {
      if (args.includes("--git-common-dir")) {
        return { exitCode: 0, stdout: `${repo}/.git\n`, stderr: "" };
      }
      if (args.includes("--verify")) {
        return { exitCode: 1, stdout: "", stderr: "", ...step3 };
      }
      if (args.includes("--exists")) {
        return { exitCode: 2, stdout: "", stderr: "", ...step4 };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  });

  // Sanity: clean exit 1 on --verify and exit 2 on --exists -> missing
  assert.equal(
    await probeRescueRef(makeRunner({ exitCode: 1 }, { exitCode: 2 }), repo, ref, { realpath: idRealpath }),
    "missing",
  );

  // R10: exitCode 1 with timedOut / signal / spawnError -> unknown
  for (const fault of [
    { exitCode: 1, timedOut: true },
    { exitCode: 1, signal: "SIGKILL" as NodeJS.Signals },
    { exitCode: 1, spawnError: "EACCES" },
    { exitCode: 127 },
    { exitCode: 128 },
  ]) {
    assert.equal(
      await probeRescueRef(makeRunner(fault, { exitCode: 2 }), repo, ref, { realpath: idRealpath }),
      "unknown",
    );
    assert.equal(
      await probeRescueRef(makeRunner({ exitCode: 1 }, fault), repo, ref, { realpath: idRealpath }),
      "unknown",
    );
  }

  // R11: git < 2.43 returns 129 on --exists -> unknown; Rules A & B still release
  assert.equal(
    await probeRescueRef(makeRunner({ exitCode: 1 }, { exitCode: 129 }), repo, ref, { realpath: idRealpath }),
    "unknown",
  );

  // R10: 10s total budget exhaustion -> remaining items return unknown without calling git
  let clock = BASE_NOW;
  let calls = 0;
  const slowCmd: CmdRunner = {
    run: async (_f, args) => {
      calls++;
      clock += 6_000;
      if (args.includes("--git-common-dir")) {
        return { exitCode: 0, stdout: `${repo}/.git\n`, stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  };
  const batch = await probeRescueRefs(
    slowCmd,
    [
      { repoRoot: repo, ref: "refs/orchestrator/rescue/t-rescue-1" },
      { repoRoot: repo, ref: "refs/orchestrator/rescue/t-rescue-2" },
    ],
    { now: () => clock, budgetMs: 10_000, concurrency: 1, realpath: idRealpath },
  );
  assert.equal(batch.get(JSON.stringify([repo, "refs/orchestrator/rescue/t-rescue-1"])), "unknown");
  assert.equal(batch.get(JSON.stringify([repo, "refs/orchestrator/rescue/t-rescue-2"])), "unknown");
  // First item spends 6s on rev-parse and 6s on --verify (12s > 10s), so --exists and item #2 never run
  assert.equal(calls, 2);

  // R3 & §54.6 п.3: Rule B skips git completely; duplicate (repo_root, ref) probed once
  let probeCalls = 0;
  const countingCmd: CmdRunner = {
    run: async (_f, args) => {
      probeCalls++;
      if (args.includes("--git-common-dir")) {
        return { exitCode: 0, stdout: `${repo}/.git\n`, stderr: "" };
      }
      if (args.includes("--verify")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 2, stdout: "", stderr: "" };
    },
  };
  const res = await evaluateRescueProtection(
    () => [
      // Released by Rule B (>14d, error null) -> git must NOT be called
      {
        id: 1,
        thread_id: "t-rescue-expired",
        ref: "refs/orchestrator/rescue/t-rescue-expired",
        repo_root: repo,
        reason: "заархивирован",
        notified: 0,
        error: null,
        created_at: BASE_NOW - 15 * DAY_MS,
        acked_at: null,
      },
      // Two rows sharing the exact same (repo_root, ref) -> probed only once (2 git calls: rev-parse + show-ref --verify)
      {
        id: 2,
        thread_id: "t-rescue-dup-a",
        ref,
        repo_root: repo,
        reason: "заархивирован",
        notified: 0,
        error: null,
        created_at: BASE_NOW - DAY_MS,
        acked_at: null,
      },
      {
        id: 3,
        thread_id: "t-rescue-dup-b",
        ref,
        repo_root: repo,
        reason: "заархивирован",
        notified: 0,
        error: null,
        created_at: BASE_NOW - 2 * DAY_MS,
        acked_at: null,
      },
    ],
    countingCmd,
    { now: () => BASE_NOW, realpath: idRealpath },
  );
  assert.equal(probeCalls, 2, "only rev-parse + show-ref --verify once for deduplicated pair, 0 for Rule B");
  assert.deepEqual(res.undeliveredRescueThreadIds.sort(), ["t-rescue-dup-a", "t-rescue-dup-b"]);
  assert.deepEqual(res.undeliveredRescueRecordedAtMs, {
    "t-rescue-dup-a": BASE_NOW - DAY_MS,
    "t-rescue-dup-b": BASE_NOW - 2 * DAY_MS,
  });
});

// ── §54.6 п.4 / R12–R16: housekeepingProtection RPC ─────────────────────────

test("R12–R16: housekeepingProtection RPC — filtering, recordedAtMs max/old/0/future, double-read race, housekeeping schema", async () => {
  const { dir: repo, headSha } = initTempRepo();
  const presentRef = "refs/orchestrator/rescue/t-present";
  const missingRef = "refs/orchestrator/rescue/t-missing";
  gitSync(repo, ["update-ref", presentRef, headSha]);

  let currentNow = BASE_NOW;
  let onFirstGitProbe: (() => void) | null = null;
  const realCmd = createCmd();
  const hookedCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (onFirstGitProbe && args.includes("--verify")) {
        const cb = onFirstGitProbe;
        onFirstGitProbe = null;
        cb();
      }
      return realCmd.run(file, args, opts);
    },
  };

  try {
    const host = createFakePluginHost({
      pluginId: "orchestrator",
      dataDir: makeTempDir("plug629-rpc-"),
      settings: { policy: POLICY_TEXT },
    });
    await createPlugin(host.bb, { bbCli: stubBbCli, cmd: hookedCmd, now: () => currentNow });
    const jStore = new JanitorStore(host.bb.storage.database());

    // R14: empty -> [] and {}
    const emptyRes = (await host.harness.callRpc("housekeepingProtection", {})) as Record<string, unknown>;
    assert.deepEqual(emptyRes, {
      undeliveredRescueThreadIds: [],
      undeliveredRescueRecordedAtMs: {},
      janitorConfigured: true,
      janitorEnabled: false,
      janitorExcludedProjectIds: [],
    });

    // R12: two rows for t-mixed — older holds (present), newer released by Rule C (missing)
    jStore.addRescue(
      { threadId: "t-mixed", ref: presentRef, repoRoot: repo, reason: "заархивирован", notified: false },
      BASE_NOW - 5 * DAY_MS,
    );
    jStore.addRescue(
      { threadId: "t-mixed", ref: missingRef, repoRoot: repo, reason: "заархивирован", notified: false },
      BASE_NOW - DAY_MS,
    );

    // R13: two holding rows for t-two-hold -> takes newer created_at
    jStore.addRescue(
      { threadId: "t-two-hold", ref: null, repoRoot: repo, reason: "заархивирован", notified: false },
      BASE_NOW - 4 * DAY_MS,
    );
    jStore.addRescue(
      { threadId: "t-two-hold", ref: null, repoRoot: repo, reason: "заархивирован", notified: false },
      BASE_NOW - 2 * DAY_MS,
    );

    // Zero/negative created_at -> recordedAtMs = 0; future created_at -> kept as-is
    jStore.addRescue(
      { threadId: "t-zero", ref: null, repoRoot: repo, reason: "заархивирован", notified: false },
      0,
    );
    jStore.addRescue(
      { threadId: "t-future", ref: null, repoRoot: repo, reason: "заархивирован", notified: false },
      BASE_NOW + 60_000,
    );

    // Expired no-snapshot -> released, absent from both fields
    jStore.addRescue(
      { threadId: "t-exp-a", ref: null, repoRoot: repo, reason: "удалён", notified: false },
      BASE_NOW - 8 * DAY_MS,
    );

    const fullRes = (await host.harness.callRpc("housekeepingProtection", {})) as {
      undeliveredRescueThreadIds: string[];
      undeliveredRescueRecordedAtMs: Record<string, number>;
      janitorConfigured: boolean;
      janitorEnabled: boolean;
      janitorExcludedProjectIds: string[];
    };

    // R14: exact key match
    assert.deepEqual(
      Object.keys(fullRes.undeliveredRescueRecordedAtMs).sort(),
      [...fullRes.undeliveredRescueThreadIds].sort(),
    );
    assert.deepEqual(fullRes.undeliveredRescueThreadIds.sort(), [
      "t-future",
      "t-mixed",
      "t-two-hold",
      "t-zero",
    ]);
    if (HAS_SHOW_REF_EXISTS) {
      // R12: older holding row wins because newer was released by Rule C
      assert.equal(fullRes.undeliveredRescueRecordedAtMs["t-mixed"], BASE_NOW - 5 * DAY_MS);
    }
    // R13: newer holding row wins
    assert.equal(fullRes.undeliveredRescueRecordedAtMs["t-two-hold"], BASE_NOW - 2 * DAY_MS);
    assert.equal(fullRes.undeliveredRescueRecordedAtMs["t-zero"], 0);
    assert.equal(fullRes.undeliveredRescueRecordedAtMs["t-future"], BASE_NOW + 60_000);

    // Pre-existing threadIds filter
    const filteredRes = (await host.harness.callRpc("housekeepingProtection", {
      threadIds: ["t-two-hold", "t-exp-a"],
    })) as typeof fullRes;
    assert.deepEqual(filteredRes.undeliveredRescueThreadIds, ["t-two-hold"]);
    assert.deepEqual(filteredRes.undeliveredRescueRecordedAtMs, {
      "t-two-hold": BASE_NOW - 2 * DAY_MS,
    });

    // R16: matches current housekeeping schemas and leaks no internal fields
    const housekeepingRescueOutputSchema = z
      .object({ undeliveredRescueThreadIds: z.array(z.string()) })
      .passthrough();
    const housekeepingBoundaryOutputSchema = z
      .object({
        janitorConfigured: z.boolean().optional(),
        janitorEnabled: z.boolean().optional(),
        janitorExcludedProjectIds: z.array(z.string()).optional(),
      })
      .passthrough();
    assert.deepEqual(
      housekeepingRescueOutputSchema.parse(fullRes).undeliveredRescueThreadIds.sort(),
      ["t-future", "t-mixed", "t-two-hold", "t-zero"],
    );
    assert.equal(housekeepingBoundaryOutputSchema.parse(fullRes).janitorEnabled, false);
    assert.deepEqual(Object.keys(fullRes).sort(), [
      "janitorConfigured",
      "janitorEnabled",
      "janitorExcludedProjectIds",
      "undeliveredRescueRecordedAtMs",
      "undeliveredRescueThreadIds",
    ]);

    // R15: during async git probe, a new rescue appears (must hold) and a read row gets acked (must NOT hold)
    const twoHoldIds = jStore.rescuesByThread("t-two-hold").map((r) => r.id);
    onFirstGitProbe = () => {
      jStore.ackRescuesByIds(twoHoldIds, currentNow);
      jStore.addRescue(
        {
          threadId: "t-arrived-mid-probe",
          ref: missingRef,
          repoRoot: repo,
          reason: "заархивирован",
          notified: false,
        },
        currentNow,
      );
    };
    const raceRes = (await host.harness.callRpc("housekeepingProtection", {})) as typeof fullRes;
    assert.ok(!raceRes.undeliveredRescueThreadIds.includes("t-two-hold"), "acked mid-probe must not hold");
    assert.ok(
      raceRes.undeliveredRescueThreadIds.includes("t-arrived-mid-probe"),
      "inserted mid-probe must hold even if sharing a previously-missing ref",
    );
    assert.equal(raceRes.undeliveredRescueRecordedAtMs["t-arrived-mid-probe"], currentNow);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── §54.6 п.5 / R17–R24: CLI `janitor rescues` ──────────────────────────────

test("R17–R24: CLI janitor rescues — view, --pending, --ack, --ack-stale, concurrency, auth, invalid-arguments", async () => {
  await withNoThreadEnv(async () => {
    const { dir: repo, headSha } = initTempRepo();
    const presentRef = "refs/orchestrator/rescue/t-fresh";
    const expiredSnapRef = "refs/orchestrator/rescue/t-exp-b";
    const missingRef = "refs/orchestrator/rescue/t-missing";
    gitSync(repo, ["update-ref", presentRef, headSha]);
    gitSync(repo, ["update-ref", expiredSnapRef, headSha]);

    let currentNow = BASE_NOW;
    let onProbeHook: (() => void) | null = null;
    const realCmd = createCmd();
    const hookedCmd: CmdRunner = {
      run: async (file, args, opts) => {
        if (onProbeHook && args.includes("--verify")) {
          const cb = onProbeHook;
          onProbeHook = null;
          cb();
        }
        return realCmd.run(file, args, opts);
      },
    };

    try {
      const host = createFakePluginHost({
        pluginId: "orchestrator",
        dataDir: makeTempDir("plug629-cli-"),
        settings: {
          language: "ru",
          policy: POLICY_TEXT,
          janitor: JSON.stringify({ enabled: false }),
        },
        sdk: {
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
        },
      });
      await createPlugin(host.bb, { bbCli: stubBbCli, cmd: hookedCmd, now: () => currentNow });
      const db = host.bb.storage.database();
      const store = new DelegationStore(db);
      const jStore = new JanitorStore(db);

      // Seed rows covering A, B, C, fresh, unknown, and already delivered
      jStore.addRescue(
        { threadId: "t-delivered", ref: presentRef, repoRoot: repo, reason: "заархивирован", notified: true },
        BASE_NOW - 1000,
      );
      jStore.addRescue(
        { threadId: "t-exp-a", ref: null, repoRoot: repo, reason: "удалён", notified: false, error: "stash failed" },
        BASE_NOW - 8 * DAY_MS,
      );
      jStore.addRescue(
        { threadId: "t-exp-b", ref: expiredSnapRef, repoRoot: repo, reason: "заархивирован", notified: false, error: "coordinator-detached" },
        BASE_NOW - 15 * DAY_MS,
      );
      jStore.addRescue(
        { threadId: "t-missing", ref: missingRef, repoRoot: repo, reason: "заархивирован", notified: false },
        BASE_NOW - DAY_MS,
      );
      jStore.addRescue(
        { threadId: "t-fresh", ref: presentRef, repoRoot: repo, reason: "заархивирован", notified: false },
        BASE_NOW - DAY_MS,
      );
      jStore.addRescue(
        { threadId: "t-unknown", ref: "refs/orchestrator/rescue/t-unknown", repoRoot: "/repo/demo-missing", reason: "заархивирован", notified: false },
        BASE_NOW - DAY_MS,
      );

      // R17: view all & --pending work even when janitor is disabled
      const allRes = await host.harness.runCli(["janitor", "rescues", "--json"]);
      assert.equal(allRes.exitCode, 0);
      const allBody = JSON.parse(allRes.stdout) as {
        ok: boolean;
        rescues: Array<{
          id: number;
          threadId: string;
          ref: string | null;
          repoRoot: string | null;
          reason: string;
          error: string | null;
          createdAt: number;
          ageMs: number | null;
          notified: boolean;
          ackedAt: number | null;
          refState: string;
          protects: boolean;
          releasedBy: string | null;
        }>;
      };
      assert.equal(allBody.ok, true);
      assert.equal(allBody.rescues.length, 6);
      // Pending rows come first, newest to oldest within group; delivered row is last
      assert.equal(allBody.rescues[allBody.rescues.length - 1]!.threadId, "t-delivered");
      assert.equal(allBody.rescues[allBody.rescues.length - 1]!.notified, true);
      assert.equal(allBody.rescues[allBody.rescues.length - 1]!.releasedBy, "notified");
      assert.equal(allBody.rescues[allBody.rescues.length - 1]!.protects, false);

      // Text output contains thread, age, refState, status, ref, error
      const textRes = await host.harness.runCli(["janitor", "rescues"]);
      assert.equal(textRes.exitCode, 0);
      assert.match(textRes.stdout, /t-exp-a.*refState=none.*no-snapshot-expired.*error=stash failed/);
      assert.match(textRes.stdout, /t-fresh.*refState=present.*держит.*refs\/orchestrator\/rescue\/t-fresh/);

      // R17 & R18: --pending matches RPC `undeliveredRescueThreadIds`
      const pendingRes = await host.harness.runCli(["janitor", "rescues", "--pending", "--json"]);
      assert.equal(pendingRes.exitCode, 0);
      const pendingBody = JSON.parse(pendingRes.stdout) as typeof allBody;
      assert.equal(pendingBody.rescues.length, 5);
      assert.ok(pendingBody.rescues.every((r) => !r.notified));
      const rpcBefore = (await host.harness.callRpc("housekeepingProtection", {})) as {
        undeliveredRescueThreadIds: string[];
      };
      const cliProtecting = Array.from(
        new Set(pendingBody.rescues.filter((r) => r.protects).map((r) => r.threadId)),
      ).sort();
      assert.deepEqual(cliProtecting, [...rpcBefore.undeliveredRescueThreadIds].sort());

      // R24 & spec_review #1: invalid argument combinations fail cleanly without mutating DB
      const badInvocations: string[][] = [
        ["janitor", "rescues", "--ack"],
        ["janitor", "rescues", "--ack", "--json"],
        ["janitor", "rescues", "--ack", "--ack-stale"],
        ["janitor", "rescues", "--ack", "t-fresh", "--ack-stale"],
        ["janitor", "rescues", "--ack", "t-fresh", "--pending"],
        ["janitor", "rescues", "--ack-stale", "--pending"],
        ["janitor", "rescues", "extra-arg"],
        ["janitor", "rescues", "--ack", "t-fresh", "extra-arg"],
      ];
      for (const bad of badInvocations) {
        const args = bad.includes("--json") ? bad : [...bad, "--json"];
        const res = await host.harness.runCli(args);
        assert.equal(res.exitCode, 1, `expected exit 1 for ${bad.join(" ")}`);
        assert.equal(
          JSON.parse(res.stdout).error.code,
          "invalid-arguments",
          `expected invalid-arguments for ${bad.join(" ")}`,
        );
      }
      assert.equal(jStore.pendingRescues().length, 5, "DB untouched after invalid arguments");

      // R23: authorization — executor, helper, delegated architect refused; view allowed
      store.setThreadRole("t-exec", "executor", "delegate");
      store.setThreadRole("t-help", "helper", "delegate");
      store.setThreadRole("t-deleg-arch", "architect", "delegate");
      store.setThreadRole("t-coord", "orchestrator", "owner");
      store.setThreadRole("t-arch", "architect", "owner");

      // View works for executor
      const execView = await host.harness.runCli(["janitor", "rescues", "--pending", "--json"], {
        threadId: "t-exec",
      });
      assert.equal(execView.exitCode, 0);

      for (const denied of ["t-exec", "t-help", "t-deleg-arch"]) {
        for (const args of [
          ["janitor", "rescues", "--ack", "t-fresh", "--json"],
          ["janitor", "rescues", "--ack-stale", "--json"],
        ]) {
          const r = await host.harness.runCli(args, { threadId: denied });
          assert.equal(r.exitCode, 1, `${denied} must be denied for ${args.join(" ")}`);
          assert.equal(JSON.parse(r.stdout).error.code, "caller-not-allowed");
        }
      }
      assert.equal(jStore.pendingRescues().length, 5, "DB untouched after caller-not-allowed");

      // R21: --ack-stale closes A, B, and (on git >= 2.43) C, keeps fresh & unknown, releasedThreadIds = []
      const staleRes = await host.harness.runCli(["janitor", "rescues", "--ack-stale", "--json"], {
        threadId: "t-coord",
      });
      assert.equal(staleRes.exitCode, 0);
      const staleBody = JSON.parse(staleRes.stdout) as {
        ok: boolean;
        acked: number;
        ids: number[];
        threadIds: string[];
        releasedThreadIds: string[];
      };
      const expectedStaleThreads = HAS_SHOW_REF_EXISTS
        ? ["t-exp-a", "t-exp-b", "t-missing"]
        : ["t-exp-a", "t-exp-b"];
      assert.equal(staleBody.ok, true);
      assert.equal(staleBody.acked, expectedStaleThreads.length);
      assert.deepEqual([...staleBody.threadIds].sort(), expectedStaleThreads);
      assert.deepEqual(staleBody.releasedThreadIds, []);
      // RPC protection list unchanged after --ack-stale
      const rpcAfterStale = (await host.harness.callRpc("housekeepingProtection", {})) as {
        undeliveredRescueThreadIds: string[];
      };
      assert.deepEqual(
        [...rpcAfterStale.undeliveredRescueThreadIds].sort(),
        [...rpcBefore.undeliveredRescueThreadIds].sort(),
      );
      // Git ref of acked snapshot stays intact
      assert.equal(gitSync(repo, ["show-ref", "--verify", "--hash", expiredSnapRef]), headSha);

      // R19: --ack on fresh holding thread releases protection, keeps ref and row
      const ackFreshRes = await host.harness.runCli(["janitor", "rescues", "--ack", "t-fresh", "--json"], {
        threadId: "t-arch",
      });
      assert.equal(ackFreshRes.exitCode, 0);
      const ackFreshBody = JSON.parse(ackFreshRes.stdout) as typeof staleBody;
      assert.equal(ackFreshBody.ok, true);
      assert.equal(ackFreshBody.acked, 1);
      assert.deepEqual(ackFreshBody.threadIds, ["t-fresh"]);
      assert.deepEqual(ackFreshBody.releasedThreadIds, ["t-fresh"]);
      // Protection removed
      const rpcAfterAck = (await host.harness.callRpc("housekeepingProtection", {})) as {
        undeliveredRescueThreadIds: string[];
      };
      assert.ok(!rpcAfterAck.undeliveredRescueThreadIds.includes("t-fresh"));
      // Ref and DB row intact
      assert.equal(gitSync(repo, ["show-ref", "--verify", "--hash", presentRef]), headSha);
      const freshRows = jStore.rescuesByThread("t-fresh");
      assert.equal(freshRows.length, 1);
      assert.equal(freshRows[0]!.notified, 1);
      assert.equal(freshRows[0]!.acked_at, currentNow);
      // Journal line recorded (§54.4 п.9)
      assert.ok(
        host.harness.logEntries.some((l) => l.message.includes("janitor-rescue: ack thread=t-fresh") && l.message.includes("by=t-arch")),
        "journal records ack line with thread, ids, and caller",
      );

      // R20: repeated --ack succeeds with acked: 0; unknown thread -> not-found
      const repeatAck = await host.harness.runCli(["janitor", "rescues", "--ack", "t-fresh", "--json"]);
      assert.equal(repeatAck.exitCode, 0);
      assert.deepEqual(JSON.parse(repeatAck.stdout), {
        ok: true,
        acked: 0,
        ids: [],
        threadIds: [],
        releasedThreadIds: [],
      });
      const notFoundAck = await host.harness.runCli(["janitor", "rescues", "--ack", "t-does-not-exist", "--json"]);
      assert.equal(notFoundAck.exitCode, 1);
      assert.equal(JSON.parse(notFoundAck.stdout).error.code, "not-found");

      // R22: new rescue inserted AFTER --ack re-protects the thread; new rescue inserted DURING --ack is NOT closed
      jStore.addRescue(
        { threadId: "t-fresh", ref: presentRef, repoRoot: repo, reason: "заархивирован", notified: false },
        currentNow + 1000,
      );
      const rpcReprotected = (await host.harness.callRpc("housekeepingProtection", {})) as {
        undeliveredRescueThreadIds: string[];
      };
      assert.ok(rpcReprotected.undeliveredRescueThreadIds.includes("t-fresh"));

      onProbeHook = () => {
        jStore.addRescue(
          { threadId: "t-fresh", ref: presentRef, repoRoot: repo, reason: "удалён", notified: false },
          currentNow + 2000,
        );
      };
      const concurrentAck = await host.harness.runCli(["janitor", "rescues", "--ack", "t-fresh", "--json"]);
      assert.equal(concurrentAck.exitCode, 0);
      const concurrentBody = JSON.parse(concurrentAck.stdout) as typeof staleBody;
      assert.equal(concurrentBody.acked, 1, "only the previously-read row is acked");
      assert.deepEqual(
        concurrentBody.releasedThreadIds,
        [],
        "protection is NOT released because the concurrently-inserted rescue still protects t-fresh",
      );
      assert.equal(jStore.pendingRescues(new Set(["t-fresh"])).length, 1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ── §54.6 п.6 / R26: janitor report distinguishes pending, delivered, acked ─

test("R26: janitor report labels manually acked rescues separately from delivered and pending (ru and en)", async () => {
  await withNoThreadEnv(async () => {
    for (const [lang, expectedAckLabel, expectedPendingLabel] of [
      ["ru", "закрыта вручную", "координатору не дошло"],
      ["en", "acknowledged manually", "never reached the coordinator"],
    ] as const) {
      const host = createFakePluginHost({
        pluginId: "orchestrator",
        dataDir: makeTempDir(`plug629-rep-${lang}-`),
        settings: { language: lang, policy: POLICY_TEXT },
      });
      await createPlugin(host.bb, { bbCli: stubBbCli, now: () => BASE_NOW });
      const jStore = new JanitorStore(host.bb.storage.database());

      jStore.addRescue(
        { threadId: "t-delivered", ref: "refs/orchestrator/rescue/t-delivered", repoRoot: "/repo/demo", reason: "заархивирован", notified: true },
        BASE_NOW - 3000,
      );
      jStore.addRescue(
        { threadId: "t-pending", ref: "refs/orchestrator/rescue/t-pending", repoRoot: "/repo/demo", reason: "заархивирован", notified: false },
        BASE_NOW - 2000,
      );
      jStore.addRescue(
        { threadId: "t-acked", ref: "refs/orchestrator/rescue/t-acked", repoRoot: "/repo/demo", reason: "заархивирован", notified: false },
        BASE_NOW - 1000,
      );

      const ackRes = await host.harness.runCli(["janitor", "rescues", "--ack", "t-acked", "--json"]);
      assert.equal(ackRes.exitCode, 0);

      const repRes = await host.harness.runCli(["janitor", "report"]);
      assert.equal(repRes.exitCode, 0);
      const lines = repRes.stdout.split("\n");
      const deliveredLine = lines.find((l) => l.includes("t-delivered")) ?? "";
      const pendingLine = lines.find((l) => l.includes("t-pending")) ?? "";
      const ackedLine = lines.find((l) => l.includes("t-acked")) ?? "";

      assert.ok(deliveredLine.length > 0);
      assert.ok(!deliveredLine.includes(expectedPendingLabel));
      assert.ok(!deliveredLine.includes(expectedAckLabel));

      assert.ok(pendingLine.includes(expectedPendingLabel));
      assert.ok(!pendingLine.includes(expectedAckLabel));

      assert.ok(ackedLine.includes(expectedAckLabel));
      assert.ok(!ackedLine.includes(expectedPendingLabel));

      // §54.5 п.3: outside the last 20 rows, only notified = 0 stays pinned; acked scrolls out
      for (let i = 0; i < 21; i++) {
        jStore.addRescue(
          { threadId: `t-filler-${i}`, ref: null, repoRoot: "/repo/demo", reason: "удалён", notified: true },
          BASE_NOW + i,
        );
      }
      const repPaged = await host.harness.runCli(["janitor", "report"]);
      assert.equal(repPaged.exitCode, 0);
      assert.ok(repPaged.stdout.includes("t-pending"), "notified=0 stays visible outside last 20");
      assert.ok(!repPaged.stdout.includes("t-acked"), "acked row scrolls out outside last 20");
    }
  });
});

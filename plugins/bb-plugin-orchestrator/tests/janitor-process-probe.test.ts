/**
 * §15.3 (PLUG-551, ADR-0091) — process CWD probe unit tests (J1, J2):
 *  - `parseLsofCwd` parsing
 *  - macOS (`darwin`) `lsof -Fn` execution, fallback, exit-code & fail-closed rules
 *  - 2 s TTL snapshot cache, `{ fresh: true }`, in-flight dedup, `reset()` generation
 *  - Linux `/proc` uid filter, `(deleted)` suffix, missing `/proc` fail-closed
 *  - Coordinator worktree removal passes `{ fresh: true }` (row 9 of §15.3 п.2)
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  createProcessCwdProbe,
  parseLsofCwd,
  type ProcessExecFileOptions,
} from "../src/janitor.js";
import { createCoordinatorWorktrees } from "../src/coordinator-worktrees.js";
import { createCmd } from "../src/cmd.js";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  MIGRATIONS,
} from "../src/store.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

test.after(() => {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

// ── parseLsofCwd ────────────────────────────────────────────────────

test("J1: parseLsofCwd extracts only non-empty n<path> lines", () => {
  const sample = [
    "p101",
    "fcwd",
    "n/tmp/demo/worktree",
    "cnode",
    "u501",
    "p202",
    "fcwd",
    "n",
    "p303",
    "fcwd",
    "n/private/var/folders/demo/next node",
    "tDIR",
    "",
  ].join("\n");
  assert.deepEqual(parseLsofCwd(sample), [
    "/tmp/demo/worktree",
    "/private/var/folders/demo/next node",
  ]);
  assert.deepEqual(parseLsofCwd(""), []);
  assert.deepEqual(parseLsofCwd("p1\nfcwd\n"), []);
});

// ── macOS (darwin) via injected execFile ────────────────────────────

test("J1: darwin lsof args, options (no shell), inside/outside/symlink matching", async () => {
  const dir = makeTempDir("probe-darwin-");
  const realCopy = join(dir, "real-copy");
  const subDir = join(realCopy, "nested");
  const sibling = join(dir, "real-copy-2");
  const linkCopy = join(dir, "link-copy");
  mkdirSync(subDir, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  symlinkSync(realCopy, linkCopy);

  const calls: {
    file: string;
    args: string[];
    options: ProcessExecFileOptions;
  }[] = [];
  let stdout = `p100\nfcwd\nn${subDir}\np101\nfcwd\nn${sibling}\n`;
  let clock = 1_000;

  const probe = createProcessCwdProbe({
    platform: "darwin",
    uid: 501,
    now: () => clock,
    execFile: async (file, args, options) => {
      calls.push({ file, args: [...args], options: { ...options } });
      return { stdout, stderr: "" };
    },
  });

  // Process in nested subdir inside copy -> true
  assert.equal(await probe.hasProcessIn(realCopy), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, "/usr/sbin/lsof");
  assert.deepEqual(calls[0]!.args, [
    "-a",
    "-d",
    "cwd",
    "-u",
    "501",
    "-w",
    "-Fn",
  ]);
  assert.deepEqual(calls[0]!.options, {
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  assert.equal("shell" in calls[0]!.options, false);

  // Symlinked root matches canonical cwd from lsof (cache hit within 2 s)
  assert.equal(await probe.hasProcessIn(linkCopy), true);
  assert.equal(calls.length, 1);

  // All processes outside: sibling prefix must not match realCopy
  stdout = `p200\nfcwd\nn${sibling}\n`;
  assert.equal(await probe.hasProcessIn(realCopy, { fresh: true }), false);
  assert.equal(calls.length, 2);

  // lsof reports symlinked path -> normalized via realpath so realCopy matches
  stdout = `p300\nfcwd\nn${linkCopy}\n`;
  assert.equal(await probe.hasProcessIn(realCopy, { fresh: true }), true);
  assert.equal(calls.length, 3);
});

test("J1: darwin exit code 1 with empty stderr returns false; ENOENT falls back to PATH lsof", async () => {
  const dir = makeTempDir("probe-darwin-fb-");
  const copy = join(dir, "copy");
  mkdirSync(copy);

  // Exit code 1 + empty stderr -> false (no matching processes for uid)
  {
    const probe = createProcessCwdProbe({
      platform: "darwin",
      uid: 501,
      execFile: async () => {
        const err = Object.assign(new Error("Command failed"), {
          code: 1,
          killed: false,
          signal: null,
          stdout: "",
          stderr: "  \n",
        });
        throw err;
      },
    });
    assert.equal(await probe.hasProcessIn(copy), false);
  }

  // ENOENT on /usr/sbin/lsof -> retries once with "lsof" and same args/opts
  {
    const seen: { file: string; args: string[]; options: ProcessExecFileOptions }[] = [];
    const probe = createProcessCwdProbe({
      platform: "darwin",
      uid: 501,
      execFile: async (file, args, options) => {
        seen.push({ file, args: [...args], options: { ...options } });
        if (file === "/usr/sbin/lsof") {
          throw Object.assign(new Error("spawn ENOENT"), {
            code: "ENOENT",
            syscall: "spawn /usr/sbin/lsof",
          });
        }
        return { stdout: `p42\nfcwd\nn${copy}\n`, stderr: "" };
      },
    });
    assert.equal(await probe.hasProcessIn(copy), true);
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.file, "/usr/sbin/lsof");
    assert.equal(seen[1]!.file, "lsof");
    assert.deepEqual(seen[1]!.args, seen[0]!.args);
    assert.deepEqual(seen[1]!.options, seen[0]!.options);
  }
});

test("J1: darwin fail-closed null on errors without caching failure", async () => {
  const dir = makeTempDir("probe-darwin-err-");
  const copy = join(dir, "copy");
  mkdirSync(copy);

  const cases: { name: string; err: Record<string, unknown>; expectedCallsPerProbe: number }[] = [
    {
      name: "ENOENT on both paths",
      err: { code: "ENOENT", syscall: "spawn" },
      expectedCallsPerProbe: 2,
    },
    {
      name: "EACCES on /usr/sbin/lsof (no fallback)",
      err: { code: "EACCES", syscall: "spawn /usr/sbin/lsof" },
      expectedCallsPerProbe: 1,
    },
    {
      name: "timeout (killed)",
      err: { code: null, killed: true, signal: "SIGTERM", stdout: "", stderr: "" },
      expectedCallsPerProbe: 1,
    },
    {
      name: "maxBuffer exceeded",
      err: {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: false,
        signal: null,
        stdout: "",
        stderr: "",
      },
      expectedCallsPerProbe: 1,
    },
    {
      name: "signal termination",
      err: { code: null, killed: false, signal: "SIGKILL", stdout: "", stderr: "" },
      expectedCallsPerProbe: 1,
    },
    {
      name: "exit code 1 with non-empty stderr",
      err: { code: 1, killed: false, signal: null, stdout: "", stderr: "lsof: permission denied\n" },
      expectedCallsPerProbe: 1,
    },
    {
      name: "exit code 2 with empty stderr",
      err: { code: 2, killed: false, signal: null, stdout: "", stderr: "" },
      expectedCallsPerProbe: 1,
    },
  ];

  for (const tc of cases) {
    let calls = 0;
    let shouldFail = true;
    const probe = createProcessCwdProbe({
      platform: "darwin",
      uid: 501,
      now: () => 5_000,
      execFile: async () => {
        calls += 1;
        if (shouldFail) {
          throw Object.assign(new Error(tc.name), tc.err);
        }
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(await probe.hasProcessIn(copy), null, `${tc.name}: first call -> null`);
    assert.equal(calls, tc.expectedCallsPerProbe, `${tc.name}: attempt count`);

    // Failure must NOT be cached — next call at same timestamp invokes lsof again
    shouldFail = false;
    assert.equal(await probe.hasProcessIn(copy), false, `${tc.name}: recovery call -> false`);
    assert.equal(
      calls,
      tc.expectedCallsPerProbe + 1,
      `${tc.name}: failure was not cached`,
    );
  }
});

test("J1: darwin rejects uid < 0 and non-printable/non-ASCII/backslash paths without launching lsof", async () => {
  const dir = makeTempDir("probe-darwin-unsafe-");
  const controlDir = join(dir, "bad\x07dir");
  const unicodeDir = join(dir, "копия");
  const backslashDir = join(dir, "back\\slash");
  const asciiLink = join(dir, "ascii-link");
  const okDir = join(dir, "ok");
  mkdirSync(controlDir);
  mkdirSync(unicodeDir);
  mkdirSync(backslashDir);
  mkdirSync(okDir);
  symlinkSync(unicodeDir, asciiLink);

  let launches = 0;
  const execFile = async () => {
    launches += 1;
    return { stdout: "", stderr: "" };
  };

  const probe = createProcessCwdProbe({
    platform: "darwin",
    uid: 501,
    execFile,
  });

  assert.equal(await probe.hasProcessIn(controlDir), null);
  assert.equal(await probe.hasProcessIn(unicodeDir), null);
  assert.equal(await probe.hasProcessIn(backslashDir), null);
  // ASCII symlink whose realRoot contains non-ASCII must also fail-closed
  assert.equal(await probe.hasProcessIn(asciiLink), null);
  assert.equal(launches, 0);

  const negUidProbe = createProcessCwdProbe({
    platform: "darwin",
    uid: -1,
    execFile,
  });
  assert.equal(await negUidProbe.hasProcessIn(okDir), null);
  assert.equal(launches, 0);
});

// ── Cache TTL, fresh, dedup, reset, vanished/error realpath ─────────

test("J2: cache TTL (2000ms), { fresh: true }, concurrent dedup, fresh-during-inflight, reset, realpath errors", async () => {
  const dir = makeTempDir("probe-cache-");
  const copyA = join(dir, "copy-a");
  const copyB = join(dir, "copy-b");
  const missing = join(dir, "missing");
  mkdirSync(copyA);
  mkdirSync(copyB);

  let clock = 10_000;
  let captures = 0;
  let currentCwds = new Map<string, string>();
  let gate: (() => void) | null = null;
  let gatePromise: Promise<void> | null = null;
  let onCaptureStart: (() => void) | null = null;

  const probe = createProcessCwdProbe({
    platform: "linux",
    uid: 1000,
    now: () => clock,
    ttlMs: 2_000,
    procRoot: "/fake-proc",
    readdir: async () => {
      captures += 1;
      onCaptureStart?.();
      onCaptureStart = null;
      if (gatePromise) await gatePromise;
      return [...currentCwds.keys()];
    },
    stat: async () => ({ uid: 1000 }),
    readlink: async (p) => {
      const pid = p.split("/")[2]!;
      return currentCwds.get(pid)!;
    },
  });

  // Vanished path -> false without taking any snapshot
  assert.equal(await probe.hasProcessIn(missing), false);
  assert.equal(captures, 0);

  // First call takes 1 snapshot
  currentCwds = new Map([["10", copyA]]);
  assert.equal(await probe.hasProcessIn(copyA), true);
  assert.equal(captures, 1);

  // Within TTL (1999ms): cache hit, 0 new captures
  clock += 1_999;
  assert.equal(await probe.hasProcessIn(copyB), false);
  assert.equal(captures, 1);

  // At TTL boundary (2000ms): expired, new capture
  clock += 1;
  currentCwds = new Map([["10", copyB]]);
  assert.equal(await probe.hasProcessIn(copyB), true);
  assert.equal(captures, 2);

  // { fresh: true } forces new capture even within TTL
  clock += 100;
  currentCwds = new Map();
  assert.equal(await probe.hasProcessIn(copyB, { fresh: true }), false);
  assert.equal(captures, 3);

  // Fresh result updated cache for subsequent non-fresh calls within TTL
  clock += 100;
  assert.equal(await probe.hasProcessIn(copyB), false);
  assert.equal(captures, 3);

  // N concurrent non-fresh calls share one in-flight capture
  clock += 2_500;
  currentCwds = new Map([["11", copyA]]);
  gatePromise = new Promise<void>((r) => {
    gate = r;
  });
  const captureStarted = new Promise<void>((r) => {
    onCaptureStart = r;
  });
  const concurrent = Promise.all([
    probe.hasProcessIn(copyA),
    probe.hasProcessIn(copyB),
    probe.hasProcessIn(copyA),
    probe.hasProcessIn(copyB),
  ]);
  await captureStarted;
  assert.equal(captures, 4);
  gate!();
  gatePromise = null;
  assert.deepEqual(await concurrent, [true, false, true, false]);
  assert.equal(captures, 4);

  // { fresh: true } arriving during an in-flight scan starts its own capture
  // and an older in-flight scan finishing later does not overwrite newer cache
  clock += 2_500;
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((r) => {
    releaseOld = r;
  });
  let oldEntered!: () => void;
  const oldStarted = new Promise<void>((r) => {
    oldEntered = r;
  });
  let scanIdx = 0;
  let probe2Captures = 0;
  const probe2 = createProcessCwdProbe({
    platform: "linux",
    uid: 1000,
    now: () => clock,
    ttlMs: 2_000,
    procRoot: "/fake-proc",
    readdir: async () => {
      probe2Captures += 1;
      const my = ++scanIdx;
      if (my === 1) {
        oldEntered();
        await oldGate;
        return ["1"];
      }
      return ["2"];
    },
    stat: async () => ({ uid: 1000 }),
    readlink: async (p) => (p.includes("/1/") ? copyA : copyB),
  });
  const oldP = probe2.hasProcessIn(copyA);
  await oldStarted;
  assert.equal(probe2Captures, 1);

  clock += 50;
  const freshRes = await probe2.hasProcessIn(copyB, { fresh: true });
  assert.equal(freshRes, true);
  assert.equal(probe2Captures, 2);

  releaseOld();
  assert.equal(await oldP, true);
  // Cached snapshot must remain the newer fresh one (copyB, not copyA)
  assert.equal(await probe2.hasProcessIn(copyB), true);
  assert.equal(await probe2.hasProcessIn(copyA), false);
  assert.equal(probe2Captures, 2);

  // reset() bumps generation: in-flight started before reset() does not populate cache
  probe2.reset();
  let releaseBeforeReset!: () => void;
  const beforeResetGate = new Promise<void>((r) => {
    releaseBeforeReset = r;
  });
  let preResetEntered!: () => void;
  const preResetStarted = new Promise<void>((r) => {
    preResetEntered = r;
  });
  let genCaptures = 0;
  const probe3 = createProcessCwdProbe({
    platform: "linux",
    uid: 1000,
    now: () => clock,
    ttlMs: 2_000,
    procRoot: "/fake-proc",
    readdir: async () => {
      genCaptures += 1;
      if (genCaptures === 1) {
        preResetEntered();
        await beforeResetGate;
        return ["1"];
      }
      return [];
    },
    stat: async () => ({ uid: 1000 }),
    readlink: async () => copyA,
  });
  const preResetP = probe3.hasProcessIn(copyA);
  await preResetStarted;
  probe3.reset();
  releaseBeforeReset();
  // Caller awaiting pre-reset scan still receives its result
  assert.equal(await preResetP, true);
  // Next call must NOT see pre-reset cached result — triggers fresh capture
  assert.equal(await probe3.hasProcessIn(copyA), false);
  assert.equal(genCaptures, 2);

  // Non-ENOENT/ENOTDIR realpath error -> fail-closed null without capture
  let errCaptures = 0;
  const probeErr = createProcessCwdProbe({
    platform: "linux",
    uid: 1000,
    realpath: async () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    },
    readdir: async () => {
      errCaptures += 1;
      return [];
    },
  });
  assert.equal(await probeErr.hasProcessIn(copyA), null);
  assert.equal(errCaptures, 0);
});

// ── Linux /proc: uid filter, (deleted) suffix, readdir error ────────

test("J2: linux /proc ignores foreign uid, strips (deleted) suffix, fails closed on readdir error", async () => {
  const dir = makeTempDir("probe-linux-");
  const copy = join(dir, "copy");
  const deletedCopy = join(dir, "deleted-copy");
  mkdirSync(copy);
  mkdirSync(deletedCopy);

  const uidByPid = new Map<string, number>([
    ["10", 9999],
    ["20", 1000],
    ["30", 1000],
  ]);
  const cwdByPid = new Map<string, string>([
    ["10", copy],
    ["20", `${deletedCopy} (deleted)`],
  ]);

  const probe = createProcessCwdProbe({
    platform: "linux",
    uid: 1000,
    procRoot: "/fake-proc",
    readdir: async () => ["self", "cpuinfo", "10", "20", "30"],
    stat: async (p) => {
      const pid = p.split("/").pop()!;
      return { uid: uidByPid.get(pid) ?? 9999 };
    },
    readlink: async (p) => {
      const pid = p.split("/")[2]!;
      const target = cwdByPid.get(pid);
      if (!target) {
        throw Object.assign(new Error("no such process"), { code: "ENOENT" });
      }
      return target;
    },
  });

  // Foreign uid 9999 in `copy` must NOT match uid 1000
  assert.equal(await probe.hasProcessIn(copy), false);
  // Same-uid process with ` (deleted)` cwd matches `deletedCopy`
  assert.equal(await probe.hasProcessIn(deletedCopy), true);

  // Missing /proc on non-darwin platform -> fail-closed null
  const missingProcProbe = createProcessCwdProbe({
    platform: "freebsd",
    uid: 1000,
    procRoot: "/nonexistent-proc",
    readdir: async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(await missingProcProbe.hasProcessIn(copy), null);
});

// ── Row 9 of §15.3 п.2: coordinator-worktrees passes { fresh: true } ─

test("J2: coordinator-worktrees calls hasProcessIn with { fresh: true }", async () => {
  const dir = makeTempDir("probe-coord-wt-");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const roles = new DelegationStore(db);
  roles.setThreadRole("thr_demo_coord", "orchestrator", "hook");
  const store = new CoordinatorWorktreeStore(db);
  const seenOpts: (boolean | undefined)[] = [];
  const wt = createCoordinatorWorktrees({
    store,
    threadRole: (id) => roles.threadRole(id),
    cmd: createCmd(),
    showEnvironment: async () => ({
      id: "env_demo_coord",
      path: dir,
      status: "ready",
    }),
    delegationIndex: () => roles.delegationTaskIndex(),
    listEnvThreads: async () => [
      {
        id: "thr_demo_coord",
        environmentId: "env_demo_coord",
        archivedAt: Date.now(),
      },
    ],
    hasProcessIn: async (_p, opts) => {
      seenOpts.push(opts?.fresh);
      return true;
    },
    now: () => 1_700_000_000_000,
    log: {},
  });
  const row = store.register(
    {
      projectId: "proj_demo",
      coordinatorThreadId: "thr_demo_coord",
      envId: "env_demo_coord",
      worktreePath: dir,
      branch: "bb/demo-coord",
    },
    1_700_000_000_000,
  );
  await wt.onThreadArchived({
    id: "thr_demo_coord",
    environmentId: "env_demo_coord",
    archivedAt: 1_700_000_000_000,
  });
  assert.deepEqual(seenOpts, [true]);
  assert.equal(store.byId(row.id)!.reason, "active-processes");
});

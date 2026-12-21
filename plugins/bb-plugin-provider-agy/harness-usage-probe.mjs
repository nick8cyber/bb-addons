import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { markAccountQuotaCooldown, saveLedger } from "./src/accounts.ts";
import {
  loadPoolLedger,
  mutatePoolState,
  updateAccountInstall,
} from "./src/pool-state.ts";
import { readAccountsUsage } from "./src/pool-routing.ts";
import {
  getRefreshJobStatus,
  probeAccountUsage,
  resetInMemoryUsageProbeState,
  scheduleLazyUsageProbe,
  startRefreshJob,
} from "./src/pool-usage.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The probe child pid the slot owner has committed for its slot, if any. */
function committedSlotChildPid(dir) {
  let db;
  try {
    db = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    return db.prepare("SELECT child_pid FROM usage_probe_slot WHERE slot_key = 1").get()?.child_pid ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
/**
 * The pid no longer runs: it is gone (ESRCH), or it is a zombie whose parent
 * was killed too and init has not reaped it yet — `kill(pid, 0)` still
 * succeeds on a zombie, so `/proc/<pid>/stat` decides where it exists (Linux).
 */
function pidNotRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === "ESRCH") return true;
    throw err;
  }
  if (!existsSync("/proc/self/stat")) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return true;
  }
}
async function waitFor(pred, ms, label) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${label}`);
    await sleep(25);
  }
}

function usageJson(geminiRem, claudeRem = 0.9, extra = {}) {
  const future5h = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 7 * 86_400_000).toISOString();
  return {
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: geminiRem, reset_time: future5h },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: geminiRem, reset_time: future7d },
            ],
          },
          ...(extra.omit3p
            ? []
            : [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { id: "3p-5h", window: "5h", remaining_fraction: claudeRem, reset_time: future5h },
                    { id: "3p-weekly", window: "weekly", remaining_fraction: claudeRem, reset_time: future7d },
                  ],
                },
              ]),
        ],
      },
    },
  };
}

function makeFakeProbeBin(dir) {
  const script = join(dir, "fake-probe.mjs");
  const wrapper = join(dir, "fake-agy-probe");
  const logFile = join(dir, "probe-invocations.ndjson");
  const ctlFile = join(dir, "probe-control.json");
  writeFileSync(ctlFile, JSON.stringify({}) + "\n");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const ctlFile = process.env.PROBE_CTL;
const logFile = process.env.PROBE_LOG;
const label = basename(process.env.HOME || "");
const ctl = () => {
  try { return JSON.parse(readFileSync(ctlFile, "utf8")); } catch { return {}; }
};
// A probe that outlives SIGTERM: only the SIGKILL after the grace ends it.
if (ctl().ignoreSigterm === true) process.on("SIGTERM", () => {});
appendFileSync(logFile, JSON.stringify({
  label,
  pid: process.pid,
  argv: process.argv.slice(2),
  home: process.env.HOME,
  proxy: process.env.HTTPS_PROXY ?? null,
  forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  geminiKey: process.env.GEMINI_API_KEY ?? null,
  installTag: process.env.INSTALL_TAG ?? null,
  ts: Date.now(),
}) + "\\n");

const c = ctl();
const mode = c.modeByLabel?.[label] ?? c.mode ?? "ok";
if (mode === "sleep-with-child") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 60000)"], { stdio: "ignore" });
  if (c.childPidFile) {
    writeFileSync(c.childPidFile, String(child.pid));
  }
  setInterval(() => {}, 60000);
} else if (mode === "hold-until-file") {
  while (c.holdFile && existsSync(c.holdFile)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  process.stdout.write(JSON.stringify(c.payloadByLabel?.[label] ?? {}) + "\\n");
  process.exit(0);
} else if (mode === "fail") {
  process.stderr.write("secret-token-should-not-leak-in-usage\\n");
  process.exit(1);
} else if (mode === "malformed") {
  process.stdout.write("not-valid-json");
  process.exit(0);
} else {
  const delay = c.delayMs ?? 0;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  process.stdout.write(JSON.stringify(c.payloadByLabel?.[label] ?? {}) + "\\n");
  process.exit(0);
}
`,
  );
  writeFileSync(
    wrapper,
    `#!/bin/sh
export PROBE_CTL="${ctlFile}"
export PROBE_LOG="${logFile}"
exec "${process.execPath}" "${script}" "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  return { wrapper, logFile, ctlFile };
}

function setupPool(t, labels) {
  resetInMemoryUsageProbeState();
  const dir = mkdtempSync(join(tmpdir(), "agy-probe-test-"));
  // After hooks run in registration order and a throwing hook skips the
  // rest: a bridge still writing here must not keep its own stop hook from
  // running (startAcpBridge removes the directory again once stopped).
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), `secret-refresh-token-${label}`);
  }
  mutatePoolState(dir, { kind: "reorder", labels });
  return dir;
}

function readLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("single slot per host, coalescing, forced proxy/HOME, and zero-leak", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  writeFileSync(join(dir, "accounts", "a1", "proxy"), "http://proxy-user:supersecret@127.0.0.1:8888\n");
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedGemKey = process.env.GEMINI_API_KEY;
  process.env.AGY_PATH = wrapper;
  process.env.GEMINI_API_KEY = "should-be-stripped";
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGemKey;
  });

  writeFileSync(
    ctlFile,
    JSON.stringify({
      delayMs: 120,
      payloadByLabel: {
        a1: usageJson(0.8),
        a2: usageJson(0.7),
      },
    }),
  );

  const [r1, r2, r3] = await Promise.all([
    probeAccountUsage(dir, "a1", { mode: "manual" }),
    probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 }),
    probeAccountUsage(dir, "a2", { mode: "manual" }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);

  const entries = readLog(logFile);
  assert.equal(entries.filter((e) => e.label === "a1").length, 1);
  assert.equal(entries.filter((e) => e.label === "a2").length, 1);
  const a1Call = entries.find((e) => e.label === "a1");
  assert.equal(a1Call.home, join(dir, "accounts", "a1"));
  assert.equal(a1Call.proxy, "http://proxy-user:supersecret@127.0.0.1:8888");
  assert.equal(a1Call.forceFile, "1");
  assert.equal(a1Call.geminiKey, null);

  for (const file of ["accounts-usage.json", "accounts-usage-meta.json", "accounts-state.json"]) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.ok(!text.includes("supersecret"), `${file} must not leak proxy secret`);
    assert.ok(!text.includes("secret-refresh-token"), `${file} must not leak refresh token`);
    assert.ok(!text.includes(join(dir, "accounts")), `${file} must not serialize HOME path`);
  }
});

test("lazy TTL/backoff, busy-slot skip, partial preservation, and malformed handling", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Initial lazy probes a1
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.6) } }));
  scheduleLazyUsageProbe(dir);
  await waitFor(() => readAccountsUsage(dir).accounts.a1 !== undefined, 5_000, "first lazy probe committed");
  assert.equal(readLog(logFile)[0].label, "a1");

  // 2) Next lazy probes a2; a1 is fresh (<15m) so not re-probed
  scheduleLazyUsageProbe(dir);
  await waitFor(() => readAccountsUsage(dir).accounts.a2 !== undefined, 5_000, "second lazy probe committed");
  assert.equal(readLog(logFile)[1].label, "a2");

  scheduleLazyUsageProbe(dir);
  await sleep(150);
  assert.equal(readLog(logFile).length, 2);

  // 3) Partial response preserves unmentioned 3p timestamp, malformed sets error & backoff
  const beforeA1 = readAccountsUsage(dir).accounts.a1;
  const old3pObs = beforeA1.groups["3p"][0].observedAtMs;
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.5, 0.9, { omit3p: true }) } }));
  const partialRes = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(partialRes.ok, true);
  const afterPartial = readAccountsUsage(dir).accounts.a1;
  assert.equal(afterPartial.groups["3p"][0].observedAtMs, old3pObs);

  writeFileSync(ctlFile, JSON.stringify({ mode: "malformed" }));
  const badRes = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, "INVALID_USAGE");
  assert.equal(readAccountsUsage(dir).accounts.a1.failureCount, 1);

  // Exponential backoff schedule 1, 2, 4, 8, 15 min on errors
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  for (const [failures, expectedMin] of [[1, 1], [2, 2], [3, 4], [4, 8], [5, 15], [7, 15]]) {
    curUsage.accounts.a1.failureCount = failures;
    curUsage.accounts.a1.lastAttemptAtMs = Date.now() - (expectedMin * 60_000 - 10_000);
    writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));
    const countBefore = readLog(logFile).filter((e) => e.label === "a1").length;
    scheduleLazyUsageProbe(dir);
    await sleep(60);
    assert.equal(
      readLog(logFile).filter((e) => e.label === "a1").length,
      countBefore,
      `backoff ${expectedMin}m holds for failures=${failures}`,
    );
  }

  // 4) Busy slot skips lazy probe immediately
  const holdFile = join(dir, "hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a2: usageJson(0.5) } }));
  const pManual = probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).filter((e) => e.label === "a2").length === 2, 5_000, "a2 holding slot");
  const a1CountBeforeBusy = readLog(logFile).filter((e) => e.label === "a1").length;
  scheduleLazyUsageProbe(dir);
  await sleep(100);
  assert.equal(readLog(logFile).filter((e) => e.label === "a1").length, a1CountBeforeBusy);
  unlinkSync(holdFile);
  await pManual;
});

test("spawn-gate disable, mid-probe disable, field version conflict, HOME replacement, and install rebind", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Pause before spawn-gate in child process -> disable a1 -> 0 spawns!
  const pauseFile = join(dir, "spawn.pause");
  const readyFile = join(dir, "spawn.ready");
  const childRunner = join(dir, "spawn-gate-child.mjs");
  writeFileSync(pauseFile, "1");
  writeFileSync(
    childRunner,
    `
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const out = await probeAccountUsage(${JSON.stringify(dir)}, "a1", { mode: "manual" });
process.stdout.write(JSON.stringify(out) + "\\n");
`,
  );
  const child = spawn(process.execPath, [childRunner], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile,
      AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile,
    },
  });
  let childOut = "";
  child.stdout.on("data", (d) => { childOut += d.toString(); });
  await waitFor(() => existsSync(readyFile), 5_000, "spawn pause ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  unlinkSync(pauseFile);
  await new Promise((r) => child.once("close", r));
  const gateOut = JSON.parse(childOut.trim());
  assert.equal(gateOut.result, "skipped");
  assert.equal(gateOut.reason, "DISABLED");
  assert.equal(readLog(logFile).length, 0);

  // Re-enable and run one successful probe to populate usage + meta binding
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.75) } }));
  const ok1 = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(ok1.ok, true);
  assert.ok(readAccountsUsage(dir).accounts.a1);

  // 2) Rotating token inside the same HOME preserves usage snapshot
  writeFileSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "rotated-tok");
  assert.ok(readAccountsUsage(dir).accounts.a1);

  // 3) Install rebind invalidates usage snapshot
  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: {
        main: { bin: wrapper, env: { INSTALL_TAG: "main" } },
        alt: { bin: wrapper, env: { INSTALL_TAG: "alt" } },
      },
    }),
  );
  updateAccountInstall(dir, "a1", "alt");
  assert.equal(readAccountsUsage(dir).accounts.a1, undefined);

  // 4) Field version change during in-flight probe prevents stale reconciliation
  const now = Date.now();
  let ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", now + 3_600_000, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);

  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.95) } }));
  const pConcurrent = probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 });
  await waitFor(() => readLog(logFile).length === 2, 5_000, "concurrent probe spawned");
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", now + 7_200_000, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  unlinkSync(holdFile);
  await pConcurrent;
  assert.equal(loadPoolLedger(dir).accounts.a1.quotaCooldowns.gemini, now + 7_200_000);

  // 5) Replacing HOME directory during in-flight probe discards result
  writeFileSync(holdFile, "1");
  const pHomeReplace = probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).length === 3, 5_000, "home replace probe spawned");
  rmSync(join(dir, "accounts", "a1"), { recursive: true, force: true });
  mkdirSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(dir, "accounts", "a1", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "new-home");
  unlinkSync(holdFile);
  const outHome = await pHomeReplace;
  assert.equal(outHome.result, "skipped");
});

test("timeout kills process tree, manual refresh dedup/throttle/crash recovery, and dead slot owner recovery", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });

  // 1) Timeout kills grandchild tree
  const childPidFile = join(dir, "grandchild.pid");
  writeFileSync(ctlFile, JSON.stringify({ mode: "sleep-with-child", childPidFile }));
  // The fake never answers: the timeout always fires. It leaves the fake
  // room to start and spawn its grandchild under load first.
  const tOut = await probeAccountUsage(dir, "a1", { mode: "manual", timeoutMs: 2_000 });
  assert.equal(tOut.ok, false);
  assert.equal(tOut.reason, "TIMEOUT");
  const grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
  await waitFor(() => pidNotRunning(grandchildPid), 5_000, "the timed-out probe's grandchild is killed");

  // 2) Manual refresh dedup & 5s throttle
  writeFileSync(
    ctlFile,
    JSON.stringify({ delayMs: 250, payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.8) } }),
  );
  const job1 = startRefreshJob(dir, "host-1");
  assert.equal(job1.status, "running");
  assert.equal(job1.accounts.find((a) => a.label === "a1").status, "skipped");
  assert.equal(job1.accounts.find((a) => a.label === "a1").reason, "THROTTLED");
  assert.equal(job1.accounts.find((a) => a.label === "a2").status, "pending");

  assert.equal(startRefreshJob(dir, "host-1").jobId, job1.jobId);
  assert.equal(startRefreshJob(dir, "host-1", "a2").jobId, job1.jobId);

  await waitFor(() => getRefreshJobStatus(dir, "host-1", job1.jobId).status === "completed", 5_000, "job1 completes");
  const doneJob = getRefreshJobStatus(dir, "host-1", job1.jobId);
  assert.equal(doneJob.accounts.find((a) => a.label === "a2").status, "updated");

  // 3) Cross-process dead slot owner & dead refresh worker lease recovery
  const holderScript = join(dir, "holder.mjs");
  const holderChildPidFile = join(dir, "holder-child.pid");
  writeFileSync(ctlFile, JSON.stringify({ mode: "sleep-with-child", childPidFile: holderChildPidFile }));
  writeFileSync(
    holderScript,
    `
import { startRefreshJob } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
startRefreshJob(${JSON.stringify(dir)}, "host-1", "a2");
await new Promise(() => {});
`,
  );
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  curUsage.accounts.a2.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));

  const holder = spawn(process.execPath, [holderScript], { stdio: "ignore" });
  await waitFor(() => existsSync(holderChildPidFile), 5_000, "holder spawned child");
  const orphanChildPid = Number(readFileSync(holderChildPidFile, "utf8").trim());
  // The owner dies after it has recorded its probe child: the fake's pid file
  // can appear before the owner's slot commit lands, and an owner killed in
  // that window leaves nothing for the recovery to kill.
  await waitFor(() => committedSlotChildPid(dir) !== null, 5_000, "holder recorded its probe child");
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));

  const jobsData = JSON.parse(readFileSync(join(dir, "accounts-refresh-jobs.json"), "utf8"));
  const crashedJobId = Object.keys(jobsData.jobs).find((id) => id !== job1.jobId);
  const recoveredJob = getRefreshJobStatus(dir, "host-1", crashedJobId);
  assert.equal(recoveredJob.status, "completed");
  assert.equal(recoveredJob.accounts[0].status, "failed");
  assert.equal(recoveredJob.accounts[0].reason, "PROBE_FAILED");

  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a2: usageJson(0.9) } }));
  const afterCrash = await probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  assert.equal(afterCrash.ok, true);
  await waitFor(() => pidNotRunning(orphanChildPid), 5_000, "the crashed holder's orphaned probe child is killed");
  assert.ok(readLog(logFile).length >= 1);
});

test("AGY_QUOTA_PROBE=0, BUSY on conflicting refresh, 15m JOB_NOT_FOUND, missing agy/install, disable->enable epoch, and mid-probe disable", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedProbeFlag = process.env.AGY_QUOTA_PROBE;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedProbeFlag === undefined) delete process.env.AGY_QUOTA_PROBE;
    else process.env.AGY_QUOTA_PROBE = savedProbeFlag;
  });

  // 1) AGY_QUOTA_PROBE=0 stops all 3 modes
  process.env.AGY_QUOTA_PROBE = "0";
  scheduleLazyUsageProbe(dir);
  const t0 = await probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0 });
  assert.equal(t0.result, "skipped");
  assert.equal(t0.reason, "PROBE_DISABLED");
  const j0 = startRefreshJob(dir, "host-1", "a1");
  assert.equal(j0.status, "completed");
  assert.equal(j0.accounts[0].reason, "PROBE_DISABLED");
  assert.equal(readLog(logFile).length, 0);
  delete process.env.AGY_QUOTA_PROBE;

  // 2) Missing agy binary & unavailable install both release slot cleanly
  process.env.AGY_PATH = join(dir, "does-not-exist-agy");
  const miss = await probeAccountUsage(dir, "a1", { mode: "manual" });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, "PROBE_FAILED");
  process.env.AGY_PATH = wrapper;

  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: { main: { bin: wrapper, env: {} }, broken: { bin: join(dir, "missing-bin"), env: {} } },
    }),
  );
  updateAccountInstall(dir, "a2", "broken");
  const unavail = await probeAccountUsage(dir, "a2", { mode: "manual" });
  assert.equal(unavail.result, "skipped");
  assert.equal(unavail.reason, "UNAVAILABLE");
  updateAccountInstall(dir, "a2", null);

  // 3) Conflicting refresh job returns BUSY; 15m TTL expiration gives JOB_NOT_FOUND
  const holdFile = join(dir, "busy.hold");
  writeFileSync(holdFile, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9), a2: usageJson(0.8) } }));
  const curUsage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  curUsage.accounts.a1.lastAttemptAtMs = Date.now() - 10_000;
  writeFileSync(join(dir, "accounts-usage.json"), JSON.stringify(curUsage));
  const jA1 = startRefreshJob(dir, "host-1", "a1");
  assert.equal(jA1.status, "running");
  assert.throws(() => startRefreshJob(dir, "host-1", "a2"), { code: "BUSY" });
  assert.throws(() => startRefreshJob(dir, "host-1"), { code: "BUSY" });
  unlinkSync(holdFile);
  await waitFor(() => getRefreshJobStatus(dir, "host-1", jA1.jobId).status === "completed", 5_000, "jA1 done");

  const jobsJson = JSON.parse(readFileSync(join(dir, "accounts-refresh-jobs.json"), "utf8"));
  jobsJson.jobs[jA1.jobId].completedAtMs = Date.now() - 16 * 60_000;
  writeFileSync(join(dir, "accounts-refresh-jobs.json"), JSON.stringify(jobsJson));
  assert.throws(() => getRefreshJobStatus(dir, "host-1", jA1.jobId), { code: "JOB_NOT_FOUND" });

  // 4) disable -> enable before spawn-gate rejects old epoch with 0 spawns
  const pauseFile = join(dir, "epoch.pause");
  const readyFile = join(dir, "epoch.ready");
  const childRunner = join(dir, "epoch-child.mjs");
  writeFileSync(pauseFile, "1");
  writeFileSync(
    childRunner,
    `
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const out = await probeAccountUsage(${JSON.stringify(dir)}, "a2", { mode: "manual", bypassThrottle: true });
process.stdout.write(JSON.stringify(out) + "\\n");
`,
  );
  const logsBeforeEpoch = readLog(logFile).length;
  const epochChild = spawn(process.execPath, [childRunner], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile,
      AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile,
    },
  });
  let epochOut = "";
  epochChild.stdout.on("data", (d) => { epochOut += d.toString(); });
  await waitFor(() => existsSync(readyFile), 5_000, "epoch pause ready");
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: true });
  unlinkSync(pauseFile);
  await new Promise((r) => epochChild.once("close", r));
  assert.equal(JSON.parse(epochOut.trim()).result, "skipped");
  assert.equal(readLog(logFile).length, logsBeforeEpoch);

  // 5) Mid-probe disable discards result without overwriting accounts-usage.json
  const midHold = join(dir, "mid.hold");
  writeFileSync(midHold, "1");
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile: midHold, payloadByLabel: { a2: usageJson(0.1) } }));
  const pMid = probeAccountUsage(dir, "a2", { mode: "manual", bypassThrottle: true });
  await waitFor(() => readLog(logFile).length === logsBeforeEpoch + 1, 5_000, "mid probe spawned");
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  unlinkSync(midHold);
  const midOut = await pMid;
  assert.equal(midOut.result, "skipped");
  assert.equal(midOut.reason, "DISABLED");
  assert.equal(readAccountsUsage(dir).accounts.a2, undefined);
});

test("live switchThreshold integration via ACP bridge picks below-threshold sibling after /usage probe", async (t) => {
  const dir = setupPool(t, ["a1", "a2"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
  const bin = join(dir, "fake-acp-bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`);
  chmodSync(bin, 0o755);

  const ctlFile = join(dir, "acp-ctl.json");
  const transcript = join(dir, "acp-tx.ndjson");
  writeFileSync(
    ctlFile,
    JSON.stringify({
      modelsByLabel: {
        a1: [["gemini-4-neon", "Gemini 4 Neon"]],
        a2: [["gemini-4-neon", "Gemini 4 Neon"]],
      },
      usageByLabel: {
        a1: usageJson(0.01),
        a2: usageJson(0.85),
      },
    }),
  );

  const savedEnv = {
    AGY_PATH: process.env.AGY_PATH,
    AGY_CLIPROXY: process.env.AGY_CLIPROXY,
    AGY_FAKE_CONTROL: process.env.AGY_FAKE_CONTROL,
    AGY_FAKE_TRANSCRIPT: process.env.AGY_FAKE_TRANSCRIPT,
    AGY_TRANSPORT: process.env.AGY_TRANSPORT,
  };
  process.env.AGY_PATH = bin;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_FAKE_CONTROL = ctlFile;
  process.env.AGY_FAKE_TRANSCRIPT = transcript;
  delete process.env.AGY_TRANSPORT;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await probeAccountUsage(dir, "a1", { mode: "manual" });
  await probeAccountUsage(dir, "a2", { mode: "manual" });
  mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: "first" });

  const bridgeUrl = new URL("./dist/host.js", import.meta.url).href;
  const runner = join(dir, "bridge-runner.mjs");
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(bridgeUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dir)}, tempDir: ${JSON.stringify(dir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => { if (line.trim()) bridge.handleLine(line); });
rl.on("close", () => { bridge.onClose?.(); process.exit(0); });
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });
  const msgs = [];
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => {
    try { msgs.push(JSON.parse(l)); } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2, client: { name: "test", version: "1" }, grammarVersions: [2, 3] } });
  await waitFor(() => msgs.some((m) => m.id === 1), 10_000, "bridge init");
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/start",
    params: {
      threadId: "t-thresh",
      cwd: ws,
      options: { model: "gemini-4-neon", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null },
      instructionMode: "append",
    },
  });
  await waitFor(() => msgs.some((m) => m.id === 2), 10_000, "thread/start reply");
  const startReply = msgs.find((m) => m.id === 2);
  assert.equal(startReply?.error, undefined, `thread/start failed: ${JSON.stringify(startReply)}`);
  const txLines = existsSync(transcript)
    ? readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const startedHome = txLines.find((l) => l.method === "session/new")?.home;
  assert.equal(startedHome, "a2", `txLines=${JSON.stringify(txLines)}`);
});

test("HOME replacement and satellite install change update usage snapshot and meta bindings without permanent UNAVAILABLE", async (t) => {
  const { readHomeFingerprint, readUsageMetaBindings } = await import("./src/pool-files.ts");
  const dir = setupPool(t, ["a1"]);
  const { wrapper, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  const savedCliproxy = process.env.AGY_CLIPROXY;
  process.env.AGY_PATH = wrapper;
  process.env.AGY_CLIPROXY = "0";
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
    if (savedCliproxy === undefined) delete process.env.AGY_CLIPROXY;
    else process.env.AGY_CLIPROXY = savedCliproxy;
  });

  // 1) Initial probe with an extra custom window (so we can verify it is NOT carried over on binding change)
  const future5h = new Date(Date.now() + 5 * 3_600_000).toISOString();
  const initialPayload = usageJson(0.8, 0.8);
  initialPayload.command.data.groups[0].buckets.push({
    id: "custom-old-home-bucket",
    remaining_fraction: 0.5,
    reset_time: future5h,
  });
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: initialPayload } }));
  const first = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(first.result, "updated");
  assert.equal(readAccountsUsage(dir).accounts.a1.groups.gemini.length, 3);
  const oldFp = readHomeFingerprint(dir, "a1");
  assert.ok(oldFp !== null);
  assert.equal(readUsageMetaBindings(dir).a1.homeFp, oldFp);

  // 2) Replace HOME directory (new inode/birthtime/token) without invalidating accounts-usage-meta.json manually
  const a1Home = join(dir, "accounts", "a1");
  rmSync(a1Home, { recursive: true, force: true });
  const a1Cli = join(a1Home, ".gemini", "antigravity-cli");
  mkdirSync(a1Cli, { recursive: true });
  writeFileSync(join(a1Cli, "antigravity-oauth-token"), "tok-a1-replaced");
  const newFp = readHomeFingerprint(dir, "a1");
  assert.notEqual(newFp, oldFp, "replaced HOME directory has a new fingerprint");

  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.4, 0.7) } }));
  const afterHomeReplace = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(afterHomeReplace.result, "updated", "probe after HOME replacement must succeed, not stick in skipped/UNAVAILABLE");
  assert.equal(readUsageMetaBindings(dir).a1.homeFp, newFp, "meta binding updated to new homeFp");
  const afterHomeRec = readAccountsUsage(dir).accounts.a1;
  assert.equal(afterHomeRec.groups.gemini.length, 2, "old HOME custom window must NOT be carried over");
  assert.ok(Math.abs(afterHomeRec.groups.gemini[0].utilization - 0.6) < 1e-6);

  // 3) Satellite install change via keeper-style accounts-state.json replacement
  writeFileSync(
    join(dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: {
        main: { bin: wrapper },
        alt1: { bin: wrapper },
        alt2: { bin: wrapper },
      },
    }),
  );
  writeFileSync(join(dir, "pool-satellite"), "1\n");

  // Simulate keeper delivering install: "alt1" while accounts-usage-meta.json still records install: null
  const state1 = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  state1.accounts.a1.install = "alt1";
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(state1));

  // First test recordUsageError after binding change: records error, updates binding, and drops old windows
  writeFileSync(ctlFile, JSON.stringify({ mode: "fail" }));
  const errOnSat = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(errOnSat.result, "failed");
  assert.equal(errOnSat.reason, "PROBE_FAILED");
  assert.equal(readUsageMetaBindings(dir).a1.install, "alt1", "error path also updates meta binding");
  assert.deepEqual(readAccountsUsage(dir).accounts.a1.groups, {}, "error after binding change drops old windows");
  assert.equal(readAccountsUsage(dir).accounts.a1.failureCount, 1);

  // Now simulate keeper delivering install: "alt2" and run a successful probe
  const state2 = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  state2.accounts.a1.install = "alt2";
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify(state2));
  writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: { a1: usageJson(0.95, 0.9) } }));
  const afterSatInstall = await probeAccountUsage(dir, "a1", { mode: "manual", bypassThrottle: true });
  assert.equal(afterSatInstall.result, "updated", "probe after satellite install change must succeed");
  assert.equal(readUsageMetaBindings(dir).a1.install, "alt2", "meta binding updated to alt2");
  assert.equal(readAccountsUsage(dir).accounts.a1.groups.gemini.length, 2);
  assert.ok(Math.abs(readAccountsUsage(dir).accounts.a1.groups.gemini[0].utilization - 0.05) < 1e-6);
});

// ---------------------------------------------------------------------------
// The reconciliation predicate (§3.2 «Сверка и снятие квотных сроков», §4.1, §4.2): the probe and the
// reconciliation follow main's isQuotaCooldownOnly; an applied reconciliation
// zeroes an own whole timer whatever the coverage; an open eligibility window
// or parking leaves the record alone.
// ---------------------------------------------------------------------------

const { canProbeQuotaUsage } = await import("./src/pool-usage.ts");
const { loadLedger, reconcileAccountQuotaCooldown, markAccountCooldown, markAccountIneligible } =
  await import("./src/accounts.ts");
const { parseAgyUsageQuota } = await import("./src/agy-cli.ts");
const QUOTA_3P = "⚠ 5-hour third-party usage limit reached";
const LOCATION = "User location is not supported for the API use.";

function migratedPool(t, record) {
  resetInMemoryUsageProbeState();
  const dir = mkdtempSync(join(tmpdir(), "agy-probe-h5-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "accounts", "x", ".gemini", "antigravity-cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "antigravity-oauth-token"), "secret-refresh-token-x");
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts: { x: {
    cooldownUntilMs: 0, lastUsedMs: 5, lastError: null, ...record,
  } } }));
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
  return dir;
}
const sharedX = (dir) => JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8")).accounts.x;

test("the reconciliation predicate — an own whole timer is zeroed by an applied reconciliation; eligibility and parking are left alone", async (t) => {
  const savedAgyPath = process.env.AGY_PATH;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  const now = Date.now();
  const G = now + 3_600_000, P = now + 7_200_000, C = now + 10_800_000;
  const own = { cooldownUntilMs: C, quotaCooldowns: { gemini: G, "3p": P }, lastError: QUOTA_3P };

  // (1) Full coverage of both groups: probe admitted, whole and both groups zero.
  for (const coverage of ["both", "gemini only"]) {
    const dir = migratedPool(t, own);
    assert.equal(sharedX(dir).wholeAccountCooldownUntilMs, C, "migrated own whole timer");
    const { wrapper, ctlFile } = makeFakeProbeBin(dir);
    process.env.AGY_PATH = wrapper;
    writeFileSync(ctlFile, JSON.stringify({ payloadByLabel: {
      x: usageJson(0.9, 0.9, coverage === "both" ? {} : { omit3p: true }),
    } }));
    assert.equal(canProbeQuotaUsage(dir, "x"), true, `${coverage}: the probe is admitted`);
    const at = Date.now();
    const res = await probeAccountUsage(dir, "x", { mode: "manual", bypassThrottle: true, jitterMs: 0 });
    assert.equal(res.ok, true, `${coverage}: probe ${JSON.stringify(res)}`);
    assert.equal(res.cooldownChanged, true);
    const x = sharedX(dir);
    assert.equal(x.wholeAccountCooldownUntilMs, 0, `${coverage}: whole zero regardless of coverage`);
    assert.equal(x.quotaCooldowns?.gemini ?? 0, 0, `${coverage}: gemini covered and lifted`);
    if (coverage === "both") {
      assert.equal(x.quotaCooldowns?.["3p"] ?? 0, 0);
      assert.equal(x.cooldownUntilMs, 0, "compatible aggregate zero");
      assert.equal(x.lastError, null);
    } else {
      assert.equal(x.quotaCooldowns["3p"], P, "the uncovered group is not shortened");
      assert.equal(x.cooldownUntilMs, P);
    }
    assert.ok(x.lastUsedMs >= at, `${coverage}: lastUsedMs = max(lastUsedMs, now)`);
  }

  // (2) location: 3P quota until P, then a location refusal on Gemini until L < P.
  {
    const L = now + 1_800_000;
    const dir = migratedPool(t, {});
    // Recreate the location case on v1 first, then migrate (§3.2 example).
    writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts: { x: {
      cooldownUntilMs: 0, lastUsedMs: 5, lastError: null } } }));
    const v1 = loadLedger(dir);
    markAccountQuotaCooldown(v1, "x", P, QUOTA_3P, "claude-sonnet");
    markAccountCooldown(v1, "x", L, LOCATION);
    markAccountIneligible(v1, "x");
    saveLedger(dir, v1);
    mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
    const before = sharedX(dir);
    assert.deepEqual([before.wholeAccountCooldownUntilMs, before.quotaCooldowns.gemini, before.quotaCooldowns["3p"]], [0, L, P]);
    const { wrapper, logFile } = makeFakeProbeBin(dir);
    process.env.AGY_PATH = wrapper;
    assert.equal(canProbeQuotaUsage(dir, "x"), false, "(2) the probe is not admitted inside the eligibility window");
    const res = await probeAccountUsage(dir, "x", { mode: "manual", bypassThrottle: true });
    assert.equal(res.ok, false, "(2) the manual probe is skipped");
    assert.equal(readLog(logFile).length, 0, "(2) no /usage launch");
    const snapshot = parseAgyUsageQuota(JSON.stringify(usageJson(0.9, 0.9)), Date.now(), 30 * 60_000);
    assert.equal(snapshot.groups.gemini.state, "usable");
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", snapshot, 0, Date.now()), false, "(2) direct reconcile skips");
    saveLedger(dir, ledger);
    assert.deepEqual(sharedX(dir), before, "(2) groups, whole and versions unchanged");
  }

  // (3) An own whole timer inside the eligibility window, and a parked record.
  for (const [name, extra] of [["eligibility window", { ineligibleAtMs: now, lastError: LOCATION }],
    ["parked", { parkedReason: "auth-dead" }]]) {
    const dir = migratedPool(t, { ...own, ...extra });
    const before = sharedX(dir);
    assert.equal(canProbeQuotaUsage(dir, "x"), false, `(3) ${name}: no probe`);
    const snapshot = parseAgyUsageQuota(JSON.stringify(usageJson(0.9, 0.9)), Date.now(), 30 * 60_000);
    const ledger = loadLedger(dir);
    assert.equal(reconcileAccountQuotaCooldown(ledger, "x", snapshot, 0, Date.now()), false, `(3) ${name}: reconcile skips`);
    saveLedger(dir, ledger);
    assert.deepEqual(sharedX(dir), before, `(3) ${name}: unchanged`);
  }
});

// ---------------------------------------------------------------------------
// A pool transaction that fails mid-probe (BUSY / IO_ERROR). The failure is
// injected by a second process holding the pool lock database: a SHARED
// (read) lock lets a writer BEGIN but makes its COMMIT fail BUSY; a RESERVED
// (write) lock makes the writer's BEGIN IMMEDIATE fail BUSY. Every lock is
// released on a signal (the probe's own failure log, or its process exit),
// never after a fixed pause.
// ---------------------------------------------------------------------------

/** Start a process holding the pool lock database: `kind` "read" | "write". */
async function holdPoolLock(t, dir, kind) {
  const ready = join(dir, `lock-${kind}.ready`);
  const hold = join(dir, `lock-${kind}.hold`);
  const script = join(dir, `lock-holder-${kind}.mjs`);
  writeFileSync(hold, "1");
  writeFileSync(
    script,
    `
import { DatabaseSync } from "node:sqlite";
import { existsSync, writeFileSync } from "node:fs";
const db = new DatabaseSync(${JSON.stringify(join(dir, "accounts-state.lock.sqlite"))});
db.exec("PRAGMA busy_timeout = 5000");
${
  kind === "read"
    ? `db.exec("BEGIN"); db.prepare("SELECT count(*) AS n FROM sqlite_master").get();`
    : `db.exec("BEGIN IMMEDIATE");`
}
writeFileSync(${JSON.stringify(ready)}, "1");
while (existsSync(${JSON.stringify(hold)})) await new Promise((r) => setTimeout(r, 5));
db.exec("COMMIT");
db.close();
`,
  );
  const proc = spawn(process.execPath, [script], { stdio: "ignore" });
  const closed = new Promise((r) => proc.once("close", r));
  const release = () => {
    try { unlinkSync(hold); } catch {}
  };
  t.after(async () => {
    release();
    await closed;
  });
  await waitFor(() => existsSync(ready), 10_000, `${kind} lock held`);
  return { release, closed };
}

/** Pids of running (non-zombie) processes whose command line mentions `needle`. */
function runningWithCmdline(needle) {
  const pids = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let cmd;
    try {
      cmd = readFileSync(`/proc/${name}/cmdline`, "utf8");
    } catch {
      continue;
    }
    if (cmd.includes(needle) && !pidNotRunning(Number(name))) pids.push(Number(name));
  }
  return pids;
}

function slotRowCount(dir) {
  let db;
  try {
    db = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    return db.prepare("SELECT count(*) AS n FROM usage_probe_slot").get().n;
  } finally {
    db?.close();
  }
}

/** Run one probe (or a lazy schedule) in a separate process; `log` lines go to a file. */
function startProbeRunner(t, dir, { lazy = false, env = {} } = {}) {
  const runner = join(dir, lazy ? "lazy-runner.mjs" : "probe-runner.mjs");
  const probeLog = join(dir, lazy ? "lazy-runner.log" : "probe-runner.log");
  writeFileSync(probeLog, "");
  const poolUsage = JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href);
  const poolRouting = JSON.stringify(new URL("./src/pool-routing.ts", import.meta.url).href);
  writeFileSync(
    runner,
    lazy
      ? `
import { appendFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { scheduleLazyUsageProbe } from ${poolUsage};
import { readAccountsUsage } from ${poolRouting};
const dir = ${JSON.stringify(dir)};
const log = (m) => appendFileSync(${JSON.stringify(probeLog)}, m + "\\n");
scheduleLazyUsageProbe(dir, { log });
const slotFree = () => {
  const db = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout = 1000"); return db.prepare("SELECT count(*) AS n FROM usage_probe_slot").get().n === 0; }
  catch { return false; } finally { db.close(); }
};
const deadline = Date.now() + 30_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 20));
  if (readAccountsUsage(dir).accounts.a1?.lastResult === "error" && slotFree()) {
    process.stdout.write(JSON.stringify({ alive: true, errorCode: readAccountsUsage(dir).accounts.a1.errorCode }) + "\\n");
    process.exit(0);
  }
}
process.exit(3);
`
      : `
import { appendFileSync } from "node:fs";
import { probeAccountUsage } from ${poolUsage};
const log = (m) => appendFileSync(${JSON.stringify(probeLog)}, m + "\\n");
const out = await probeAccountUsage(${JSON.stringify(dir)}, "a1", { mode: "manual", log });
process.stdout.write(JSON.stringify(out) + "\\n");
process.exit(0);
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => { stdout += d.toString(); });
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  let exitCode;
  const closed = new Promise((r) => proc.once("close", (code) => { exitCode = code; r(); }));
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });
  return {
    pid: proc.pid,
    probeLog,
    closed,
    exited: () => exitCode !== undefined,
    result: () => ({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }),
    logged: (needle) => readFileSync(probeLog, "utf8").includes(needle),
  };
}

/** Kill fake probe processes a failing variant may leave behind. */
function reapProbeChildren(t, dir) {
  t.after(() => {
    for (const pid of runningWithCmdline(join(dir, "fake-probe.mjs"))) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });
}

test("a failed commit of the spawn transaction resolves PROBE_FAILED and kills the started probe child before the slot is freed", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  reapProbeChildren(t, dir);
  // The probe child would run until this file goes away, and it ignores
  // SIGTERM: only the SIGKILL after the grace ends it, so a slot released
  // without waiting for the tree leaves it running once the probe returns.
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(
    ctlFile,
    JSON.stringify({ mode: "hold-until-file", holdFile, ignoreSigterm: true, payloadByLabel: { a1: usageJson(0.9) } }),
  );

  const pauseFile = join(dir, "spawn.pause");
  const readyFile = join(dir, "spawn.ready");
  writeFileSync(pauseFile, "1");
  const run = startProbeRunner(t, dir, {
    env: { AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile, AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile },
  });
  await waitFor(() => existsSync(readyFile), 10_000, "the probe reached its spawn gate");
  // A reader holds the lock: the spawn transaction begins, spawns, records
  // child_pid, and then its COMMIT fails BUSY — the row is rolled back.
  const lock = await holdPoolLock(t, dir, "read");
  unlinkSync(pauseFile);
  await waitFor(
    () => run.logged(`quota probe for a1: failed`) || run.exited(),
    20_000,
    "the probe reports its failed transaction (or its process exits)",
  );
  lock.release();
  await run.closed;
  const res = run.result();
  assert.equal(res.exitCode, 0, `the probe process exits normally: ${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout), {
    ok: false,
    result: "failed",
    reason: "PROBE_FAILED",
    cooldownChanged: false,
    cooldownLifted: false,
  });
  assert.equal(readLog(logFile).length, 1, "the probe child was started before the commit failed");
  assert.deepEqual(
    runningWithCmdline(join(dir, "fake-probe.mjs")),
    [],
    "the started probe child is killed: no /usage keeps running behind a released slot",
  );
  assert.equal(slotRowCount(dir), 0, "the slot is released");
  assert.equal(readAccountsUsage(dir).accounts.a1?.errorCode, "PROBE_FAILED", "recorded like any failed probe");
});

test("a busy transaction while applying the /usage result resolves PROBE_FAILED instead of rejecting", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  reapProbeChildren(t, dir);
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9) } }));

  const run = startProbeRunner(t, dir);
  await waitFor(() => readLog(logFile).length === 1, 10_000, "the probe child runs");
  // A writer holds the lock while /usage answers: the result transaction's
  // BEGIN IMMEDIATE fails BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(holdFile);
  await waitFor(
    () => run.logged(`quota probe for a1: failed`) || run.exited(),
    20_000,
    "the probe reports its failed transaction (or its process exits)",
  );
  lock.release();
  await run.closed;
  const res = run.result();
  assert.equal(res.exitCode, 0, `the probe process exits normally: ${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.result, "failed");
  assert.equal(out.reason, "PROBE_FAILED");
  const rec = readAccountsUsage(dir).accounts.a1;
  assert.equal(rec?.lastResult, "error", "the unapplied result is recorded as a failed probe");
  assert.equal(rec?.errorCode, "PROBE_FAILED");
  assert.equal(slotRowCount(dir), 0, "the slot is released");
});

test("a lazy probe whose transaction fails leaves its process running (no unhandled rejection)", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  reapProbeChildren(t, dir);
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9) } }));

  const run = startProbeRunner(t, dir, { lazy: true });
  await waitFor(() => readLog(logFile).length === 1, 10_000, "the lazy probe child runs");
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(holdFile);
  await waitFor(
    () => run.logged(`quota probe for a1: failed`) || run.exited(),
    20_000,
    "the lazy probe reports its failed transaction (or its process exits)",
  );
  lock.release();
  await run.closed;
  const res = run.result();
  assert.equal(res.exitCode, 0, `the process survives the failed lazy probe: ${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout), { alive: true, errorCode: "PROBE_FAILED" });
});

/** Start the provider bridge in its own process (ACP transport). */
async function startAcpBridge(t, dir, env) {
  const bridgeUrl = new URL("./dist/host.js", import.meta.url).href;
  const runner = join(dir, "acp-bridge-runner.mjs");
  writeFileSync(
    runner,
    `
import { createInterface } from "node:readline";
import { experimental_providerBridge as bridge } from ${JSON.stringify(bridgeUrl)};
bridge.start({ pluginId: "provider-agy", dataDir: ${JSON.stringify(dir)}, tempDir: ${JSON.stringify(dir)} });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => { if (line.trim()) bridge.handleLine(line); });
rl.on("close", () => { bridge.onClose?.(); process.exit(0); });
`,
  );
  const baseEnv = { ...process.env };
  delete baseEnv.AGY_TRANSPORT;
  const proc = spawn(process.execPath, [runner], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...baseEnv, AGY_CLIPROXY: "0", ...env },
  });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  let exitCode;
  const closed = new Promise((r) => proc.once("close", (code) => { exitCode = code; r(); }));
  const stop = async () => {
    if (exitCode === undefined) {
      try { proc.kill("SIGTERM"); } catch {}
      await closed;
    }
  };
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const msgs = [];
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => {
    try { msgs.push(JSON.parse(l)); } catch {}
  });
  const send = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2, client: { name: "test", version: "1" }, grammarVersions: [2, 3] } });
  await waitFor(() => msgs.some((m) => m.id === 1), 10_000, "bridge init");
  return { msgs, send, stop, exited: () => exitCode !== undefined, stderr: () => stderr };
}

function makeFakeAcpBin(dir) {
  const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
  const bin = join(dir, "fake-acp-bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const startParams = (threadId, ws) => ({
  threadId,
  cwd: ws,
  options: { model: "gemini-4-neon", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null },
  instructionMode: "append",
});

test("thread/start answers when the quota reconciliation before it fails on a busy pool, the same way as a start without reconciliation", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  writeFileSync(
    ctlFile,
    JSON.stringify({ modelsByLabel: { a1: [["gemini-4-neon", "Gemini 4 Neon"]] }, usageByLabel: { a1: usageJson(0.9) } }),
  );
  // The only account is quota-cooled: thread/start reconciles it via /usage first.
  const ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", Date.now() + 3_600_000, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  const pauseFile = join(dir, "usage-spawn.pause");
  const readyFile = join(dir, "usage-spawn.ready");
  writeFileSync(pauseFile, "1");
  const wrapperLog = join(dir, "acp-wrapper.log");
  const logged = (needle) => existsSync(wrapperLog) && readFileSync(wrapperLog, "utf8").includes(needle);
  const b = await startAcpBridge(t, dir, {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: join(dir, "acp-tx.ndjson"),
    AGY_TEST_USAGE_SPAWN_PAUSE_FILE: pauseFile,
    AGY_TEST_USAGE_SPAWN_READY_FILE: readyFile,
  });

  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-busy", ws) });
  await waitFor(() => existsSync(readyFile), 15_000, "the reconciling probe reached its spawn gate");
  // A writer holds the pool lock through the probe and through the
  // reconciliation's own owner read: both fail BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(pauseFile);
  await waitFor(
    () => logged("thread/start: quota reconciliation failed") || b.exited() || b.msgs.some((m) => m.id === 2),
    30_000,
    "the reconciliation fails (or the bridge exits)",
  );
  lock.release();
  await waitFor(() => b.msgs.some((m) => m.id === 2) || b.exited(), 15_000, "thread/start reply (or bridge exit)");
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 2);
  assert.ok(reply !== undefined, "thread/start is answered");
  assert.ok(logged("quota probe for a1: failed"), "the probe itself failed on the busy pool");

  // Control: the probe TTL now skips reconciliation, so this start takes the
  // plain path; both starts answer alike.
  b.send({ jsonrpc: "2.0", id: 3, method: "thread/start", params: startParams("t-plain", ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 3), 15_000, "control thread/start reply");
  const control = b.msgs.find((m) => m.id === 3);
  const shape = (m) =>
    m.error !== undefined
      ? { error: { code: m.error.code, dataCode: m.error.data?.code ?? null } }
      : { result: Object.keys(m.result ?? {}).sort() };
  assert.deepEqual(shape(reply), shape(control), "the failed reconciliation answers like a start without it");
  await b.stop();
});

test("a quota refusal marks the targeted-probe TTL: within it, thread/start runs no /usage for that account and a lagging /usage cannot lift the cooldown", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  const transcript = join(dir, "acp-tx.ndjson");
  writeFileSync(
    ctlFile,
    JSON.stringify({
      modelsByLabel: { a1: [["gemini-4-neon", "Gemini 4 Neon"]] },
      modeByLabel: { a1: "quota-always" },
      // A /usage that lags behind the refusal: it still reports capacity.
      usageByLabel: { a1: usageJson(0.9) },
      recordUsageProbe: true,
    }),
  );
  const b = await startAcpBridge(t, dir, {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: transcript,
    AGY_FAKE_QUOTA_MSG: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48h0m0s.",
    AGY_QUOTA_PROBE_TTL_MS: "600000",
    AGY_AUTO_RETRY_MAX: "0",
  });
  const usageProbes = () =>
    (existsSync(transcript) ? readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
      .filter((l) => l.__usage === true && l.home === "a1");
  const deltas = (tid) =>
    b.msgs
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params?.deltas ?? []);

  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-ttl", ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 2), 15_000, "thread/start reply");
  const ptid = b.msgs.find((m) => m.id === 2).result?.providerThreadId;
  assert.ok(ptid, `thread/start succeeds: ${JSON.stringify(b.msgs.find((m) => m.id === 2))}`);
  // The session start may run one lazy (not targeted) /usage; let it land
  // before the refusal, so only later probes are counted.
  await waitFor(() => readAccountsUsage(dir).accounts.a1 !== undefined || usageProbes().length === 0, 10_000, "lazy /usage settled");
  await waitFor(() => slotRowCount(dir) === 0, 10_000, "no probe in flight");
  const probesBefore = usageProbes().length;

  b.send({
    jsonrpc: "2.0",
    id: 3,
    method: "turn/start",
    params: {
      threadId: "t-ttl",
      providerThreadId: ptid,
      input: [{ type: "text", text: "hello", mentions: [] }],
      clientRequestId: "creq_qqqqqqqqqq",
      options: startParams("t-ttl", ws).options,
    },
  });
  await waitFor(() => deltas("t-ttl").some((d) => d.kind === "turn.boundary"), 15_000, "the refused turn settles");
  const cooled = () => (loadPoolLedger(dir).accounts.a1?.quotaCooldowns?.gemini ?? 0) > Date.now();
  assert.ok(cooled(), "the refusal cooled a1");

  b.send({ jsonrpc: "2.0", id: 4, method: "thread/start", params: startParams("t-ttl-2", ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 4), 15_000, "second thread/start reply");
  assert.equal(usageProbes().length, probesBefore, `no /usage for a1 within the TTL of its refusal: ${JSON.stringify(usageProbes().slice(probesBefore))}`);
  assert.ok(cooled(), "the cooldown is not lifted by a lagging /usage");
  assert.equal(b.exited(), false);
  await b.stop();
});

// ---------------------------------------------------------------------------
// A `/usage` reconciliation that fails after its probe applied a result: the
// owner read-back runs on a busy pool. The bridge pauses right after the
// probe (ready file), a second process takes the pool lock, and the read
// fails BUSY. The request continues the way it does without reconciliation.
// ---------------------------------------------------------------------------

/** A pool of one quota-cooled account a1 whose /usage confirms the exhaustion. */
function cooledPoolWithExhaustedUsage(t) {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  writeFileSync(
    ctlFile,
    JSON.stringify({ modelsByLabel: { a1: [["gemini-4-neon", "Gemini 4 Neon"]] }, usageByLabel: { a1: usageJson(0) } }),
  );
  const coolA1 = () => {
    const ledger = loadPoolLedger(dir);
    markAccountQuotaCooldown(ledger, "a1", Date.now() + 3_600_000, "⚠ Individual quota reached.", "gemini-4-neon");
    saveLedger(dir, ledger);
  };
  const pauseFile = join(dir, "reconcile.pause");
  const readyFile = join(dir, "reconcile.ready");
  const wrapperLog = join(dir, "acp-wrapper.log");
  const logged = (needle) => existsSync(wrapperLog) && readFileSync(wrapperLog, "utf8").includes(needle);
  const env = {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: join(dir, "acp-tx.ndjson"),
    AGY_TEST_RECONCILE_RESULT_PAUSE_FILE: pauseFile,
    AGY_TEST_RECONCILE_RESULT_READY_FILE: readyFile,
    AGY_AUTO_RETRY_MAX: "0",
  };
  /** Arm the pause; the next reconciliation stops after its probe. */
  const arm = () => {
    try { unlinkSync(readyFile); } catch {}
    writeFileSync(pauseFile, "1");
  };
  /**
   * Hold the pool lock across the owner read-back until the failure is
   * logged — or, with `untilReplied`, also across the continuation until the
   * request is answered.
   */
  const failReadBack = async (b, needle, replied, { untilReplied = false } = {}) => {
    await waitFor(() => existsSync(readyFile) || b.exited(), 15_000, "the reconciling probe applied its result");
    const lock = await holdPoolLock(t, dir, "write");
    unlinkSync(pauseFile);
    await waitFor(
      () => (untilReplied ? replied() : logged(needle) || replied()) || b.exited(),
      30_000,
      untilReplied ? "the request is answered (or the bridge exits)" : "the reconciliation fails (or the bridge exits)",
    );
    lock.release();
    await lock.closed;
  };
  return { dir, ws, env, coolA1, arm, failReadBack, logged };
}

const replyShape = (m) =>
  m.error !== undefined
    ? { error: { code: m.error.code, dataCode: m.error.data?.code ?? null } }
    : { result: Object.keys(m.result ?? {}).sort() };

test("thread/resume answers when the quota reconciliation fails on a busy pool after its probe, the same way as a resume without reconciliation", async (t) => {
  const p = cooledPoolWithExhaustedUsage(t);
  writeFileSync(
    join(p.dir, "conversations-state.json"),
    JSON.stringify({ conversations: { "conv-resume-a": "a1", "conv-resume-b": "a1" } }) + "\n",
  );
  p.coolA1();
  const b = await startAcpBridge(t, p.dir, p.env);
  const resume = (id, threadId, conv) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "thread/resume",
      params: { ...startParams(threadId, p.ws), providerThreadId: conv },
    });

  p.arm();
  resume(2, "t-resume-busy", "conv-resume-a");
  await p.failReadBack(b, "quota probe for a1: reconciled cooldown (owner read-back failed", () => b.msgs.some((m) => m.id === 2));
  await waitFor(() => b.msgs.some((m) => m.id === 2) || b.exited(), 15_000, "thread/resume reply (or bridge exit)");
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 2);
  assert.ok(reply !== undefined, "thread/resume is answered");
  assert.ok(p.logged("quota probe for a1: reconciled cooldown (owner read-back failed"), "the owner read-back failed on the busy pool");
  assert.ok(!p.logged("thread/resume: quota reconciliation failed"), "a failed read-back for the log line does not fail the reconciliation");

  // Control: the probe TTL now skips reconciliation, so this resume takes
  // the plain path; both resumes answer alike.
  resume(3, "t-resume-plain", "conv-resume-b");
  await waitFor(() => b.msgs.some((m) => m.id === 3), 15_000, "control thread/resume reply");
  assert.deepEqual(replyShape(reply), replyShape(b.msgs.find((m) => m.id === 3)), "the failed reconciliation answers like a resume without it");
  await b.stop();
});

test("thread/resume whose continuation after a failed reconciliation also meets the busy pool is answered with an error, as for a handler that throws", async (t) => {
  const p = cooledPoolWithExhaustedUsage(t);
  writeFileSync(
    join(p.dir, "conversations-state.json"),
    JSON.stringify({ conversations: { "conv-resume-a": "a1" } }) + "\n",
  );
  p.coolA1();
  const b = await startAcpBridge(t, p.dir, p.env);
  p.arm();
  b.send({
    jsonrpc: "2.0",
    id: 2,
    method: "thread/resume",
    params: { ...startParams("t-resume-busy2", p.ws), providerThreadId: "conv-resume-a" },
  });
  // The lock stays held through the continuation: its owner read fails too.
  await p.failReadBack(b, "", () => b.msgs.some((m) => m.id === 2), { untilReplied: true });
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 2);
  assert.ok(reply !== undefined, "thread/resume is answered");
  assert.equal(reply.error?.code, -32000, `answered like a handler that throws: ${JSON.stringify(reply)}`);
  assert.match(reply.error?.message ?? "", /agy wrapper failed while handling thread\/resume/);
  assert.ok(p.logged("request thread/resume id=2 handler failed"), "the failure is logged as a handler failure");
  await b.stop();
});

test("turn/start settles when the quota reconciliation fails on a busy pool after its probe, the same way as a turn without reconciliation", async (t) => {
  const p = cooledPoolWithExhaustedUsage(t);
  const b = await startAcpBridge(t, p.dir, p.env);
  const deltas = (tid) =>
    b.msgs
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params?.deltas ?? []);
  // A turn on the cooled sole account fails out: the request is answered
  // and a settling provider.error (or a boundary) ends the turn.
  const settles = (tid) =>
    deltas(tid)
      .filter((d) => d.kind === "turn.boundary" || (d.kind === "provider.error" && d.settlesTurn === true))
      .map((d) => (d.kind === "turn.boundary" ? ["boundary", d.status] : ["error", d.category, d.message]));
  const turn = (id, threadId, ptid) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId: ptid,
        input: [{ type: "text", text: "hello", mentions: [] }],
        clientRequestId: `creq_busy${id}`,
        options: startParams(threadId, p.ws).options,
      },
    });

  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-turn-busy", p.ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 2), 15_000, "thread/start reply");
  const ptid = b.msgs.find((m) => m.id === 2).result?.providerThreadId;
  assert.ok(ptid, `thread/start succeeds: ${JSON.stringify(b.msgs.find((m) => m.id === 2))}`);
  await waitFor(() => slotRowCount(p.dir) === 0, 10_000, "no lazy probe in flight");
  p.coolA1();

  p.arm();
  turn(3, "t-turn-busy", ptid);
  await p.failReadBack(b, "quota probe for a1: reconciled cooldown (owner read-back failed", () => b.msgs.some((m) => m.id === 3));
  await waitFor(
    () => (b.msgs.some((m) => m.id === 3) && settles("t-turn-busy").length >= 1) || b.exited(),
    15_000,
    "turn/start reply and its settling delta (or bridge exit)",
  );
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  assert.ok(p.logged("quota probe for a1: reconciled cooldown (owner read-back failed"), "the owner read-back failed on the busy pool");
  assert.ok(!p.logged("turn/start: quota reconciliation failed"), "a failed read-back for the log line does not fail the reconciliation");
  const reply = b.msgs.find((m) => m.id === 3);
  const settled = settles("t-turn-busy");
  assert.equal(settled.length, 1, `the turn settles once: ${JSON.stringify(settled)}`);

  // Control: within the probe TTL the next turn takes the plain path.
  turn(4, "t-turn-busy", ptid);
  await waitFor(
    () => b.msgs.some((m) => m.id === 4) && settles("t-turn-busy").length >= settled.length + 1,
    15_000,
    "control turn/start reply and its settling delta",
  );
  assert.deepEqual(replyShape(reply), replyShape(b.msgs.find((m) => m.id === 4)), "the turn is answered like a turn without reconciliation");
  assert.deepEqual(
    settled,
    settles("t-turn-busy").slice(settled.length),
    "the turn settles like a turn without reconciliation",
  );
  await b.stop();
});

test("a slot release that fails on a busy pool is taken back at the next slot capture by the same live process", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  reapProbeChildren(t, dir);
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9) } }));
  const firstDone = join(dir, "first.done");
  const gate = join(dir, "second.gate");
  writeFileSync(gate, "1");
  const probeLog = join(dir, "release-runner.log");
  const runner = join(dir, "release-runner.mjs");
  writeFileSync(
    runner,
    `
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const dir = ${JSON.stringify(dir)};
const log = (m) => appendFileSync(${JSON.stringify(probeLog)}, m + "\\n");
const first = await probeAccountUsage(dir, "a1", { mode: "manual", log });
writeFileSync(${JSON.stringify(firstDone + ".tmp")}, JSON.stringify(first));
renameSync(${JSON.stringify(firstDone + ".tmp")}, ${JSON.stringify(firstDone)});
while (existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 10));
const second = await probeAccountUsage(dir, "a1", { mode: "targeted", timeoutMs: 3000, log });
process.stdout.write(JSON.stringify(second) + "\\n");
process.exit(0);
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["ignore", "pipe", "pipe"],
    // The deferred release retry stays out of this test: only the reclaim at
    // the next slot capture can free the row here.
    env: { ...process.env, AGY_PATH: wrapper, AGY_TEST_USAGE_RELEASE_RETRY_BASE_MS: "600000" },
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => { stdout += d.toString(); });
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  let exitCode;
  const closed = new Promise((r) => proc.once("close", (code) => { exitCode = code; r(); }));
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });

  await waitFor(() => readLog(logFile).length === 1, 10_000, "the first probe child runs");
  // A writer holds the lock from the /usage answer until the first probe has
  // returned: its result transaction, its error record, and its slot release
  // all fail BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(holdFile);
  await waitFor(() => existsSync(firstDone) || exitCode !== undefined, 30_000, "the first probe returns");
  assert.equal(JSON.parse(readFileSync(firstDone, "utf8")).reason, "PROBE_FAILED");
  assert.equal(slotRowCount(dir), 1, "the failed release left the slot row of the live owner");
  lock.release();
  await lock.closed;

  unlinkSync(gate);
  await closed;
  assert.equal(exitCode, 0, stderr);
  const second = JSON.parse(stdout.trim());
  assert.equal(second.ok, true, `the next probe of the same process captures the slot: ${JSON.stringify(second)}`);
  assert.equal(readLog(logFile).length, 2, "the next probe ran /usage");
  assert.equal(slotRowCount(dir), 0, "the slot is free afterwards");
});

test("a slot release that fails on a busy pool is retried later, so the live owner does not hold the slot for other processes", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  reapProbeChildren(t, dir);
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.9) } }));
  const firstDone = join(dir, "first.done");
  const gate = join(dir, "owner.gate");
  writeFileSync(gate, "1");
  t.after(() => { try { unlinkSync(gate); } catch {} });
  const runner = join(dir, "retry-runner.mjs");
  writeFileSync(
    runner,
    `
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { probeAccountUsage } from ${JSON.stringify(new URL("./src/pool-usage.ts", import.meta.url).href)};
const first = await probeAccountUsage(${JSON.stringify(dir)}, "a1", { mode: "manual" });
writeFileSync(${JSON.stringify(firstDone + ".tmp")}, JSON.stringify(first));
renameSync(${JSON.stringify(firstDone + ".tmp")}, ${JSON.stringify(firstDone)});
// The owner stays alive and runs no further probe until the gate goes away.
while (existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 10));
process.exit(0);
`,
  );
  const proc = spawn(process.execPath, [runner], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, AGY_PATH: wrapper },
  });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  let exitCode;
  const closed = new Promise((r) => proc.once("close", (code) => { exitCode = code; r(); }));
  t.after(() => { try { proc.kill("SIGKILL"); } catch {} });

  await waitFor(() => readLog(logFile).length === 1, 10_000, "the probe child runs");
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(holdFile);
  await waitFor(() => existsSync(firstDone) || exitCode !== undefined, 30_000, "the probe returns");
  assert.equal(JSON.parse(readFileSync(firstDone, "utf8")).reason, "PROBE_FAILED", stderr);
  assert.equal(slotRowCount(dir), 1, "the failed release left the slot row of the live owner");
  lock.release();
  await lock.closed;

  await waitFor(() => slotRowCount(dir) === 0 || exitCode !== undefined, 20_000, "the deferred release frees the slot");
  assert.equal(exitCode, undefined, "the owner is still alive: the row was released, not taken from a dead owner");
  assert.equal(slotRowCount(dir), 0);
  unlinkSync(gate);
  await closed;
  assert.equal(exitCode, 0, stderr);
});

/** The committed slot row (owner, reservation and probe child), if any. */
function slotRow(dir) {
  let db;
  try {
    db = new DatabaseSync(join(dir, "accounts-state.lock.sqlite"), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    return (
      db
        .prepare("SELECT reservation_id, label, owner_pid, child_pid FROM usage_probe_slot WHERE slot_key = 1")
        .get() ?? null
    );
  } finally {
    db?.close();
  }
}

test("a live slot held by another process is never taken back: a lazy probe is throttled, a targeted probe waits for the holder, and the holder keeps its probe child", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const { wrapper, logFile, ctlFile } = makeFakeProbeBin(dir);
  const savedAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = wrapper;
  t.after(() => {
    if (savedAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = savedAgyPath;
  });
  reapProbeChildren(t, dir);
  const holdFile = join(dir, "probe.hold");
  writeFileSync(holdFile, "1");
  t.after(() => { try { unlinkSync(holdFile); } catch {} });
  writeFileSync(ctlFile, JSON.stringify({ mode: "hold-until-file", holdFile, payloadByLabel: { a1: usageJson(0.8) } }));

  // Process A holds the slot: its probe child runs until the hold file goes.
  const holder = startProbeRunner(t, dir);
  await waitFor(
    () => (committedSlotChildPid(dir) !== null && readLog(logFile).length === 1) || holder.exited(),
    10_000,
    "the holder recorded its running probe child",
  );
  const held = slotRow(dir);
  assert.ok(held !== null, `the holder owns the slot: ${JSON.stringify(holder.result())}`);
  assert.equal(held.owner_pid, holder.pid, "the slot row belongs to the holder process");
  const holderChild = held.child_pid;
  assert.equal(pidNotRunning(holderChild), false, "the holder's probe child runs");

  // This process is another live process of the host: its lazy probe skips
  // the busy slot at once.
  const lazy = await probeAccountUsage(dir, "a1", { mode: "lazy" });
  assert.deepEqual(
    lazy,
    { ok: false, result: "skipped", reason: "THROTTLED", cooldownChanged: false, cooldownLifted: false },
    "the lazy probe is throttled by the live slot",
  );
  assert.deepEqual(slotRow(dir), held, "the lazy probe leaves the holder's slot row alone");
  assert.equal(pidNotRunning(holderChild), false, "the lazy probe leaves the holder's probe child running");

  // A targeted probe waits for the holder. Its first slot check ran before
  // the call returned; let it poll the slot a few times more.
  let targetedSettled = false;
  const targeted = probeAccountUsage(dir, "a1", { mode: "targeted", ttlMs: 0, timeoutMs: 20_000 }).then((r) => {
    targetedSettled = true;
    return r;
  });
  const polls = readLog(logFile).length;
  for (let i = 0; i < 5; i++) {
    await sleep(50);
    assert.deepEqual(slotRow(dir), held, "the waiting targeted probe leaves the holder's slot row alone");
  }
  assert.equal(targetedSettled, false, "the targeted probe waits while the holder runs");
  assert.equal(pidNotRunning(holderChild), false, "the holder's probe child still runs");
  assert.equal(readLog(logFile).length, polls, "no /usage of its own while the holder runs");
  assert.equal(polls, 1, "only the holder's /usage ran");

  const released = Date.now();
  unlinkSync(holdFile);
  await holder.closed;
  const holderOut = JSON.parse(holder.result().stdout);
  assert.equal(holderOut.ok, true, `the holder's probe completes undisturbed: ${JSON.stringify(holder.result())}`);
  const out = await targeted;
  assert.equal(out.ok, true, `the targeted probe ends with the holder's result or its own probe after it: ${JSON.stringify(out)}`);
  for (const call of readLog(logFile).slice(1)) {
    assert.ok(call.ts >= released, "a /usage of the targeted probe starts only after the holder");
  }
  assert.equal(slotRowCount(dir), 0, "the slot is free afterwards");
});

test("a rebuild whose continuation after its internal resume fails on a busy pool answers the turn with an error and leaves the bridge running", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  writeFileSync(ctlFile, JSON.stringify({ modelsByLabel: { a1: [["gemini-4-neon", "Gemini 4 Neon"]] }, usageByLabel: { a1: usageJson(0.9) } }));
  // Two recorded conversations of a1 the bridge has no live session for.
  writeFileSync(
    join(dir, "conversations-state.json"),
    JSON.stringify({ conversations: { "fake-acp-71-a1": "a1", "fake-acp-72-a1": "a1" } }) + "\n",
  );
  const pauseFile = join(dir, "internal.pause");
  const readyFile = join(dir, "internal.ready");
  const wrapperLog = join(dir, "acp-wrapper.log");
  const logged = (needle) => existsSync(wrapperLog) && readFileSync(wrapperLog, "utf8").includes(needle);
  const b = await startAcpBridge(t, dir, {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: join(dir, "acp-tx.ndjson"),
    AGY_TEST_INTERNAL_RESULT_PAUSE_FILE: pauseFile,
    AGY_TEST_INTERNAL_RESULT_READY_FILE: readyFile,
    AGY_AUTO_RETRY_MAX: "0",
  });
  const turn = (id, threadId, ptid) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId: ptid,
        cwd: ws,
        input: [{ type: "text", text: "hello", mentions: [] }],
        clientRequestId: `creq_rrrrrrrrr${id}`,
        options: startParams(threadId, ws).options,
      },
    });

  // A turn for an unknown thread rebuilds its session with an internal
  // resume; the bridge stops right after that resume answered.
  writeFileSync(pauseFile, "1");
  turn(2, "t-rebuild-busy", "fake-acp-71-a1");
  await waitFor(() => existsSync(readyFile) || b.exited(), 15_000, "the internal resume of the rebuild answered");
  // A writer holds the pool lock through the continuation: its pool read
  // (the queued turn's owner) fails BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(pauseFile);
  await waitFor(() => b.msgs.some((m) => m.id === 2) || b.exited(), 30_000, "the turn is answered (or the bridge exits)");
  lock.release();
  await lock.closed;
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 2);
  assert.equal(reply.error?.code, -32000, `answered like a handler that throws: ${JSON.stringify(reply)}`);
  assert.match(reply.error?.message ?? "", /agy wrapper failed while handling turn\/start/);
  assert.ok(
    logged("thread t-rebuild-busy: rebuild for turn/start: continuation after the internal request failed"),
    "the failed continuation is logged",
  );

  // The bridge keeps serving: the next rebuild on a free pool runs its turn.
  turn(3, "t-rebuild-plain", "fake-acp-72-a1");
  await waitFor(() => b.msgs.some((m) => m.id === 3) || b.exited(), 15_000, "control turn/start reply");
  const control = b.msgs.find((m) => m.id === 3);
  assert.ok(control?.result !== undefined, `the control rebuild runs its turn: ${JSON.stringify(control)}`);
  await b.stop();
});

test("a queue drain that fails on a busy pool after a turn ends answers the queued turn with an error and leaves the bridge running", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  writeFileSync(ctlFile, JSON.stringify({ modelsByLabel: { a1: [["gemini-4-neon", "Gemini 4 Neon"]] }, usageByLabel: { a1: usageJson(0.9) } }));
  const pauseFile = join(dir, "step.pause");
  const readyFile = join(dir, "step.ready");
  const releaseFile = join(dir, "hold.release");
  const wrapperLog = join(dir, "acp-wrapper.log");
  const logged = (needle) => existsSync(wrapperLog) && readFileSync(wrapperLog, "utf8").includes(needle);
  const b = await startAcpBridge(t, dir, {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: join(dir, "acp-tx.ndjson"),
    AGY_FAKE_RELEASE: releaseFile,
    AGY_TEST_SESSION_STEP_PAUSE_FILE: pauseFile,
    AGY_TEST_SESSION_STEP_PAUSE_WHAT: "the turn boundary",
    AGY_TEST_SESSION_STEP_READY_FILE: readyFile,
    AGY_AUTO_RETRY_MAX: "0",
  });
  const deltas = (tid) =>
    b.msgs
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === tid)
      .flatMap((m) => m.params?.deltas ?? []);
  const completed = () =>
    deltas("t-drain-busy").filter((d) => d.kind === "turn.boundary" && d.status === "completed").length;
  const turn = (id, ptid, text) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId: "t-drain-busy",
        providerThreadId: ptid,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId: `creq_qqqqqqqqq${id}`,
        options: startParams("t-drain-busy", ws).options,
      },
    });
  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-drain-busy", ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 2), 15_000, "thread/start reply");
  const ptid = b.msgs.find((m) => m.id === 2).result?.providerThreadId;
  assert.ok(ptid, `thread/start succeeds: ${JSON.stringify(b.msgs.find((m) => m.id === 2))}`);
  await waitFor(() => slotRowCount(dir) === 0, 10_000, "no lazy probe in flight");

  // Turn 3 stays open in agy; turn 4 arrives meanwhile and queues behind it.
  turn(3, ptid, "[[hold]] first");
  await waitFor(() => b.msgs.some((m) => m.id === 3), 15_000, "turn 3 accepted");
  assert.ok(b.msgs.find((m) => m.id === 3).result !== undefined, "turn 3 runs");
  writeFileSync(pauseFile, "1");
  turn(4, ptid, "second");
  await waitFor(() => logged("request turn/start id=4"), 10_000, "turn 4 received");
  // Turn 3 ends; the bridge stops on the drain of turn 4 that follows.
  writeFileSync(releaseFile, "1");
  await waitFor(() => existsSync(readyFile) || b.exited(), 15_000, "the drain after turn 3 is about to run");
  assert.equal(completed(), 1, "turn 3 completed");
  // A writer holds the pool lock through the drain: its pool read (the
  // queued turn's owner) fails BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(pauseFile);
  await waitFor(() => b.msgs.some((m) => m.id === 4) || b.exited(), 30_000, "turn 4 is answered (or the bridge exits)");
  lock.release();
  await lock.closed;
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 4);
  assert.equal(reply.error?.code, -32000, `the queued turn gets an error: ${JSON.stringify(reply)}`);
  assert.match(reply.error?.message ?? "", /agy wrapper failed while handling the turn boundary: /);
  assert.ok(logged("thread t-drain-busy: the turn boundary failed:"), "the failed drain is logged");

  // The session keeps serving on a free pool: the next turn runs.
  turn(5, ptid, "third");
  await waitFor(() => completed() === 2 || b.exited(), 15_000, "turn 5 completes");
  const control = b.msgs.find((m) => m.id === 5);
  assert.ok(control?.result !== undefined, `the next turn runs: ${JSON.stringify(control)}`);
  assert.equal(completed(), 2, "turn 5 completed");
  await b.stop();
});

test("a quota refusal whose reset-time read fails on a busy pool fails the turn once, still reports the block and leaves the bridge running", async (t) => {
  const dir = setupPool(t, ["a1"]);
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const ctlFile = join(dir, "acp-ctl.json");
  const models = { a1: [["gemini-4-neon", "Gemini 4 Neon"]] };
  // A refusal without "Resets in": the reset time comes from the pool.
  const quota = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  writeFileSync(ctlFile, JSON.stringify({ modelsByLabel: models, errorMode: "quota-always", quotaMsg: quota }));
  const pauseFile = join(dir, "step.pause");
  const readyFile = join(dir, "step.ready");
  const wrapperLog = join(dir, "acp-wrapper.log");
  const logged = (needle) => existsSync(wrapperLog) && readFileSync(wrapperLog, "utf8").includes(needle);
  const b = await startAcpBridge(t, dir, {
    AGY_PATH: makeFakeAcpBin(dir),
    AGY_FAKE_CONTROL: ctlFile,
    AGY_FAKE_TRANSCRIPT: join(dir, "acp-tx.ndjson"),
    AGY_TEST_SESSION_STEP_PAUSE_FILE: pauseFile,
    AGY_TEST_SESSION_STEP_PAUSE_WHAT: "the reset time of a failed turn",
    AGY_TEST_SESSION_STEP_READY_FILE: readyFile,
    AGY_AUTO_RETRY_MAX: "0",
    AGY_QUOTA_PROBE: "0",
  });
  const deltas = () =>
    b.msgs
      .filter((m) => m.method === "thread/delta" && m.params?.threadId === "t-reset-busy")
      .flatMap((m) => m.params?.deltas ?? []);
  const turn = (id, ptid, text) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId: "t-reset-busy",
        providerThreadId: ptid,
        input: [{ type: "text", text, mentions: [] }],
        clientRequestId: `creq_kkkkkkkkk${id}`,
        options: startParams("t-reset-busy", ws).options,
      },
    });
  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-reset-busy", ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 2), 15_000, "thread/start reply");
  const ptid = b.msgs.find((m) => m.id === 2).result?.providerThreadId;
  assert.ok(ptid, `thread/start succeeds: ${JSON.stringify(b.msgs.find((m) => m.id === 2))}`);

  // Turn 3 is refused on quota and fails with no sibling left; the bridge
  // stops right before failOut reads the pool for the reset time.
  writeFileSync(pauseFile, "1");
  turn(3, ptid, "first");
  await waitFor(() => existsSync(readyFile) || b.exited(), 15_000, "the reset-time read is about to run");
  // A writer holds the pool lock through that read: it fails BUSY.
  const lock = await holdPoolLock(t, dir, "write");
  unlinkSync(pauseFile);
  // The turn fails once, with agy's text; the block is still reported,
  // without a reset time.
  await waitFor(() => deltas().some((d) => d.kind === "provider.rateLimits") || b.exited(), 30_000, "the block is reported");
  lock.release();
  await lock.closed;
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  assert.ok(logged("thread t-reset-busy: reading the nearest cooldown end failed:"), "the failed read is logged");
  const errors = deltas().filter((d) => d.kind === "provider.error");
  assert.deepEqual(errors.map((e) => e.message), [quota], "the turn fails once, with agy's text");
  assert.equal(deltas().filter((d) => d.kind === "turn.boundary" && d.status === "failed").length, 1, "one failed boundary");
  const gemini = deltas()
    .filter((d) => d.kind === "provider.rateLimits")
    .at(-1)
    .rateLimits.windows.find((w) => w.providerKey === "gemini");
  assert.equal(gemini?.status, "blocked", "the Gemini window is blocked");
  assert.equal(gemini?.resetsAtMs, null, "without a reset time");

  // The session keeps serving: once the quota is back, the next turn runs.
  mutatePoolState(dir, { kind: "clearCooldown", label: "a1", group: "all" });
  writeFileSync(ctlFile, JSON.stringify({ modelsByLabel: models }));
  turn(4, ptid, "second");
  await waitFor(
    () => deltas().some((d) => d.kind === "turn.boundary" && d.status === "completed") || b.exited(),
    15_000,
    "turn 4 completes",
  );
  assert.ok(b.msgs.find((m) => m.id === 4)?.result !== undefined, "turn 4 runs");
  await b.stop();
});

test("a turn whose continuation after the quota reconciliation fails on a busy pool is answered with an error, and the turns queued behind it during the probe still run", async (t) => {
  const p = cooledPoolWithExhaustedUsage(t);
  const b = await startAcpBridge(t, p.dir, p.env);
  const turn = (id, threadId, ptid) =>
    b.send({
      jsonrpc: "2.0",
      id,
      method: "turn/start",
      params: {
        threadId,
        providerThreadId: ptid,
        input: [{ type: "text", text: "hello", mentions: [] }],
        clientRequestId: `creq_ddddddddd${id}`,
        options: startParams(threadId, p.ws).options,
      },
    });
  b.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: startParams("t-turn-drain", p.ws) });
  await waitFor(() => b.msgs.some((m) => m.id === 2), 15_000, "thread/start reply");
  const ptid = b.msgs.find((m) => m.id === 2).result?.providerThreadId;
  assert.ok(ptid, `thread/start succeeds: ${JSON.stringify(b.msgs.find((m) => m.id === 2))}`);
  await waitFor(() => slotRowCount(p.dir) === 0, 10_000, "no lazy probe in flight");
  p.coolA1();

  // Turn 3 reconciles the cooled owner via /usage; turn 4 arrives while the
  // probe runs and queues behind it.
  p.arm();
  turn(3, "t-turn-drain", ptid);
  turn(4, "t-turn-drain", ptid);
  // The lock stays held through the continuation of turn 3: it fails.
  await p.failReadBack(b, "", () => b.msgs.some((m) => m.id === 3), { untilReplied: true });
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  const reply = b.msgs.find((m) => m.id === 3);
  assert.equal(reply.error?.code, -32000, `answered like a handler that throws: ${JSON.stringify(reply)}`);
  assert.match(reply.error?.message ?? "", /agy wrapper failed while handling turn\/start/);
  // Nothing else arrives: the queued turn runs by itself.
  await waitFor(() => b.msgs.some((m) => m.id === 4) || b.exited(), 15_000, "the queued turn 4 is answered");
  assert.equal(b.exited(), false, `the bridge process is alive: ${b.stderr().slice(-500)}`);
  await b.stop();
});

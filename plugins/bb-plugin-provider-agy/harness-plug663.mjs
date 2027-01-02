#!/usr/bin/env node
/**
 * Offline acceptance harness for PLUG-663 (spec provider-agy-acp §2.3 п.21,
 * §2.5, §11 п.20, revision 43; docs/specs/acceptance/PLUG-663.md).
 *
 * Covers scenarios S1–S6 and additional checks D1–D8 strictly offline on
 * `fake-agy-acp.mjs` (0 network requests to live Google). Every wrapper
 * "process" is a separate Node child process loading `dist/host.js`.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const {
  ACCOUNT_MODELS_TTL_MS,
  MODEL_PROBE_BACKOFF_BASE_MS,
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
  clearAccountProbeFailure,
  loadAccountModels,
  loadLedger,
  markAccountModelUnsupported,
  recordAccountProbeFailure,
  rollbackAccountModelProbeClaim,
  saveAccountModelRecord,
  tryClaimAccountModelProbe,
} = await import(new URL("./src/accounts.ts", import.meta.url).href);

const pluginDir = new URL(".", import.meta.url).pathname;
const hostBundle = new URL("./dist/host.js", import.meta.url).href;
const fakeAcp = new URL("./fake-agy-acp.mjs", import.meta.url).pathname;
const refreshScript = new URL("./scripts/refresh-account-models.mjs", import.meta.url).pathname;

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok), detail]);
  process.stderr.write(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}\n`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const root = trackedMkdtemp(join(tmpdir(), "agy-plug663-"));
const workspace = join(root, "ws");
mkdirSync(workspace, { recursive: true });

// ---------------------------------------------------------------------------
// Shell shim around fake-agy-acp.mjs: records exact start/finish timestamps
// and full probe environment without modifying fake-agy-acp.mjs.
// ---------------------------------------------------------------------------
const shimLoggerJs = join(root, "shim-logger.mjs");
writeFileSync(
  shimLoggerJs,
  `import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const phase = process.argv[2];
const out = process.env.AGY_HARNESS_PROBE_EVENTS;
if (out) {
  const entry = {
    phase,
    atMs: Date.now(),
    pid: process.pid,
    home: process.env.HOME ?? null,
    label: process.env.HOME ? basename(process.env.HOME) : null,
    shimTag: process.env.AGY_HARNESS_SHIM_TAG ?? "default",
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
    HTTP_PROXY: process.env.HTTP_PROXY ?? null,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
    SSH_CONNECTION: process.env.SSH_CONNECTION ?? null,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
    GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL ?? null,
    CUSTOM_INSTALL_VAR: process.env.CUSTOM_INSTALL_VAR ?? null,
  };
  appendFileSync(out, JSON.stringify(entry) + "\\n");
}
`,
);

function makeAgyShim(name, tag = "default") {
  const shimPath = join(root, name);
  // Record start timestamp in sh (1ms precision) before spawning Node so
  // timing checks see exact process-launch spacing, and also emit full env.
  writeFileSync(
    shimPath,
    `#!/bin/sh
export AGY_HARNESS_SHIM_TAG="${tag}"
is_models=0
for a in "$@"; do
  if [ "$a" = "models" ]; then
    is_models=1
    break
  fi
done
if [ "$is_models" = "1" ] && [ -n "$AGY_HARNESS_PROBE_EVENTS" ]; then
  ts_ms=$(date +%s%3N)
  printf '{"phase":"sh-start","atMs":%s,"pid":%s,"label":"%s","shimTag":"%s"}\\n' "$ts_ms" "$$" "$(basename "$HOME")" "${tag}" >> "$AGY_HARNESS_PROBE_EVENTS"
  if [ "$AGY_HARNESS_LOG_ENV" = "1" ]; then
    "${process.execPath}" "${shimLoggerJs}" "start"
  fi
  "${process.execPath}" "${fakeAcp}" "$@"
  rc=$?
  ts_end=$(date +%s%3N)
  printf '{"phase":"sh-end","atMs":%s,"pid":%s,"label":"%s","shimTag":"%s","rc":%s}\\n' "$ts_end" "$$" "$(basename "$HOME")" "${tag}" "$rc" >> "$AGY_HARNESS_PROBE_EVENTS"
  exit $rc
fi
exec "${process.execPath}" "${fakeAcp}" "$@"
`,
  );
  chmodSync(shimPath, 0o755);
  return shimPath;
}

const defaultShim = makeAgyShim("agy-shim-default", "default");

// ---------------------------------------------------------------------------
// Separate-process wrapper runner: loads dist/host.js in its own Node child.
// Does NOT call process.exit() on stdin end so S5.7 verifies unref timers.
// ---------------------------------------------------------------------------
const runnerScript = join(root, "wrapper-runner.mjs");
writeFileSync(
  runnerScript,
  `import { createInterface } from "node:readline";
import { existsSync } from "node:fs";

const dataDir = process.env.AGY_RUNNER_DATA_DIR;
const goFile = process.env.AGY_RUNNER_GO_FILE ?? "";
const autoModelList = process.env.AGY_RUNNER_AUTO_MODEL_LIST === "1";

const mod = await import(${JSON.stringify(hostBundle)});
const bridge = mod.experimental_providerBridge;
bridge.start({ pluginId: "provider-agy", dataDir, tempDir: dataDir });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim().length > 0) {
    bridge.handleLine(line);
  }
});

if (autoModelList) {
  if (goFile) {
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15_000;
    while (!existsSync(goFile) && Date.now() < deadline) {
      Atomics.wait(waitCell, 0, 0, 5);
    }
  }
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "model/list", params: {} }));
}
`,
);

function createPoolDir(name, labels, opts = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const accountsState = {};
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i];
    const cliDir = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
    accountsState[label] = {
      cooldownUntilMs: 0,
      lastUsedMs: now - 10_000 + i * 100,
      lastError: null,
      ...(opts.accounts?.[label] ?? {}),
    };
  }
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({ accounts: accountsState }, null, 2),
  );
  if (opts.modelsFile !== undefined) {
    writeFileSync(
      join(dir, "accounts-models.json"),
      JSON.stringify(opts.modelsFile, null, 2),
    );
  }
  const controlFile = join(dir, "control.json");
  const transcriptFile = join(dir, "transcript.ndjson");
  const eventsFile = join(dir, "probe-events.ndjson");
  writeFileSync(controlFile, JSON.stringify(opts.control ?? {}, null, 2));
  writeFileSync(transcriptFile, "");
  writeFileSync(eventsFile, "");

  const readTranscript = () =>
    (existsSync(transcriptFile) ? readFileSync(transcriptFile, "utf8") : "")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return {};
        }
      });

  const readProbeEvents = () =>
    (existsSync(eventsFile) ? readFileSync(eventsFile, "utf8") : "")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return {};
        }
      });

  const readRawModels = () => {
    const p = join(dir, "accounts-models.json");
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8"));
  };

  const readLog = () => {
    const p = join(dir, "acp-wrapper.log");
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  };

  const probeCount = (label) =>
    readTranscript().filter(
      (r) => r.__models === true && (label === undefined || r.home === label),
    ).length;

  const acpCount = (label) =>
    readTranscript().filter(
      (r) => r.method === "initialize" && (label === undefined || r.home === label),
    ).length;

  return {
    dir,
    controlFile,
    transcriptFile,
    eventsFile,
    setControl: (obj) => writeFileSync(controlFile, JSON.stringify(obj, null, 2)),
    readTranscript,
    readProbeEvents,
    readRawModels,
    readLog,
    probeCount,
    acpCount,
  };
}

function spawnWrapper(pool, envExtra = {}) {
  const env = {
    ...process.env,
    AGY_TRANSPORT: "acp",
    AGY_PATH: defaultShim,
    AGY_CLIPROXY: "0",
    AGY_ACCOUNTS: "1",
    AGY_QUOTA_PROBE: "0",
    AGY_IDLE_KILL_MS: "0",
    AGY_FAKE_CONTROL: pool.controlFile,
    AGY_FAKE_TRANSCRIPT: pool.transcriptFile,
    AGY_HARNESS_PROBE_EVENTS: pool.eventsFile,
    AGY_RUNNER_DATA_DIR: pool.dir,
    ...envExtra,
  };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
  }
  const child = spawn(process.execPath, [runnerScript], {
    cwd: pluginDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  let stdoutBuf = "";
  let stderr = "";
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolve({ code, signal });
    });
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    for (;;) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) break;
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.trim()) {
        try {
          messages.push(JSON.parse(line));
        } catch {}
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let rpcId = 10;
  const send = (method, params = {}, customId) => {
    const id = customId ?? rpcId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  };
  const replyOf = (id) => messages.find((m) => m.id === id);
  const waitReply = async (id, timeoutMs = 25_000, label = `reply ${id}`) => {
    try {
      await waitFor(() => replyOf(id) !== undefined, timeoutMs, label);
    } catch (err) {
      throw new Error(`${err.message} (exited=${exited} stderr=${stderr.slice(0, 300)})`);
    }
    return replyOf(id);
  };
  const close = async (killAfterMs = 2_000) => {
    if (exited) return { code: exitCode, signal: exitSignal };
    try {
      child.stdin.end();
    } catch {}
    const raced = await Promise.race([
      exitPromise.then(() => "exited"),
      sleep(killAfterMs).then(() => "timeout"),
    ]);
    if (raced === "timeout" && !exited) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await exitPromise;
    }
    return { code: exitCode, signal: exitSignal };
  };
  const killHard = async () => {
    if (!exited) {
      child.kill("SIGKILL");
      await exitPromise;
    }
  };

  return {
    child,
    messages,
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    exitPromise,
    send,
    replyOf,
    waitReply,
    close,
    killHard,
  };
}

const modelIdsOf = (reply) =>
  (reply?.result?.models ?? []).map((m) => m.id);

// ============================================================================
// S1: Two sequential processes after failure + SIGKILL mid-probe
// ============================================================================
{
  const pool = createPoolDir("s1-seq", ["a1"], {
    control: {
      modelsFailByLabel: { a1: { exitCode: 1, stderr: "temporary error\n" } },
      startFailByLabel: { a1: "upstream-down" },
    },
  });

  // Process A: model/list fails probe -> 1 probe, <= 1 ACP
  const pA = spawnWrapper(pool);
  const idA = pA.send("model/list", {});
  const repA = await pA.waitReply(idA, 30_000, "S1 A model/list");
  await pA.close();

  const probesAfterA = pool.probeCount("a1");
  const acpAfterA = pool.acpCount("a1");
  const psAfterA = loadAccountModels(pool.dir).a1?.probeState;

  // Process B: model/list -> 0 additional probes, 0 ACP, fallback default without error
  const pB = spawnWrapper(pool);
  const idB = pB.send("model/list", {});
  const repB = await pB.waitReply(idB, 30_000, "S1 B model/list");
  await pB.close();

  const probesAfterB = pool.probeCount("a1");
  const acpDeltaB = pool.acpCount("a1") - acpAfterA;
  const expectedNext = (psAfterA?.lastAttemptAtMs ?? 0) + 30 * 60_000;
  const diffNext = Math.abs((psAfterA?.nextEligibleAtMs ?? 0) - expectedNext);

  check(
    "S1.1/two-processes-after-failure-one-probe-and-30m-backoff",
    probesAfterA === 1 &&
      probesAfterB === 1 &&
      psAfterA?.consecutiveFailures === 1 &&
      psAfterA?.lastOutcome === "unrecognized" &&
      diffNext <= 5_000,
    `probes=${probesAfterA}->${probesAfterB} ps=${JSON.stringify(psAfterA)} diffMs=${diffNext}`,
  );
  check(
    "S1.2/cold-acp-capped-at-1-for-A-and-0-for-B-with-fallback",
    acpAfterA <= 1 &&
      acpDeltaB === 0 &&
      !repA.error &&
      !repB.error &&
      modelIdsOf(repB).includes("gemini-3.8-flash"),
    `acpA=${acpAfterA} acpDeltaB=${acpDeltaB} repB=${JSON.stringify(modelIdsOf(repB))}`,
  );

  // S1.3: Process A SIGKILL'd mid-probe -> Process B waits bounded <= 32s (0 probes),
  // then shift lastAttemptAtMs back 61s -> Process C still held by nextEligibleAtMs (0 probes).
  const releaseFile = join(root, "s1-3-release");
  const poolKill = createPoolDir("s1-kill", ["a1"], {
    control: {
      modelsFailByLabel: {
        a1: { releaseFile, maxWaitMs: 60_000, exitCode: 1, stderr: "held\n" },
      },
    },
  });
  const pK1 = spawnWrapper(poolKill);
  pK1.send("model/list", {});
  await waitFor(() => poolKill.probeCount("a1") >= 1, 20_000, "S1.3 probe started");
  const psInFlight = loadAccountModels(poolKill.dir).a1?.probeState;
  await pK1.killHard();
  // Release any orphaned fake-agy child if still alive (not required, just hygiene).
  writeFileSync(releaseFile, "go\n");
  // Restore exact in-flight state in case fake-agy wasn't killed before pK1 died (pK1 was SIGKILL'd so it couldn't write outcome).
  await sleep(150);
  const probesBeforeK2 = poolKill.probeCount("a1");

  const pK2 = spawnWrapper(poolKill);
  await pK2.waitReply(
    pK2.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "S1.3 Process B init",
  );
  const tStartK2 = Date.now();
  const idK2 = pK2.send("model/list", {});
  const repK2 = await pK2.waitReply(idK2, 35_000, "S1.3 Process B reply");
  const elapsedK2 = Date.now() - tStartK2;
  await pK2.close();
  const probesAfterK2 = poolKill.probeCount("a1");

  // Shift lastAttemptAtMs back by 61s -> in-flight expired, nextEligibleAtMs still holds!
  const rawK = poolKill.readRawModels();
  rawK.accounts.a1.probeState.lastAttemptAtMs -= 61_000;
  writeFileSync(join(poolKill.dir, "accounts-models.json"), JSON.stringify(rawK, null, 2));

  const pK3 = spawnWrapper(poolKill);
  const idK3 = pK3.send("model/list", {});
  const repK3 = await pK3.waitReply(idK3, 30_000, "S1.3 Process C reply");
  await pK3.close();
  const probesAfterK3 = poolKill.probeCount("a1");

  check(
    "S1.3/sigkill-mid-probe-holds-in-flight-then-backoff-zero-new-probes",
    psInFlight?.lastOutcome === "in-flight" &&
      probesBeforeK2 === 1 &&
      probesAfterK2 === 1 &&
      probesAfterK3 === 1 &&
      elapsedK2 <= 32_000 &&
      !repK2.error &&
      !repK3.error,
    `inFlight=${psInFlight?.lastOutcome} probes=${probesBeforeK2}/${probesAfterK2}/${probesAfterK3} elapsedK2=${elapsedK2}ms`,
  );
}

// ============================================================================
// S2: Two simultaneous starts (300ms probe), 10 reps + concurrent neighbor write
// ============================================================================
{
  let allRepsSingleProbe = true;
  let allRepsMatchedCatalog = true;
  let failDetail = "";

  for (let rep = 0; rep < 10; rep += 1) {
    const pool = createPoolDir(`s2-rep-${rep}`, ["a1"], {
      control: {
        modelsDelayMsByLabel: { a1: 300 },
        modelsByLabel: {
          a1: [
            ["probed-alpha", "Probed Alpha"],
            ["probed-beta", "Probed Beta"],
          ],
        },
      },
    });
    const goFile = join(pool.dir, "go");
    const p1 = spawnWrapper(pool, {
      AGY_RUNNER_AUTO_MODEL_LIST: "1",
      AGY_RUNNER_GO_FILE: goFile,
    });
    const p2 = spawnWrapper(pool, {
      AGY_RUNNER_AUTO_MODEL_LIST: "1",
      AGY_RUNNER_GO_FILE: goFile,
    });
    await sleep(150);
    writeFileSync(goFile, "go\n");

    const [r1, r2] = await Promise.all([
      p1.waitReply(1, 30_000, `S2 rep ${rep} p1`),
      p2.waitReply(1, 30_000, `S2 rep ${rep} p2`),
    ]);
    await Promise.all([p1.close(), p2.close()]);

    const count = pool.probeCount("a1");
    const ids1 = modelIdsOf(r1).sort().join(",");
    const ids2 = modelIdsOf(r2).sort().join(",");
    if (count !== 1) {
      allRepsSingleProbe = false;
      failDetail += `rep${rep}:probes=${count} `;
    }
    if (ids1 !== "probed-alpha,probed-beta" || ids1 !== ids2) {
      allRepsMatchedCatalog = false;
      failDetail += `rep${rep}:ids1=${ids1},ids2=${ids2} `;
    }
  }

  check("S2.1/ten-concurrent-starts-exactly-one-probe-each", allRepsSingleProbe, failDetail);
  check("S2.2/both-processes-return-same-probed-catalog", allRepsMatchedCatalog, failDetail);

  // S2.3: Pre-seeded a2 (unsupported + probeFailure); during a1's 300ms probe,
  // another process writes markAccountModelUnsupported for a3.
  const now = Date.now();
  const pool23 = createPoolDir("s2-3", ["a1", "a2", "a3"], {
    modelsFile: {
      accounts: {
        a2: {
          raw: [{ id: "m-a2", displayName: "M A2" }],
          families: ["m-a2"],
          unsupported: { "no-a2": now - 1_000 },
          atMs: now - 1_000,
          probeFailure: { count: 2, sinceMs: now - 60_000 },
        },
      },
    },
    control: {
      modelsDelayMsByLabel: { a1: 300 },
      modelsByLabel: {
        a1: [["m-a1", "M A1"]],
        a3: [["m-a3", "M A3"]],
      },
    },
  });
  const p23 = spawnWrapper(pool23, { AGY_GLOBAL_PROBE_SPACING_MS: "0" });
  const id23 = p23.send("model/list", {});
  await p23.waitReply(id23, 25_000, "S2.3 model/list");
  await waitFor(() => pool23.probeCount("a1") >= 1, 25_000, "S2.3 a1 probe active");
  // Spawn a separate process to call markAccountModelUnsupported for a3 mid-probe.
  const markProc = spawnSync(
    process.execPath,
    [
      "-e",
      `import { markAccountModelUnsupported } from ${JSON.stringify(new URL("./src/accounts.ts", import.meta.url).href)};
       markAccountModelUnsupported(${JSON.stringify(pool23.dir)}, "a3", "denied-a3");`,
    ],
    { cwd: pluginDir, encoding: "utf8" },
  );
  await waitFor(
    () => loadAccountModels(pool23.dir).a1?.probeState?.lastOutcome === "ok",
    25_000,
    "S2.3 a1 probe finished",
  );
  await p23.close();
  const models23 = loadAccountModels(pool23.dir);
  const strayFiles = readdirSync(pool23.dir).filter(
    (f) => f.endsWith(".lock") || f.endsWith(".tmp") || f.includes(".lock."),
  );
  check(
    "S2.3/concurrent-neighbor-writes-intact-and-no-stray-lock-or-tmp",
    markProc.status === 0 &&
      models23.a2?.unsupported?.["no-a2"] === now - 1_000 &&
      models23.a2?.probeFailure?.count === 2 &&
      typeof models23.a3?.unsupported?.["denied-a3"] === "number" &&
      models23.a1?.families?.includes("m-a1") &&
      strayFiles.length === 0,
    `markRc=${markProc.status} a2=${JSON.stringify(models23.a2)} a3=${JSON.stringify(models23.a3?.unsupported)} stray=${JSON.stringify(strayFiles)}`,
  );
}

// ============================================================================
// S3: Backoff ladder (30m -> 1h -> 2h -> 4h -> 6h -> 6h), early guard, alert, reset
// ============================================================================
{
  const pool = createPoolDir("s3-ladder", ["a1"], {
    control: {
      modelsFailByLabel: { a1: { exitCode: 1, stderr: "flaky upstream\n" } },
      startFailByLabel: { a1: "upstream-down" },
    },
  });
  const expectedMins = [30, 60, 120, 240, 360, 360];
  let ladderOk = true;
  let earlyGuardOk = true;
  let ladderDetail = "";
  let alertCountAfter3 = 0;
  let alertCountAfter4 = 0;
  let expectedSinceIso = "";

  const runModelListProc = async (tag) => {
    const p = spawnWrapper(pool);
    const id = p.send("model/list", {});
    await p.waitReply(id, 30_000, tag);
    await p.close();
  };

  for (let step = 0; step < 6; step += 1) {
    if (step > 0) {
      // S3.2: 1 minute before deadline -> 0 probes!
      const rawBefore = pool.readRawModels();
      rawBefore.accounts.a1.probeState.nextEligibleAtMs = Date.now() + 60_000;
      delete rawBefore.lastGlobalProbeAtMs;
      writeFileSync(join(pool.dir, "accounts-models.json"), JSON.stringify(rawBefore, null, 2));
      const probesBeforeEarly = pool.probeCount("a1");
      await runModelListProc(`S3.2 early step ${step}`);
      if (pool.probeCount("a1") !== probesBeforeEarly) {
        earlyGuardOk = false;
        ladderDetail += `early-step${step}-probed `;
      }

      // Now shift deadline into the past so the next failure runs.
      const rawShift = pool.readRawModels();
      rawShift.accounts.a1.probeState.nextEligibleAtMs = Date.now() - 1_000;
      delete rawShift.lastGlobalProbeAtMs;
      // For S3.3, age probeFailure.sinceMs > 30m right before the 3rd failure (step === 2).
      if (step === 2 && rawShift.accounts.a1.probeFailure) {
        rawShift.accounts.a1.probeFailure.sinceMs = Date.now() - 35 * 60_000;
        expectedSinceIso = new Date(rawShift.accounts.a1.probeFailure.sinceMs).toISOString();
      }
      writeFileSync(join(pool.dir, "accounts-models.json"), JSON.stringify(rawShift, null, 2));
    }

    const beforeFinish = Date.now();
    await runModelListProc(`S3.1 step ${step + 1}`);
    const afterFinish = Date.now();
    const ps = loadAccountModels(pool.dir).a1?.probeState;
    const expectedMs = expectedMins[step] * 60_000;
    const actualDelta = (ps?.nextEligibleAtMs ?? 0) - afterFinish;
    const altDelta = (ps?.nextEligibleAtMs ?? 0) - beforeFinish;
    const withinTol =
      Math.abs(actualDelta - expectedMs) <= 5_000 ||
      Math.abs(altDelta - expectedMs) <= 5_000;
    if (!withinTol || ps?.consecutiveFailures !== step + 1) {
      ladderOk = false;
      ladderDetail += `step${step + 1}:cf=${ps?.consecutiveFailures},delta=${Math.round(actualDelta / 1000)}s `;
    }
    if (step === 2) {
      alertCountAfter3 = pool
        .readLog()
        .split("\n")
        .filter((l) =>
          l.includes(
            `models probe for a1 keeps failing without a recognized cause: 3 in a row since ${expectedSinceIso}`,
          ),
        ).length;
    }
    if (step === 3) {
      alertCountAfter4 = pool
        .readLog()
        .split("\n")
        .filter((l) =>
          l.includes("models probe for a1 keeps failing without a recognized cause:"),
        ).length;
    }
  }

  check("S3.1/unrecognized-backoff-ladder-30m-1h-2h-4h-6h-6h", ladderOk, ladderDetail);
  check("S3.2/launch-1m-before-deadline-zero-probes", earlyGuardOk, ladderDetail);
  check(
    "S3.3/keeps-failing-alert-once-at-3rd-failure-over-30m",
    alertCountAfter3 === 1 && alertCountAfter4 === 1,
    `after3=${alertCountAfter3} after4=${alertCountAfter4} iso=${expectedSinceIso}`,
  );

  // S3.4: Success resets consecutiveFailures=0, lastOutcome="ok", nextEligibleAtMs ≈ now+6h, probeFailure gone;
  // subsequent failure resets back to 30m.
  {
    const raw = pool.readRawModels();
    raw.accounts.a1.probeState.nextEligibleAtMs = Date.now() - 1_000;
    delete raw.lastGlobalProbeAtMs;
    writeFileSync(join(pool.dir, "accounts-models.json"), JSON.stringify(raw, null, 2));
    pool.setControl({
      modelsByLabel: { a1: [["recovered-model", "Recovered Model"]] },
    });
    const tOk = Date.now();
    await runModelListProc("S3.4 success");
    const recOk = loadAccountModels(pool.dir).a1;
    const okDelta = (recOk?.probeState?.nextEligibleAtMs ?? 0) - tOk;

    // Now age catalog + deadline and fail once -> should be 30m again!
    const raw2 = pool.readRawModels();
    raw2.accounts.a1.atMs = Date.now() - 7 * 3_600_000;
    raw2.accounts.a1.probeState.nextEligibleAtMs = Date.now() - 1_000;
    delete raw2.lastGlobalProbeAtMs;
    writeFileSync(join(pool.dir, "accounts-models.json"), JSON.stringify(raw2, null, 2));
    try {
      unlinkSync(join(pool.dir, "acp-models-cache.json"));
    } catch {}
    pool.setControl({
      modelsFailByLabel: { a1: { exitCode: 1, stderr: "boom again\n" } },
    });
    const pFail = spawnWrapper(pool, { AGY_GLOBAL_PROBE_SPACING_MS: "0" });
    const idFail = pFail.send("model/list", {});
    await pFail.waitReply(idFail, 30_000, "S3.4 post-success fail model/list");
    await waitFor(
      () => loadAccountModels(pool.dir).a1?.probeState?.lastOutcome === "unrecognized",
      30_000,
      "S3.4 post-success fail outcome",
    );
    const tFailAfter = Date.now();
    await pFail.close();
    const recFail = loadAccountModels(pool.dir).a1;
    const failDelta = (recFail?.probeState?.nextEligibleAtMs ?? 0) - tFailAfter;

    check(
      "S3.4/success-resets-ladder-and-next-failure-is-30m",
      recOk?.probeState?.consecutiveFailures === 0 &&
        recOk?.probeState?.lastOutcome === "ok" &&
        Math.abs(okDelta - ACCOUNT_MODELS_TTL_MS) <= 5_000 &&
        recOk?.probeFailure === undefined &&
        recFail?.probeState?.consecutiveFailures === 1 &&
        Math.abs(failDelta - MODEL_PROBE_BACKOFF_BASE_MS) <= 5_000,
      `okPs=${JSON.stringify(recOk?.probeState)} failPs=${JSON.stringify(recFail?.probeState)}`,
    );
  }
}

// ============================================================================
// S4: Parking limit reached & open breaker -> 6h immediate silence, free limit parks
// ============================================================================
{
  const now = Date.now();
  const pool = createPoolDir("s4-limit", ["a1", "a2", "a3"], {
    accounts: {
      a1: {
        cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS,
        ineligibleAtMs: now - 60_000,
        parkedReason: "validation-required",
        lastError: "val",
      },
      a2: {
        cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS,
        ineligibleAtMs: now - 30_000,
        parkedReason: "validation-required",
        lastError: "val",
      },
      a3: { cooldownUntilMs: 0, lastUsedMs: now - 5_000, lastError: null },
    },
    control: {
      modelsFailByLabel: {
        a3: { exitCode: 1, stderr: "ERROR 403 PERMISSION_DENIED: VALIDATION_REQUIRED\n" },
      },
      startFailByLabel: { a3: "license" },
    },
  });

  const p1 = spawnWrapper(pool);
  const id1 = p1.send("model/list", {});
  await p1.waitReply(id1, 15_000, "S4.1 model/list");
  const tOutcome = Date.now();
  await p1.close();

  const log1 = pool.readLog();
  const a3Ledger1 = loadLedger(pool.dir).accounts.a3;
  const a3Ps1 = loadAccountModels(pool.dir).a3?.probeState;

  check(
    "S4.1/parking-limit-reached-logs-and-leaves-unparked",
    log1.includes("models probe for a3 failed: exit 1 cause=validation-required") &&
      log1.includes("models probe: parking limit reached; not parking a3 (validation-required)") &&
      a3Ledger1?.parkedReason === undefined,
    `parked=${a3Ledger1?.parkedReason}`,
  );
  check(
    "S4.2/held-parking-sets-6h-backoff-immediately",
    a3Ps1?.lastOutcome === "validation-required" &&
      a3Ps1?.consecutiveFailures === 1 &&
      Math.abs((a3Ps1?.nextEligibleAtMs ?? 0) - (tOutcome + ACCOUNT_MODELS_TTL_MS)) <= 5_000,
    `ps=${JSON.stringify(a3Ps1)}`,
  );

  // S4.3: New process model/list + #3501 on a3 -> still 1 probe, no second limit line.
  const p2 = spawnWrapper(pool);
  const id2 = p2.send("model/list", {});
  await p2.waitReply(id2, 15_000, "S4.3 model/list");
  // Also trigger #3501 on a3 via thread/start (which runs scheduleLicenseRefusalProbe).
  const idInit = p2.send("initialize", {
    protocolVersion: 2,
    client: { name: "harness-plug663", version: "1" },
    grammarVersions: [2, 3],
  });
  await p2.waitReply(idInit, 10_000, "S4.3 init");
  const idStart = p2.send("thread/start", {
    threadId: "t-s4-3501",
    cwd: workspace,
    options: { approvalPolicy: "never", sandbox: "danger-full-access" },
    instructionMode: "append",
  });
  await p2.waitReply(idStart, 15_000, "S4.3 start");
  await sleep(400);
  await p2.close();

  const limitLines = pool
    .readLog()
    .split("\n")
    .filter((l) => l.includes("models probe: parking limit reached; not parking a3")).length;
  check(
    "S4.3/held-refusal-silences-both-normal-and-license-probes",
    pool.probeCount("a3") === 1 && limitLines === 1,
    `probes=${pool.probeCount("a3")} limitLines=${limitLines}`,
  );

  // S4.4: Open ineligible breaker -> ineligible breaker open line + 6h silence.
  const poolBrk = createPoolDir("s4-breaker", ["a1", "a2", "a3", "a4"], {
    accounts: {
      a1: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 30_000, lastError: "location" },
      a2: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 20_000, lastError: "location" },
      a4: { cooldownUntilMs: now + 3_600_000, ineligibleAtMs: now - 10_000, lastError: "location" },
      a3: { cooldownUntilMs: 0, lastUsedMs: now - 5_000, lastError: null },
    },
    modelsFile: {
      accounts: {
        a1: { raw: [{ id: "m1", displayName: "M1" }], families: ["m1"], unsupported: {}, atMs: now },
        a2: { raw: [{ id: "m1", displayName: "M1" }], families: ["m1"], unsupported: {}, atMs: now },
        a4: { raw: [{ id: "m1", displayName: "M1" }], families: ["m1"], unsupported: {}, atMs: now },
      },
    },
    control: {
      modelsFailByLabel: {
        a3: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
      },
    },
  });
  const pBrk = spawnWrapper(poolBrk, { AGY_GLOBAL_PROBE_SPACING_MS: "0" });
  const idBrk = pBrk.send("model/list", {});
  await pBrk.waitReply(idBrk, 15_000, "S4.4 model/list");
  await waitFor(
    () => loadAccountModels(poolBrk.dir).a3?.probeState?.lastOutcome === "validation-required",
    10_000,
    "S4.4 a3 outcome",
  );
  const tBrk = Date.now();
  await pBrk.close();
  const brkPs = loadAccountModels(poolBrk.dir).a3?.probeState;
  check(
    "S4.4/open-breaker-logs-and-sets-6h-backoff",
    poolBrk.readLog().includes("models probe: ineligible breaker open; not parking a3 (validation-required)") &&
      loadLedger(poolBrk.dir).accounts.a3?.parkedReason === undefined &&
      brkPs?.lastOutcome === "validation-required" &&
      Math.abs((brkPs?.nextEligibleAtMs ?? 0) - (tBrk + ACCOUNT_MODELS_TTL_MS)) <= 5_000,
    `ps=${JSON.stringify(brkPs)}`,
  );

  // S4.5: Free limit -> parks account, consecutiveFailures: 0, observedParked: true.
  const poolFree = createPoolDir("s4-free", ["a3"], {
    control: {
      modelsFailByLabel: {
        a3: { exitCode: 1, stderr: "VALIDATION_REQUIRED\n" },
      },
    },
  });
  const pFree = spawnWrapper(poolFree);
  const idFree = pFree.send("model/list", {});
  await pFree.waitReply(idFree, 15_000, "S4.5 model/list");
  await pFree.close();
  const freePs = loadAccountModels(poolFree.dir).a3?.probeState;
  check(
    "S4.5/free-limit-parks-account-with-observedParked-and-zero-failures",
    poolFree.readLog().includes("models probe: account a3 parked (validation-required) on agy models refusal") &&
      loadLedger(poolFree.dir).accounts.a3?.parkedReason === "validation-required" &&
      freePs?.consecutiveFailures === 0 &&
      freePs?.observedParked === true,
    `ps=${JSON.stringify(freePs)}`,
  );
}

// ============================================================================
// S5: Spacing, non-blocking model/list, multi-process spacing, cold start, unref exit
// ============================================================================
{
  const staleAt = Date.now() - 7 * 3_600_000;
  const staleRec = (m) => ({
    raw: [{ id: m, displayName: m }],
    families: [m],
    unsupported: {},
    atMs: staleAt,
  });

  // S5.1 + S5.2 + S5.4: 4 stale accounts, spacing=400ms, probe delay=300ms
  const pool5 = createPoolDir("s5-spacing", ["a1", "a2", "a3", "a4"], {
    modelsFile: {
      accounts: {
        a1: staleRec("old-m1"),
        a2: staleRec("old-m2"),
        a3: staleRec("old-m3"),
        a4: staleRec("old-m4"),
      },
    },
    control: {
      modelsDelayMsByLabel: { a1: 300, a2: 300, a3: 300, a4: 300 },
      modelsByLabel: {
        a1: [["old-m1", "Old M1"]],
        a2: [["old-m2", "Old M2"]],
        a3: [["old-m3", "Old M3"]],
        a4: [["old-m4", "Old M4"], ["brand-new-a4", "Brand New A4"]],
      },
    },
  });

  const p5 = spawnWrapper(pool5, { AGY_GLOBAL_PROBE_SPACING_MS: "400" });
  await p5.waitReply(
    p5.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    25_000,
    "S5.1 init",
  );
  const id5a = p5.send("model/list", {});
  const rep5a = await p5.waitReply(id5a, 25_000, "S5.1 immediate model/list");
  const replyAtMs = Date.now();

  // Wait for all 4 probes to finish.
  await waitFor(
    () =>
      ["a1", "a2", "a3", "a4"].every(
        (l) => loadAccountModels(pool5.dir)[l]?.probeState?.lastOutcome === "ok",
      ),
    25_000,
    "S5.2 all 4 probes finished",
  );
  await sleep(100);

  const shStarts5 = pool5
    .readProbeEvents()
    .filter((e) => e.phase === "sh-start")
    .sort((a, b) => a.atMs - b.atMs);
  const shEnds5 = pool5
    .readProbeEvents()
    .filter((e) => e.phase === "sh-end")
    .sort((a, b) => a.atMs - b.atMs);

  // S5.1: reply arrived BEFORE first probe ended
  const firstEndAt = shEnds5[0]?.atMs ?? 0;
  check(
    "S5.1/model-list-answers-immediately-before-first-probe-completes",
    replyAtMs < firstEndAt &&
      ["old-m1", "old-m2", "old-m3", "old-m4"].every((m) =>
        modelIdsOf(rep5a).includes(m),
      ),
    `replyAt=${replyAtMs} firstEnd=${firstEndAt} delta=${firstEndAt - replyAtMs}ms`,
  );

  // S5.2: 1 probe per account, max concurrency 1, gap >= 400ms
  const labelsProbed5 = shStarts5.map((e) => e.label).sort().join(",");
  let maxConcurrent5 = 0;
  const intervals5 = shStarts5.map((s) => ({
    start: s.atMs,
    end: shEnds5.find((e) => e.pid === s.pid)?.atMs ?? s.atMs,
  }));
  for (const iv of intervals5) {
    const active = intervals5.filter(
      (o) => o.start <= iv.start && o.end > iv.start,
    ).length;
    if (active > maxConcurrent5) maxConcurrent5 = active;
  }
  const gaps5 = [];
  for (let i = 1; i < shStarts5.length; i += 1) {
    gaps5.push(shStarts5[i].atMs - shStarts5[i - 1].atMs);
  }
  check(
    "S5.2/four-probes-serial-and-spaced-at-least-400ms",
    labelsProbed5 === "a1,a2,a3,a4" &&
      maxConcurrent5 === 1 &&
      gaps5.length === 3 &&
      gaps5.every((g) => g >= 390),
    `labels=${labelsProbed5} maxConc=${maxConcurrent5} gaps=${JSON.stringify(gaps5)}`,
  );

  // S5.4: a4 brought brand-new-a4 -> acp-models-cache.json deleted, next model/list shows it
  const cacheGoneBeforeSecondList = !existsSync(
    join(pool5.dir, "acp-models-cache.json"),
  );
  const id5b = p5.send("model/list", {});
  const rep5b = await p5.waitReply(id5b, 25_000, "S5.4 second model/list");
  await p5.close();
  check(
    "S5.4/background-new-model-deletes-cache-and-shows-in-next-model-list",
    cacheGoneBeforeSecondList && modelIdsOf(rep5b).includes("brand-new-a4"),
    `cacheGone=${cacheGoneBeforeSecondList} models=${JSON.stringify(modelIdsOf(rep5b))}`,
  );

  // S5.3: Same 4 stale accounts with TWO simultaneous processes
  const pool53 = createPoolDir("s5-3-two-procs", ["a1", "a2", "a3", "a4"], {
    modelsFile: {
      accounts: {
        a1: staleRec("old-m1"),
        a2: staleRec("old-m2"),
        a3: staleRec("old-m3"),
        a4: staleRec("old-m4"),
      },
    },
    control: {
      modelsDelayMsByLabel: { a1: 300, a2: 300, a3: 300, a4: 300 },
      modelsByLabel: {
        a1: [["old-m1", "Old M1"]],
        a2: [["old-m2", "Old M2"]],
        a3: [["old-m3", "Old M3"]],
        a4: [["old-m4", "Old M4"]],
      },
    },
  });
  const go53 = join(pool53.dir, "go");
  const p53a = spawnWrapper(pool53, {
    AGY_GLOBAL_PROBE_SPACING_MS: "400",
    AGY_RUNNER_AUTO_MODEL_LIST: "1",
    AGY_RUNNER_GO_FILE: go53,
  });
  const p53b = spawnWrapper(pool53, {
    AGY_GLOBAL_PROBE_SPACING_MS: "400",
    AGY_RUNNER_AUTO_MODEL_LIST: "1",
    AGY_RUNNER_GO_FILE: go53,
  });
  await sleep(150);
  writeFileSync(go53, "go\n");
  await Promise.all([
    p53a.waitReply(1, 25_000, "S5.3 pA"),
    p53b.waitReply(1, 25_000, "S5.3 pB"),
  ]);
  await waitFor(
    () =>
      ["a1", "a2", "a3", "a4"].every(
        (l) => loadAccountModels(pool53.dir)[l]?.probeState?.lastOutcome === "ok",
      ),
    25_000,
    "S5.3 all 4 done",
  );
  await sleep(200);
  await Promise.all([p53a.close(), p53b.close()]);
  const starts53 = pool53
    .readProbeEvents()
    .filter((e) => e.phase === "sh-start")
    .sort((a, b) => a.atMs - b.atMs);
  const gaps53 = [];
  for (let i = 1; i < starts53.length; i += 1) {
    gaps53.push(starts53[i].atMs - starts53[i - 1].atMs);
  }
  check(
    "S5.3/two-processes-total-4-probes-and-400ms-spacing",
    pool53.probeCount() === 4 &&
      starts53.map((e) => e.label).sort().join(",") === "a1,a2,a3,a4" &&
      gaps53.length === 3 &&
      gaps53.every((g) => g >= 390),
    `total=${pool53.probeCount()} gaps=${JSON.stringify(gaps53)}`,
  );

  // S5.5: Default 60s spacing, lastGlobalProbeAtMs = now, a1 hits #3501 -> a1 probe <= 5s, 0 bg probes
  const now55 = Date.now();
  const pool55 = createPoolDir("s5-5-urgent-3501", ["a1", "a2", "a3"], {
    accounts: {
      a1: { priority: 10 },
      a2: { priority: 5 },
      a3: { priority: 5 },
    },
    modelsFile: {
      lastGlobalProbeAtMs: now55,
      accounts: {
        a1: { raw: [{ id: "fake-model", displayName: "Fake" }], families: ["fake-model"], unsupported: {}, atMs: now55 },
        a2: staleRec("fake-model"),
        a3: staleRec("fake-model"),
      },
    },
    control: {
      startFailByLabel: { a1: "license" },
      modelsByLabel: {
        a1: [["fake-model", "Fake"]],
        a2: [["fake-model", "Fake"]],
        a3: [["fake-model", "Fake"]],
      },
    },
  });
  const p55 = spawnWrapper(pool55, { AGY_GLOBAL_PROBE_SPACING_MS: undefined });
  await p55.waitReply(
    p55.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "S5.5 init",
  );
  const t55 = Date.now();
  const id55 = p55.send("thread/start", {
    threadId: "t-s55",
    cwd: workspace,
    options: { model: "fake-model", approvalPolicy: "never", sandbox: "danger-full-access" },
    instructionMode: "append",
  });
  await p55.waitReply(id55, 15_000, "S5.5 thread/start");
  await waitFor(() => pool55.probeCount("a1") >= 1, 5_000, "S5.5 a1 license probe");
  const elapsed55 = Date.now() - t55;
  await sleep(300);
  await p55.close();
  check(
    "S5.5/urgent-license-probe-starts-within-5s-with-zero-bg-probes",
    pool55.probeCount("a1") === 1 &&
      elapsed55 <= 5_000 &&
      pool55.probeCount("a2") === 0 &&
      pool55.probeCount("a3") === 0,
    `a1=${pool55.probeCount("a1")} elapsed=${elapsed55}ms a2=${pool55.probeCount("a2")} a3=${pool55.probeCount("a3")}`,
  );

  // S5.6: Empty raw for all 4 accounts, no env override -> serial, >= 1500ms gap, union of all 4
  const pool56 = createPoolDir("s5-6-cold", ["a1", "a2", "a3", "a4"], {
    control: {
      modelsByLabel: {
        a1: [["cold-1", "Cold 1"]],
        a2: [["cold-2", "Cold 2"]],
        a3: [["cold-3", "Cold 3"]],
        a4: [["cold-4", "Cold 4"]],
      },
    },
  });
  const p56 = spawnWrapper(pool56, { AGY_GLOBAL_PROBE_SPACING_MS: undefined });
  await p56.waitReply(
    p56.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "S5.6 init",
  );
  const id56 = p56.send("model/list", {});
  const rep56 = await p56.waitReply(id56, 20_000, "S5.6 cold model/list");
  await p56.close();
  const starts56 = pool56
    .readProbeEvents()
    .filter((e) => e.phase === "sh-start")
    .sort((a, b) => a.atMs - b.atMs);
  const shGaps56 = [];
  for (let i = 1; i < starts56.length; i += 1) {
    shGaps56.push(starts56[i].atMs - starts56[i - 1].atMs);
  }
  const models56 = loadAccountModels(pool56.dir);
  const claimStarts56 = ["a1", "a2", "a3", "a4"]
    .map((l) => models56[l]?.probeState?.lastAttemptAtMs ?? 0)
    .sort((a, b) => a - b);
  const claimGaps56 = [];
  for (let i = 1; i < claimStarts56.length; i += 1) {
    claimGaps56.push(claimStarts56[i] - claimStarts56[i - 1]);
  }
  const ids56 = modelIdsOf(rep56);
  check(
    "S5.6/cold-start-serial-1500ms-spacing-and-union-of-all-4",
    starts56.length === 4 &&
      claimGaps56.length === 3 &&
      claimGaps56.every((g) => g >= 1_500) &&
      shGaps56.every((g) => g >= 1_300) &&
      ["cold-1", "cold-2", "cold-3", "cold-4"].every((m) => ids56.includes(m)),
    `count=${starts56.length} claimGaps=${JSON.stringify(claimGaps56)} shGaps=${JSON.stringify(shGaps56)} ids=${JSON.stringify(ids56)}`,
  );

  // S5.7: Process with armed 60s background timer closes stdin -> exits on its own
  const pool57 = createPoolDir("s5-7-unref", ["a1", "a2"], {
    modelsFile: {
      lastGlobalProbeAtMs: Date.now(),
      accounts: {
        a1: staleRec("m1"),
        a2: staleRec("m2"),
      },
    },
  });
  const p57 = spawnWrapper(pool57, { AGY_GLOBAL_PROBE_SPACING_MS: undefined });
  const id57 = p57.send("model/list", {});
  await p57.waitReply(id57, 25_000, "S5.7 model/list");
  // Background timer is now armed for ~60s. End stdin and expect natural exit quickly.
  const tEnd57 = Date.now();
  p57.child.stdin.end();
  const exitResult57 = await Promise.race([
    p57.exitPromise.then(() => "exited"),
    sleep(5_000).then(() => "hung"),
  ]);
  const exitMs57 = Date.now() - tEnd57;
  if (exitResult57 === "hung") {
    await p57.killHard();
  }
  check(
    "S5.7/armed-background-timer-unref-does-not-hold-process",
    exitResult57 === "exited" && exitMs57 < 5_000,
    `result=${exitResult57} exitMs=${exitMs57}`,
  );
}

// ============================================================================
// S6: Legacy file, observedParked auto-reset, and refresh-account-models.mjs
// ============================================================================
{
  // S6.1: Legacy format without probeState / lastGlobalProbeAtMs, fresh -> 0 probes, file untouched
  const now61 = Date.now();
  const legacyJson = JSON.stringify(
    {
      accounts: {
        a1: {
          raw: [{ id: "legacy-m", displayName: "Legacy M" }],
          families: ["legacy-m"],
          unsupported: {},
          atMs: now61,
        },
      },
    },
    null,
    2,
  );
  const pool61 = createPoolDir("s6-1-legacy", ["a1"]);
  const modelsPath61 = join(pool61.dir, "accounts-models.json");
  writeFileSync(modelsPath61, legacyJson);
  const mtimeBefore61 = statSync(modelsPath61).mtimeMs;
  await sleep(30);
  const p61 = spawnWrapper(pool61);
  const id61 = p61.send("model/list", {});
  const rep61 = await p61.waitReply(id61, 25_000, "S6.1 model/list");
  await p61.close();
  const mtimeAfter61 = statSync(modelsPath61).mtimeMs;
  const rawAfter61 = readFileSync(modelsPath61, "utf8");
  check(
    "S6.1/legacy-file-reads-zero-probes-and-not-rewritten",
    modelIdsOf(rep61).includes("legacy-m") &&
      pool61.probeCount() === 0 &&
      mtimeAfter61 === mtimeBefore61 &&
      rawAfter61 === legacyJson,
    `probes=${pool61.probeCount()} mtimeSame=${mtimeAfter61 === mtimeBefore61}`,
  );

  // S6.2 + S6.3: Parked a2 -> observedParked stamped once; manual unpark -> immediate old models + 1 probe
  const now62 = Date.now();
  const pool62 = createPoolDir("s6-2-unpark", ["a1", "a2"], {
    accounts: {
      a1: { priority: 10 },
      a2: {
        priority: 10,
        parkedReason: "validation-required",
        cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS,
        ineligibleAtMs: now62 - 60_000,
        lastError: "val",
      },
    },
    modelsFile: {
      accounts: {
        a1: {
          raw: [{ id: "m-a1", displayName: "M A1" }],
          families: ["m-a1"],
          unsupported: {},
          atMs: now62,
        },
        a2: {
          raw: [{ id: "m-a2-prev", displayName: "M A2 Prev" }],
          families: ["m-a2-prev"],
          unsupported: {},
          atMs: now62,
        },
      },
    },
    control: {
      modelsDelayMsByLabel: { a2: 200 },
      modelsByLabel: {
        a1: [["m-a1", "M A1"]],
        a2: [
          ["m-a2-prev", "M A2 Prev"],
          ["m-a2-fresh", "M A2 Fresh"],
        ],
      },
    },
  });
  const p62 = spawnWrapper(pool62);
  const id62a = p62.send("model/list", {});
  const rep62a = await p62.waitReply(id62a, 25_000, "S6.2 list 1");
  const modelsPath62 = join(pool62.dir, "accounts-models.json");
  const observedAfter1 = loadAccountModels(pool62.dir).a2?.probeState?.observedParked;
  const mtimeAfter1 = statSync(modelsPath62).mtimeMs;
  await sleep(30);
  const id62b = p62.send("model/list", {});
  await p62.waitReply(id62b, 10_000, "S6.2 list 2");
  const mtimeAfter2 = statSync(modelsPath62).mtimeMs;
  check(
    "S6.2/parked-a2-zero-probes-and-observedParked-stamped-once",
    !modelIdsOf(rep62a).includes("m-a2-prev") &&
      pool62.probeCount("a2") === 0 &&
      observedAfter1 === true &&
      mtimeAfter2 === mtimeAfter1,
    `observed=${observedAfter1} mtimeSame=${mtimeAfter2 === mtimeAfter1} probes=${pool62.probeCount("a2")}`,
  );

  // S6.3: Unpark a2 in accounts-state.json, send model/list in SAME process
  writeFileSync(
    join(pool62.dir, "accounts-state.json"),
    JSON.stringify({
      accounts: {
        a1: { cooldownUntilMs: 0, lastUsedMs: now62, lastError: null, priority: 10 },
        a2: { cooldownUntilMs: 0, lastUsedMs: now62, lastError: null, priority: 10 },
      },
    }),
  );
  const id63a = p62.send("model/list", {});
  const rep63a = await p62.waitReply(id63a, 10_000, "S6.3 unpark model/list");
  const sawOldImmediately = modelIdsOf(rep63a).includes("m-a2-prev");
  await waitFor(
    () => loadAccountModels(pool62.dir).a2?.probeState?.lastOutcome === "ok",
    10_000,
    "S6.3 a2 probe done",
  );
  // Two more model/list in same process
  await p62.waitReply(p62.send("model/list", {}), 10_000, "S6.3 list 2");
  await p62.waitReply(p62.send("model/list", {}), 10_000, "S6.3 list 3");
  await p62.close();
  // And a new process
  const p63New = spawnWrapper(pool62);
  await p63New.waitReply(p63New.send("model/list", {}), 30_000, "S6.3 new proc list");
  await p63New.close();
  check(
    "S6.3/unpark-shows-previous-models-immediately-and-probes-once-only",
    sawOldImmediately && pool62.probeCount("a2") === 1,
    `sawOld=${sawOldImmediately} probesA2=${pool62.probeCount("a2")}`,
  );

  // S6.4–S6.8: refresh-account-models.mjs
  const now64 = Date.now();
  const pool64 = createPoolDir("s6-4-script", ["a1", "a2"], {
    accounts: {
      a1: { priority: 10 },
      a2: {
        priority: 10,
        parkedReason: "tos-disabled",
        cooldownUntilMs: TOS_DISABLED_COOLDOWN_UNTIL_MS,
        ineligibleAtMs: now64 - 60_000,
        lastError: "tos",
      },
    },
    modelsFile: {
      accounts: {
        a1: {
          raw: [{ id: "base-m", displayName: "Base M" }],
          families: ["base-m"],
          unsupported: {},
          atMs: now64,
        },
      },
    },
    control: {
      modelsByLabel: {
        a1: [
          ["base-m", "Base M"],
          ["ultra-upgraded-high", "Ultra Upgraded High"],
        ],
      },
    },
  });

  const liveP = spawnWrapper(pool64);
  const id64a = liveP.send("model/list", {});
  const rep64a = await liveP.waitReply(id64a, 30_000, "S6.4 initial list");

  // Run refresh-account-models.mjs --label a1
  const runScript = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [refreshScript, ...args], {
      cwd: pluginDir,
      env: {
        ...process.env,
        AGY_PATH: defaultShim,
        AGY_FAKE_CONTROL: pool64.controlFile,
        AGY_FAKE_TRANSCRIPT: pool64.transcriptFile,
        AGY_HARNESS_PROBE_EVENTS: pool64.eventsFile,
        ...extraEnv,
      },
      encoding: "utf8",
    });

  const res64 = runScript(["--label", "a1", "--data-dir", pool64.dir]);
  const probesAfterScript64 = pool64.probeCount("a1");
  const id64b = liveP.send("model/list", {});
  const rep64b = await liveP.waitReply(id64b, 10_000, "S6.4 post-script list");
  const probesAfterLive64 = pool64.probeCount("a1");
  check(
    "S6.4/script-refreshes-a1-and-live-wrapper-picks-up-without-new-probe",
    !modelIdsOf(rep64a).includes("ultra-upgraded") &&
      res64.status === 0 &&
      res64.stdout.includes("ultra-upgraded") &&
      probesAfterScript64 === 1 &&
      modelIdsOf(rep64b).includes("ultra-upgraded") &&
      probesAfterLive64 === 1,
    `rc=${res64.status} out=${res64.stdout.trim()} probes=${probesAfterScript64}->${probesAfterLive64} liveModels=${JSON.stringify(modelIdsOf(rep64b))}`,
  );

  // S6.5: --reset-only -> 0 probes from script, raw intact, cache deleted; live wrapper runs 1 probe
  await liveP.close();
  const now65 = Date.now();
  const pool65 = createPoolDir("s6-5-reset-only", ["a1"], {
    modelsFile: {
      accounts: {
        a1: {
          raw: [
            { id: "base-m", displayName: "Base M" },
            { id: "keep-m", displayName: "Keep M" },
          ],
          families: ["base-m", "keep-m"],
          unsupported: {},
          atMs: now65,
          probeState: {
            lastAttemptAtMs: now65 - 120_000,
            consecutiveFailures: 2,
            nextEligibleAtMs: now65 + 2 * 3_600_000,
            lastOutcome: "unrecognized",
          },
        },
      },
    },
    control: {
      modelsByLabel: {
        a1: [
          ["base-m", "Base M"],
          ["keep-m", "Keep M"],
        ],
      },
    },
  });
  const liveP65 = spawnWrapper(pool65);
  await liveP65.waitReply(liveP65.send("model/list", {}), 30_000, "S6.5 seed cache");
  const res65 = spawnSync(
    process.execPath,
    [refreshScript, "--label", "a1", "--reset-only", "--data-dir", pool65.dir],
    {
      cwd: pluginDir,
      env: {
        ...process.env,
        AGY_PATH: defaultShim,
        AGY_FAKE_CONTROL: pool65.controlFile,
        AGY_FAKE_TRANSCRIPT: pool65.transcriptFile,
        AGY_HARNESS_PROBE_EVENTS: pool65.eventsFile,
      },
      encoding: "utf8",
    },
  );
  const cacheGone65 = !existsSync(join(pool65.dir, "acp-models-cache.json"));
  const rawIntact65 = (loadAccountModels(pool65.dir).a1?.raw?.length ?? 0) === 2;
  const probesAfterReset65 = pool65.probeCount("a1");
  const id65 = liveP65.send("model/list", {});
  await liveP65.waitReply(id65, 10_000, "S6.5 wrapper list after reset-only");
  await waitFor(() => pool65.probeCount("a1") === 1, 10_000, "S6.5 wrapper probe after reset-only");
  await liveP65.close();
  check(
    "S6.5/reset-only-keeps-raw-deletes-cache-and-wrapper-probes-once",
    res65.status === 0 &&
      probesAfterReset65 === 0 &&
      rawIntact65 &&
      cacheGone65 &&
      pool65.probeCount("a1") === 1,
    `rc=${res65.status} probes=${probesAfterReset65}->${pool65.probeCount("a1")} rawIntact=${rawIntact65} cacheGone=${cacheGone65}`,
  );

  // S6.6: Error codes: no --label -> 1, unknown label -> 1, parked a2 -> 1, in-flight < 60s -> 2; 0 probes
  const probesBefore66 = pool64.probeCount();
  const r66NoLabel = runScript(["--data-dir", pool64.dir]);
  const r66Unknown = runScript(["--label", "ghost", "--data-dir", pool64.dir]);
  const r66Parked = runScript(["--label", "a2", "--data-dir", pool64.dir]);
  // Stamp in-flight < 60s on a1
  const raw66 = pool64.readRawModels();
  raw66.accounts.a1.probeState = {
    lastAttemptAtMs: Date.now() - 5_000,
    consecutiveFailures: 0,
    nextEligibleAtMs: Date.now() + 30 * 60_000,
    lastOutcome: "in-flight",
  };
  writeFileSync(join(pool64.dir, "accounts-models.json"), JSON.stringify(raw66, null, 2));
  const r66InFlight = runScript(["--label", "a1", "--data-dir", pool64.dir]);
  check(
    "S6.6/script-refusal-exit-codes-1-1-1-2-and-zero-probes",
    r66NoLabel.status === 1 &&
      r66Unknown.status === 1 &&
      r66Parked.status === 1 &&
      r66InFlight.status === 2 &&
      pool64.probeCount() === probesBefore66,
    `codes=${r66NoLabel.status},${r66Unknown.status},${r66Parked.status},${r66InFlight.status} probesDelta=${pool64.probeCount() - probesBefore66}`,
  );

  // S6.7: Script failure preserves raw, sets 30m backoff, masks 40-char secret token in stderr
  const secret40 = "SecretToken0123456789abcdefghijKLMNOPQRS";
  const raw67 = pool64.readRawModels();
  raw67.accounts.a1.probeState.lastOutcome = "ok";
  writeFileSync(join(pool64.dir, "accounts-models.json"), JSON.stringify(raw67, null, 2));
  pool64.setControl({
    modelsFailByLabel: {
      a1: { exitCode: 1, stderr: `upstream failed bearer=${secret40}\n` },
    },
  });
  const t67 = Date.now();
  const r67 = runScript(["--label", "a1", "--data-dir", pool64.dir]);
  const rec67 = loadAccountModels(pool64.dir).a1;
  const backoff67 = (rec67?.probeState?.nextEligibleAtMs ?? 0) - t67;
  check(
    "S6.7/script-failure-keeps-raw-sets-30m-backoff-and-redacts-secret",
    r67.status === 1 &&
      (rec67?.raw?.length ?? 0) === 2 &&
      rec67?.probeState?.lastOutcome === "unrecognized" &&
      Math.abs(backoff67 - MODEL_PROBE_BACKOFF_BASE_MS) <= 5_000 &&
      !r67.stderr.includes(secret40) &&
      r67.stderr.includes("<redacted>"),
    `rc=${r67.status} rawLen=${rec67?.raw?.length} backoff=${Math.round(backoff67 / 1000)}s stderr=${r67.stderr.trim()}`,
  );

  // S6.8: Script probe environment: bound install bin + env, HOME, proxy, AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1,
  // no GEMINI_API_KEY and no GOOGLE_GEMINI_BASE_URL
  const customShim = makeAgyShim("agy-shim-secondary", "secondary");
  const pool68 = createPoolDir("s6-8-env", ["a1"], {
    accounts: { a1: { install: "secondary" } },
    control: { modelsByLabel: { a1: [["sec-m", "Sec M"]] } },
  });
  writeFileSync(
    join(pool68.dir, "agy-installs.json"),
    JSON.stringify({
      default: "main",
      installs: {
        main: { bin: defaultShim },
        secondary: { bin: customShim, env: { CUSTOM_INSTALL_VAR: "from-secondary" } },
      },
    }),
  );
  writeFileSync(join(pool68.dir, "accounts", "a1", "proxy"), "http://127.0.0.1:9876\n");
  const r68 = spawnSync(
    process.execPath,
    [refreshScript, "--label", "a1", "--data-dir", pool68.dir],
    {
      cwd: pluginDir,
      env: {
        ...process.env,
        AGY_FAKE_CONTROL: pool68.controlFile,
        AGY_FAKE_TRANSCRIPT: pool68.transcriptFile,
        AGY_HARNESS_PROBE_EVENTS: pool68.eventsFile,
        AGY_HARNESS_LOG_ENV: "1",
        GEMINI_API_KEY: "should-be-stripped-key",
        GOOGLE_GEMINI_BASE_URL: "https://should-be-stripped.invalid",
      },
      encoding: "utf8",
    },
  );
  const envEv68 = pool68.readProbeEvents().find((e) => e.phase === "start");
  check(
    "S6.8/script-env-uses-bound-install-home-proxy-file-token-and-strips-gemini-vars",
    r68.status === 0 &&
      envEv68?.shimTag === "secondary" &&
      envEv68?.CUSTOM_INSTALL_VAR === "from-secondary" &&
      envEv68?.home === join(pool68.dir, "accounts", "a1") &&
      envEv68?.HTTPS_PROXY === "http://127.0.0.1:9876" &&
      envEv68?.HTTP_PROXY === "http://127.0.0.1:9876" &&
      envEv68?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" &&
      envEv68?.GEMINI_API_KEY === null &&
      envEv68?.GOOGLE_GEMINI_BASE_URL === null,
    `rc=${r68.status} ev=${JSON.stringify(envEv68)}`,
  );
}

// ============================================================================
// D1: Live lock held > 500ms -> claim refuses (0 probes); outcome write succeeds with 1 log line
// ============================================================================
{
  const poolD1a = createPoolDir("d1-claim-busy", ["a1"], {
    control: { modelsByLabel: { a1: [["m1", "M1"]] } },
  });
  const lockPathA = join(poolD1a.dir, "accounts-models.json.lock");
  writeFileSync(
    lockPathA,
    JSON.stringify({ pid: process.pid, atMs: Date.now(), token: "held-live-token" }),
  );
  const pD1a = spawnWrapper(poolD1a);
  const idD1a = pD1a.send("model/list", {});
  await pD1a.waitReply(idD1a, 25_000, "D1a model/list");
  await pD1a.close();
  unlinkSync(lockPathA);

  // D1b: Already-running probe finishes while live lock is held -> writes outcome + 1 warning line
  const d1bRelease = join(root, "d1b-release");
  const poolD1b = createPoolDir("d1-outcome-busy", ["a1"], {
    control: {
      modelsFailByLabel: {
        a1: { releaseFile: d1bRelease, exitCode: 1, stderr: "late failure\n" },
      },
    },
  });
  const pD1b = spawnWrapper(poolD1b);
  const idD1b = pD1b.send("model/list", {});
  await waitFor(() => poolD1b.probeCount("a1") >= 1, 25_000, "D1b probe active");
  const lockPathB = join(poolD1b.dir, "accounts-models.json.lock");
  writeFileSync(
    lockPathB,
    JSON.stringify({ pid: process.pid, atMs: Date.now(), token: "held-during-outcome" }),
  );
  writeFileSync(d1bRelease, "go\n");
  await pD1b.waitReply(idD1b, 15_000, "D1b reply");
  await pD1b.close();
  unlinkSync(lockPathB);

  const d1bModels = loadAccountModels(poolD1b.dir);
  const d1bWarnLines = poolD1b
    .readLog()
    .split("\n")
    .filter((l) => l.includes("accounts-models.json lock busy")).length;

  check(
    "D1/live-lock-refuses-claim-and-outcome-writes-with-one-warning-line",
    poolD1a.probeCount("a1") === 0 &&
      poolD1a.acpCount("a1") === 0 &&
      d1bModels.a1?.probeState?.lastOutcome === "unrecognized" &&
      d1bModels.a1?.probeFailure?.count === 1 &&
      d1bWarnLines === 1,
    `d1aProbes=${poolD1a.probeCount("a1")} d1bOutcome=${d1bModels.a1?.probeState?.lastOutcome} warnLines=${d1bWarnLines}`,
  );
}

// ============================================================================
// D2: Stale lock > 15s, empty lock with old mtime, 8 processes stealing 1 stale lock
// ============================================================================
{
  // (a) JSON stale lock (> 15s)
  const dir2a = join(root, "d2-json-stale");
  mkdirSync(dir2a, { recursive: true });
  writeFileSync(
    join(dir2a, "accounts-models.json.lock"),
    JSON.stringify({ pid: 999999, atMs: Date.now() - 20_000, token: "dead-tok-a" }),
  );
  const claim2a = tryClaimAccountModelProbe(dir2a, "a1");

  // (b) Empty lock file with old mtime (> 15s)
  const dir2b = join(root, "d2-empty-stale");
  mkdirSync(dir2b, { recursive: true });
  const emptyLock = join(dir2b, "accounts-models.json.lock");
  writeFileSync(emptyLock, "");
  const oldSec = (Date.now() - 20_000) / 1000;
  utimesSync(emptyLock, oldSec, oldSec);
  const claim2b = tryClaimAccountModelProbe(dir2b, "a1");

  // (c) 8 concurrent processes contending on ONE stale lock and each adding its own account
  const dir2c = join(root, "d2-eight-procs");
  mkdirSync(dir2c, { recursive: true });
  writeFileSync(
    join(dir2c, "accounts-models.json.lock"),
    JSON.stringify({ pid: 999999, atMs: Date.now() - 20_000, token: "dead-tok-8" }),
  );
  const go2c = join(dir2c, "go");
  const worker2c = join(root, "d2-worker.mjs");
  writeFileSync(
    worker2c,
    `import { existsSync } from "node:fs";
import { markAccountModelUnsupported } from ${JSON.stringify(new URL("./src/accounts.ts", import.meta.url).href)};
const [dir, label, goFile] = process.argv.slice(2);
const cell = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + 10_000;
while (!existsSync(goFile) && Date.now() < deadline) {
  Atomics.wait(cell, 0, 0, 5);
}
markAccountModelUnsupported(dir, label, "m-" + label);
`,
  );
  const procs2c = [];
  for (let i = 0; i < 8; i += 1) {
    procs2c.push(
      new Promise((resolve) => {
        const c = spawn(process.execPath, [worker2c, dir2c, `acc-${i}`, go2c], {
          cwd: pluginDir,
          stdio: "ignore",
        });
        c.on("exit", (code) => resolve(code));
      }),
    );
  }
  await sleep(150);
  writeFileSync(go2c, "go\n");
  const codes2c = await Promise.all(procs2c);
  const models2c = loadAccountModels(dir2c);
  const all8Present = Array.from({ length: 8 }, (_, i) => `acc-${i}`).every(
    (k) => typeof models2c[k]?.unsupported?.[`m-${k}`] === "number",
  );
  const stray2c = readdirSync(dir2c).filter(
    (f) => f.endsWith(".lock") || f.endsWith(".tmp") || f.includes(".lock."),
  );

  check(
    "D2/stale-lock-empty-lock-and-8-concurrent-stealers-preserve-all-records",
    claim2a.claimed === true &&
      claim2b.claimed === true &&
      codes2c.every((c) => c === 0) &&
      all8Present &&
      stray2c.length === 0,
    `2a=${claim2a.claimed} 2b=${claim2b.claimed} present=${Object.keys(models2c).length}/8 stray=${JSON.stringify(stray2c)}`,
  );
}

// ============================================================================
// D3: Legacy mutators preserve probeState, lastGlobalProbeAtMs, and neighbors
// ============================================================================
{
  const dir3 = join(root, "d3-preserve");
  mkdirSync(dir3, { recursive: true });
  const now3 = Date.now();
  const initialPs = {
    lastAttemptAtMs: now3 - 10_000,
    consecutiveFailures: 2,
    nextEligibleAtMs: now3 + 3_600_000,
    lastOutcome: "unrecognized",
  };
  writeFileSync(
    join(dir3, "accounts-models.json"),
    JSON.stringify({
      lastGlobalProbeAtMs: now3 - 5_000,
      accounts: {
        a1: {
          raw: [{ id: "m1", displayName: "M1" }],
          families: ["m1"],
          unsupported: {},
          atMs: now3 - 10_000,
          probeState: initialPs,
        },
        neighbor: {
          raw: [{ id: "mn", displayName: "MN" }],
          families: ["mn"],
          unsupported: { x: now3 - 2_000 },
          atMs: now3 - 2_000,
          probeState: {
            lastAttemptAtMs: now3 - 2_000,
            consecutiveFailures: 0,
            nextEligibleAtMs: now3 + ACCOUNT_MODELS_TTL_MS,
            lastOutcome: "ok",
          },
        },
      },
    }),
  );

  const checkIntact = (label) => {
    const raw = JSON.parse(readFileSync(join(dir3, "accounts-models.json"), "utf8"));
    return (
      raw.lastGlobalProbeAtMs === now3 - 5_000 &&
      raw.accounts.a1?.probeState?.consecutiveFailures === 2 &&
      raw.accounts.a1?.probeState?.nextEligibleAtMs === now3 + 3_600_000 &&
      raw.accounts.neighbor?.families?.[0] === "mn" &&
      raw.accounts.neighbor?.probeState?.lastOutcome === "ok"
    );
  };

  markAccountModelUnsupported(dir3, "a1", "bad-f");
  const ok1 = checkIntact("markUnsupported");
  saveAccountModelRecord(dir3, "a1", [{ id: "m1-new", displayName: "M1 New" }]);
  const ok2 = checkIntact("saveRecord");
  recordAccountProbeFailure(dir3, "a1", now3);
  const ok3 = checkIntact("recordProbeFailure");
  clearAccountProbeFailure(dir3, "a1");
  const ok4 = checkIntact("clearProbeFailure");

  check(
    "D3/all-legacy-mutators-preserve-probeState-lastGlobalProbeAtMs-and-neighbors",
    ok1 && ok2 && ok3 && ok4,
    `ok=${ok1},${ok2},${ok3},${ok4}`,
  );
}

// ============================================================================
// D4: Malformed probeState & far-future timestamps read as absent / ignored
// ============================================================================
{
  const now4 = Date.now();
  const pool4 = createPoolDir("d4-corrupt-future", ["a1", "a2"], {
    modelsFile: {
      lastGlobalProbeAtMs: now4 + 24 * 3_600_000,
      accounts: {
        a1: {
          raw: [],
          families: [],
          unsupported: {},
          atMs: 0,
          probeState: { consecutiveFailures: "bad", lastOutcome: "bogus" },
        },
        a2: {
          raw: [],
          families: [],
          unsupported: {},
          atMs: 0,
          probeState: {
            lastAttemptAtMs: now4 + 3_600_000,
            lastLicenseAttemptAtMs: now4 + 3_600_000,
            consecutiveFailures: 4,
            nextEligibleAtMs: now4 + 48 * 3_600_000,
            lastOutcome: "in-flight",
          },
        },
      },
    },
    control: {
      modelsByLabel: {
        a1: [["d4-m1", "D4 M1"]],
        a2: [["d4-m2", "D4 M2"]],
      },
    },
  });

  const malformedReadsAbsent = loadAccountModels(pool4.dir).a1?.probeState === undefined;
  const p4 = spawnWrapper(pool4);
  const id4 = p4.send("model/list", {});
  const rep4 = await p4.waitReply(id4, 15_000, "D4 model/list");
  await p4.close();
  check(
    "D4/malformed-probeState-and-far-future-timestamps-do-not-block-probes",
    malformedReadsAbsent &&
      pool4.probeCount("a1") === 1 &&
      pool4.probeCount("a2") === 1 &&
      modelIdsOf(rep4).includes("d4-m1") &&
      modelIdsOf(rep4).includes("d4-m2"),
    `malformedAbsent=${malformedReadsAbsent} probes=${pool4.probeCount("a1")},${pool4.probeCount("a2")}`,
  );
}

// ============================================================================
// D5: Install disappears between queue and launch -> 0 probes, state untouched
// ============================================================================
{
  const vanishBin = makeAgyShim("agy-vanish-d5", "vanish");
  const d5Release = join(root, "d5-release");
  const now5 = Date.now();
  const prevA2Ps = {
    lastAttemptAtMs: now5 - 2 * 3_600_000,
    consecutiveFailures: 1,
    nextEligibleAtMs: now5 - 60_000,
    lastOutcome: "unrecognized",
  };
  const pool5 = createPoolDir("d5-vanish", ["a1", "a2"], {
    accounts: {
      a1: { install: "good" },
      a2: { install: "vanish" },
    },
    modelsFile: {
      accounts: {
        a2: {
          raw: [],
          families: [],
          unsupported: {},
          atMs: 0,
          probeState: prevA2Ps,
        },
      },
    },
    control: {
      modelsFailByLabel: {
        a1: { releaseFile: d5Release, exitCode: 0, stdout: "d5-m1\tD5 M1\n" },
      },
    },
  });
  writeFileSync(
    join(pool5.dir, "agy-installs.json"),
    JSON.stringify({
      default: "good",
      installs: {
        good: { bin: defaultShim },
        vanish: { bin: vanishBin },
      },
    }),
  );

  const p5 = spawnWrapper(pool5);
  const id5 = p5.send("model/list", {});
  await waitFor(() => pool5.probeCount("a1") >= 1, 25_000, "D5 a1 active");
  const lastGlobalAfterA1 = pool5.readRawModels()?.lastGlobalProbeAtMs;
  // Remove a2's binary while a2 is still queued behind a1.
  unlinkSync(vanishBin);
  writeFileSync(d5Release, "go\n");
  await p5.waitReply(id5, 15_000, "D5 model/list");
  await sleep(200);
  await p5.close();

  const a2After = loadAccountModels(pool5.dir).a2;
  const lastGlobalAfter = pool5.readRawModels()?.lastGlobalProbeAtMs;

  // Also verify direct rollbackAccountModelProbeClaim restores both probeState and lastGlobalProbeAtMs.
  const dir5b = join(root, "d5-rollback-unit");
  mkdirSync(dir5b, { recursive: true });
  writeFileSync(
    join(dir5b, "accounts-models.json"),
    JSON.stringify({
      lastGlobalProbeAtMs: now5 - 70_000,
      accounts: {
        a2: { raw: [], families: [], unsupported: {}, atMs: 0, probeState: prevA2Ps },
      },
    }),
  );
  const claim5b = tryClaimAccountModelProbe(dir5b, "a2", { nowMs: now5 });
  if (claim5b.claimed) {
    rollbackAccountModelProbeClaim(dir5b, "a2", claim5b.snapshot);
  }
  const raw5b = JSON.parse(readFileSync(join(dir5b, "accounts-models.json"), "utf8"));

  check(
    "D5/vanished-install-zero-probes-and-rollback-preserves-probeState-and-lastGlobal",
    pool5.probeCount("a2") === 0 &&
      a2After?.probeState?.consecutiveFailures === 1 &&
      a2After?.probeState?.lastAttemptAtMs === prevA2Ps.lastAttemptAtMs &&
      a2After?.probeFailure === undefined &&
      lastGlobalAfter === lastGlobalAfterA1 &&
      claim5b.claimed === true &&
      raw5b.lastGlobalProbeAtMs === now5 - 70_000 &&
      raw5b.accounts.a2?.probeState?.lastAttemptAtMs === prevA2Ps.lastAttemptAtMs &&
      raw5b.accounts.a2?.probeState?.consecutiveFailures === 1,
    `probesA2=${pool5.probeCount("a2")} lastGlobal=${lastGlobalAfter}/${lastGlobalAfterA1} unitGlobal=${raw5b.lastGlobalProbeAtMs}`,
  );
}

// ============================================================================
// D6: Two consecutive model/list -> 2nd writes nothing; direct mode w/ deleted cache -> 0 agy
// ============================================================================
{
  const now6 = Date.now();
  const pool6a = createPoolDir("d6-pool", ["a1"], {
    modelsFile: {
      accounts: {
        a1: {
          raw: [{ id: "fresh-m", displayName: "Fresh M" }],
          families: ["fresh-m"],
          unsupported: {},
          atMs: now6,
        },
      },
    },
  });
  const p6a = spawnWrapper(pool6a);
  await p6a.waitReply(p6a.send("model/list", {}), 25_000, "D6a list 1");
  const cachePath6a = join(pool6a.dir, "acp-models-cache.json");
  const modelsPath6a = join(pool6a.dir, "accounts-models.json");
  const cacheMtime1 = statSync(cachePath6a).mtimeMs;
  const modelsMtime1 = statSync(modelsPath6a).mtimeMs;
  await sleep(40);
  await p6a.waitReply(p6a.send("model/list", {}), 10_000, "D6a list 2");
  const cacheMtime2 = statSync(cachePath6a).mtimeMs;
  const modelsMtime2 = statSync(modelsPath6a).mtimeMs;
  await p6a.close();

  // Direct mode with deleted cache file -> 0 new agy launches
  const pool6b = createPoolDir("d6-direct", [], {
    control: {
      modelsByLabel: { direct: [["direct-m", "Direct M"]] },
    },
  });
  const directHome = join(pool6b.dir, "direct-home");
  mkdirSync(directHome, { recursive: true });
  const p6b = spawnWrapper(pool6b, {
    AGY_ACCOUNTS: "0",
    AGY_CLIPROXY: "0",
    HOME: directHome,
  });
  const rep6b1 = await p6b.waitReply(p6b.send("model/list", {}), 25_000, "D6b direct list 1");
  const probesAfter1 = pool6b.probeCount();
  const acpAfter1 = pool6b.acpCount();
  unlinkSync(join(pool6b.dir, "acp-models-cache.json"));
  const rep6b2 = await p6b.waitReply(p6b.send("model/list", {}), 10_000, "D6b direct list 2");
  const probesAfter2 = pool6b.probeCount();
  const acpAfter2 = pool6b.acpCount();
  await p6b.close();

  check(
    "D6/own-cache-write-not-stale-and-direct-mode-deleted-cache-zero-agy",
    cacheMtime2 === cacheMtime1 &&
      modelsMtime2 === modelsMtime1 &&
      pool6a.probeCount() === 0 &&
      modelIdsOf(rep6b1).includes("direct-m") &&
      modelIdsOf(rep6b2).includes("direct-m") &&
      probesAfter2 === probesAfter1 &&
      acpAfter2 === acpAfter1,
    `cacheSame=${cacheMtime2 === cacheMtime1} modelsSame=${modelsMtime2 === modelsMtime1} directProbes=${probesAfter1}->${probesAfter2} acp=${acpAfter1}->${acpAfter2}`,
  );
}

// ============================================================================
// D7: Model refusal -> urgent probe only on a2 (prio 10); a3 & a4 not probed
// ============================================================================
{
  const now7 = Date.now();
  const staleAt7 = now7 - 7 * 3_600_000;
  const pool7 = createPoolDir("d7-refusal", ["a1", "a2", "a3", "a4"], {
    accounts: {
      a1: { priority: 20 },
      a2: { priority: 10 },
      a3: { priority: 5 },
      a4: { priority: 15 },
    },
    modelsFile: {
      lastGlobalProbeAtMs: now7,
      accounts: {
        a1: {
          raw: [{ id: "pro-only", displayName: "Pro Only" }],
          families: ["pro-only"],
          unsupported: {},
          atMs: now7,
        },
        a2: {
          raw: [{ id: "pro-only", displayName: "Pro Only" }],
          families: ["pro-only"],
          unsupported: {},
          atMs: staleAt7,
        },
        a3: {
          raw: [{ id: "pro-only", displayName: "Pro Only" }],
          families: ["pro-only"],
          unsupported: {},
          atMs: staleAt7,
        },
        a4: {
          raw: [{ id: "other-m", displayName: "Other M" }],
          families: ["other-m"],
          unsupported: {},
          atMs: staleAt7,
        },
      },
    },
    control: {
      // a1 lacks pro-only in reality so session/set_config_option refuses it!
      modelsByLabel: {
        a1: [["other-m", "Other M"]],
        a2: [["pro-only", "Pro Only"]],
        a3: [["pro-only", "Pro Only"]],
        a4: [["other-m", "Other M"]],
      },
    },
  });

  const p7 = spawnWrapper(pool7, { AGY_GLOBAL_PROBE_SPACING_MS: undefined });
  await p7.waitReply(
    p7.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "D7 init",
  );
  const t7 = Date.now();
  const id7 = p7.send("thread/start", {
    threadId: "t-d7",
    cwd: workspace,
    options: { model: "pro-only", approvalPolicy: "never", sandbox: "danger-full-access" },
    instructionMode: "append",
  });
  const rep7 = await p7.waitReply(id7, 30_000, "D7 thread/start");
  const elapsed7 = Date.now() - t7;
  await sleep(400);
  await p7.close();

  const movedToA2 = pool7
    .readTranscript()
    .some((r) => r.method === "session/new" && r.home === "a2");
  check(
    "D7/model-refusal-urgent-probe-stops-at-first-carrier-a2-zero-probes-a3-a4",
    !rep7.error &&
      elapsed7 <= 30_000 &&
      movedToA2 &&
      pool7.probeCount("a2") === 1 &&
      pool7.probeCount("a3") === 0 &&
      pool7.probeCount("a4") === 0,
    `err=${rep7.error?.message ?? "none"} elapsed=${elapsed7}ms movedA2=${movedToA2} probes=a2:${pool7.probeCount("a2")},a3:${pool7.probeCount("a3")},a4:${pool7.probeCount("a4")}`,
  );
}

// ============================================================================
// D8: Cooldown lifted via /usage -> 1 urgent probe despite unrecognized backoff;
//     0 probes when held on validation-required
// ============================================================================
{
  const now8 = Date.now();
  const usageAvailable = {
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.96,
                reset_time: new Date(now8 + 7 * 86_400_000).toISOString(),
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  };

  // (a) Active unrecognized backoff -> 1 urgent cooldown-lift probe
  const pool8a = createPoolDir("d8-unrec", ["a1"], {
    accounts: {
      a1: {
        cooldownUntilMs: now8 + 2 * 3_600_000,
        quotaCooldowns: { gemini: now8 + 2 * 3_600_000 },
        lastError: "⚠ Individual quota reached. Resets in 2h.",
      },
    },
    modelsFile: {
      lastGlobalProbeAtMs: now8,
      accounts: {
        a1: {
          raw: [{ id: "fake-model", displayName: "Fake" }],
          families: ["fake-model"],
          unsupported: {},
          atMs: now8 - 120_000,
          probeState: {
            lastAttemptAtMs: now8 - 120_000,
            consecutiveFailures: 2,
            nextEligibleAtMs: now8 + 3_600_000,
            lastOutcome: "unrecognized",
          },
        },
      },
    },
    control: {
      usageByLabel: { a1: usageAvailable },
      modelsByLabel: { a1: [["fake-model", "Fake"], ["lifted-m", "Lifted M"]] },
    },
  });
  const p8a = spawnWrapper(pool8a, {
    AGY_QUOTA_PROBE: "1",
    AGY_GLOBAL_PROBE_SPACING_MS: undefined,
  });
  await p8a.waitReply(
    p8a.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "D8a init",
  );
  const id8a = p8a.send("thread/start", {
    threadId: "t-d8a",
    cwd: workspace,
    options: { model: "fake-model", approvalPolicy: "never", sandbox: "danger-full-access" },
    instructionMode: "append",
  });
  await p8a.waitReply(id8a, 25_000, "D8a start");
  await waitFor(() => pool8a.probeCount("a1") >= 1, 15_000, "D8a cooldown-lift probe");
  await p8a.close();

  // (b) Held validation-required backoff -> 0 probes!
  const pool8b = createPoolDir("d8-held-val", ["a1"], {
    accounts: {
      a1: {
        cooldownUntilMs: now8 + 2 * 3_600_000,
        quotaCooldowns: { gemini: now8 + 2 * 3_600_000 },
        lastError: "⚠ Individual quota reached. Resets in 2h.",
      },
    },
    modelsFile: {
      lastGlobalProbeAtMs: now8,
      accounts: {
        a1: {
          raw: [{ id: "fake-model", displayName: "Fake" }],
          families: ["fake-model"],
          unsupported: {},
          atMs: now8 - 120_000,
          probeState: {
            lastAttemptAtMs: now8 - 120_000,
            consecutiveFailures: 1,
            nextEligibleAtMs: now8 + 5 * 3_600_000,
            lastOutcome: "validation-required",
          },
        },
      },
    },
    control: {
      usageByLabel: { a1: usageAvailable },
      modelsByLabel: { a1: [["fake-model", "Fake"]] },
    },
  });
  const p8b = spawnWrapper(pool8b, {
    AGY_QUOTA_PROBE: "1",
    AGY_GLOBAL_PROBE_SPACING_MS: undefined,
  });
  await p8b.waitReply(
    p8b.send("initialize", {
      protocolVersion: 2,
      client: { name: "harness-plug663", version: "1" },
      grammarVersions: [2, 3],
    }),
    10_000,
    "D8b init",
  );
  const id8b = p8b.send("thread/start", {
    threadId: "t-d8b",
    cwd: workspace,
    options: { model: "fake-model", approvalPolicy: "never", sandbox: "danger-full-access" },
    instructionMode: "append",
  });
  await p8b.waitReply(id8b, 15_000, "D8b start");
  await sleep(2_000);
  await p8b.close();

  check(
    "D8/cooldown-lift-probes-past-unrecognized-but-blocked-by-held-validation-required",
    pool8a.probeCount("a1") === 1 && pool8b.probeCount("a1") === 0,
    `unrecProbes=${pool8a.probeCount("a1")} heldValProbes=${pool8b.probeCount("a1")}`,
  );
}

// ============================================================================
// Summary
// ============================================================================
const passed = checks.filter(([, ok]) => ok).length;
const failed = checks.length - passed;
process.stdout.write(
  `\nharness-plug663: ${passed}/${checks.length} passed, ${failed} failed\n`,
);
process.exit(failed === 0 ? 0 : 1);

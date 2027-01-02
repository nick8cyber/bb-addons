#!/usr/bin/env node
/**
 * Manual single-account `agy models` catalog refresh (spec provider-agy-acp §2.5,
 * revision 43, PLUG-663).
 *
 * Refreshes ONE account's model catalog (e.g. after upgrading to Pro/Ultra or
 * clearing a parkedReason) without probing the rest of the pool:
 *
 *   node scripts/refresh-account-models.mjs --label <label> [--reset-only] [--data-dir <dir>]
 *
 * Exit codes:
 *   0 — refreshed (or reset with --reset-only)
 *   1 — invalid arguments, unknown/parked account, unavailable install, or probe failure
 *   2 — busy (lock held > 500ms or probe in-flight < 60s); retry later
 *
 * WARNING: Never run against live Google in automated tests or deployment.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  defaultInstallBin,
  readAccountsState,
  readInstallsRegistry,
  writeJsonAtomic,
} from "./install-lib.mjs";

const ACCOUNTS_MODELS_FILE = "accounts-models.json";
const ACCOUNTS_MODELS_LOCK_FILE = "accounts-models.json.lock";
const ACCOUNTS_OVERLAY_FILE = "accounts-overlay.json";
const MODEL_DISK_CACHE_FILE = "acp-models-cache.json";

const ACCOUNT_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const MODEL_PROBE_BACKOFF_BASE_MS = 30 * 60 * 1000;
const MODEL_PROBE_IN_FLIGHT_TTL_MS = 60_000;
const ACCOUNT_MODELS_LOCK_TIMEOUT_MS = 500;
const ACCOUNT_MODELS_LOCK_STALE_MS = 15_000;
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_STDERR_BUFFER_CHARS = 16_384;
const PROBE_STDERR_LOG_CHARS = 400;

const MODEL_EFFORT_SUFFIX =
  /-(none|low|medium|high|xhigh|ultra|ultracode|max)$/u;
const VALID_PROBE_OUTCOMES = new Set([
  "in-flight",
  "ok",
  "validation-required",
  "tos-disabled",
  "unrecognized",
]);

const fail = (message, code = 1) => {
  process.stderr.write(`refresh-account-models: ${message}\n`);
  process.exit(code);
};

// Parse CLI arguments strictly: only --label <v>, --reset-only, --data-dir <v>.
const argv = process.argv.slice(2);
let label;
let dataDir;
let resetOnly = false;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--reset-only") {
    resetOnly = true;
  } else if (arg === "--label") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      fail("--label requires a value");
    }
    label = next;
    i += 1;
  } else if (arg === "--data-dir") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      fail("--data-dir requires a value");
    }
    dataDir = next;
    i += 1;
  } else {
    fail(`unknown argument: ${arg}`);
  }
}

if (
  typeof label !== "string" ||
  !/^[A-Za-z0-9._@+-]+$/u.test(label) ||
  label === "." ||
  label === ".."
) {
  fail("--label is required and must match ^[A-Za-z0-9._@+-]+$");
}

if (dataDir === undefined) {
  dataDir = join(homedir(), ".bb", "plugins", "provider-agy", "bridge-data");
}

const accountDir = join(dataDir, "accounts", label);
let accountExists = false;
try {
  accountExists = existsSync(accountDir) && statSync(accountDir).isDirectory();
} catch {
  accountExists = false;
}
if (!accountExists) {
  fail(`account ${label} not found under ${join(dataDir, "accounts")}`);
}

function setOwn(obj, key, val) {
  Object.defineProperty(obj, key, {
    value: val,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function finiteNonNeg(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function modelFamilyOf(model) {
  const base = model.replace(MODEL_EFFORT_SUFFIX, "");
  return base.length > 0 ? base : model;
}

function parseAgyModelsOutput(stdout) {
  const models = [];
  for (const raw of stdout.split("\n")) {
    const tab = raw.indexOf("\t");
    if (tab <= 0) {
      continue;
    }
    const id = raw.slice(0, tab).trim();
    const displayName = raw.slice(tab + 1).trim();
    if (id.length === 0 || displayName.length === 0 || id.includes(" ")) {
      continue;
    }
    models.push({ id, displayName });
  }
  return models;
}

/** Rolling 16 384-char stderr tail + whole-buffer token redaction (§2.3 п.1). */
function formatProbeStderrTail(rawStderr) {
  let buf = rawStderr;
  if (buf.length > PROBE_STDERR_BUFFER_CHARS) {
    const cutIndex = buf.length - PROBE_STDERR_BUFFER_CHARS;
    const cutInsideWord =
      cutIndex > 0 && !/\s/u.test(buf[cutIndex - 1]) && !/\s/u.test(buf[cutIndex]);
    buf = buf.slice(cutIndex);
    if (cutInsideWord) {
      const wsIdx = buf.search(/\s/u);
      buf = wsIdx === -1 ? "" : buf.slice(wsIdx);
    }
  }
  const redacted = buf
    .replace(/[A-Za-z0-9_\-.+~]{24,}/gu, "<redacted>")
    .trim()
    .replace(/\r?\n+/gu, " | ");
  if (redacted.length <= PROBE_STDERR_LOG_CHARS) {
    return redacted;
  }
  return redacted.slice(-PROBE_STDERR_LOG_CHARS).trim();
}

function parseProbeFailure(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  if (
    typeof raw.count !== "number" ||
    !Number.isInteger(raw.count) ||
    raw.count < 1 ||
    typeof raw.sinceMs !== "number" ||
    !Number.isFinite(raw.sinceMs) ||
    raw.sinceMs <= 0
  ) {
    return undefined;
  }
  if (raw.loggedAtMs !== undefined) {
    if (
      typeof raw.loggedAtMs !== "number" ||
      !Number.isFinite(raw.loggedAtMs) ||
      raw.loggedAtMs <= 0
    ) {
      return undefined;
    }
    return { count: raw.count, sinceMs: raw.sinceMs, loggedAtMs: raw.loggedAtMs };
  }
  return { count: raw.count, sinceMs: raw.sinceMs };
}

function parseProbeState(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  if (
    typeof raw.lastAttemptAtMs !== "number" ||
    !Number.isFinite(raw.lastAttemptAtMs) ||
    raw.lastAttemptAtMs < 0 ||
    typeof raw.consecutiveFailures !== "number" ||
    !Number.isInteger(raw.consecutiveFailures) ||
    raw.consecutiveFailures < 0 ||
    typeof raw.nextEligibleAtMs !== "number" ||
    !Number.isFinite(raw.nextEligibleAtMs) ||
    raw.nextEligibleAtMs < 0
  ) {
    return undefined;
  }
  if (
    raw.lastLicenseAttemptAtMs !== undefined &&
    (typeof raw.lastLicenseAttemptAtMs !== "number" ||
      !Number.isFinite(raw.lastLicenseAttemptAtMs) ||
      raw.lastLicenseAttemptAtMs < 0)
  ) {
    return undefined;
  }
  if (
    raw.lastOutcome !== undefined &&
    (typeof raw.lastOutcome !== "string" || !VALID_PROBE_OUTCOMES.has(raw.lastOutcome))
  ) {
    return undefined;
  }
  if (raw.observedParked !== undefined && typeof raw.observedParked !== "boolean") {
    return undefined;
  }
  return {
    lastAttemptAtMs: raw.lastAttemptAtMs,
    ...(raw.lastLicenseAttemptAtMs !== undefined
      ? { lastLicenseAttemptAtMs: raw.lastLicenseAttemptAtMs }
      : {}),
    consecutiveFailures: raw.consecutiveFailures,
    nextEligibleAtMs: raw.nextEligibleAtMs,
    ...(raw.lastOutcome !== undefined ? { lastOutcome: raw.lastOutcome } : {}),
    ...(raw.observedParked !== undefined
      ? { observedParked: raw.observedParked }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Inter-process lock protocol — mirrors src/accounts.ts (§2.3 п.21, §2.5 п.7).
// ---------------------------------------------------------------------------

const lockWaitCell = new Int32Array(new SharedArrayBuffer(4));

function readLockPayload(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return null;
}

function isLockPayloadFresh(payload, mtimeMs, nowMs) {
  if (
    payload !== null &&
    typeof payload.atMs === "number" &&
    Number.isFinite(payload.atMs) &&
    payload.atMs > 0
  ) {
    if (payload.atMs > nowMs) {
      return true;
    }
    return nowMs - payload.atMs <= ACCOUNT_MODELS_LOCK_STALE_MS;
  }
  return nowMs - mtimeMs <= ACCOUNT_MODELS_LOCK_STALE_MS;
}

function lockOwnedBy(lockPath, token) {
  const payload = readLockPayload(lockPath);
  return payload !== null && payload.token === token;
}

function releaseLock(lockPath, token) {
  const relPath = `${lockPath}.rel.${process.pid}.${randomBytes(8).toString("hex")}`;
  try {
    renameSync(lockPath, relPath);
  } catch {
    return;
  }
  const payload = readLockPayload(relPath);
  if (payload !== null && payload.token === token) {
    try {
      unlinkSync(relPath);
    } catch {}
    return;
  }
  try {
    linkSync(relPath, lockPath);
  } catch {}
  try {
    unlinkSync(relPath);
  } catch {}
}

function acquireLock(lockPath) {
  const deadline = Date.now() + ACCOUNT_MODELS_LOCK_TIMEOUT_MS;
  for (;;) {
    const token = randomBytes(16).toString("hex");
    let fd = null;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeSync(
        fd,
        `${JSON.stringify({ pid: process.pid, atMs: Date.now(), token })}\n`,
        undefined,
        "utf8",
      );
      closeSync(fd);
      fd = null;
      return { acquired: true, token };
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
        releaseLock(lockPath, token);
      }
      if (error?.code !== "EEXIST") {
        return { acquired: false };
      }
    }

    let stoleStale = false;
    try {
      const stat = statSync(lockPath);
      const payload = readLockPayload(lockPath);
      const now = Date.now();
      if (!isLockPayloadFresh(payload, stat.mtimeMs, now)) {
        const observedToken =
          payload !== null &&
          typeof payload.token === "string" &&
          payload.token.length > 0
            ? payload.token
            : null;
        const stolenPath = `${lockPath}.stale.${process.pid}.${randomBytes(8).toString("hex")}`;
        try {
          renameSync(lockPath, stolenPath);
          let isTarget = false;
          try {
            const stolenStat = statSync(stolenPath);
            const stolenPayload = readLockPayload(stolenPath);
            if (observedToken !== null) {
              isTarget =
                stolenPayload !== null && stolenPayload.token === observedToken;
            } else {
              isTarget = !isLockPayloadFresh(
                stolenPayload,
                stolenStat.mtimeMs,
                Date.now(),
              );
            }
          } catch {
            isTarget = false;
          }
          if (isTarget) {
            try {
              unlinkSync(stolenPath);
            } catch {}
            stoleStale = true;
          } else {
            try {
              linkSync(stolenPath, lockPath);
            } catch {}
            try {
              unlinkSync(stolenPath);
            } catch {}
          }
        } catch {
          stoleStale = true;
        }
      }
    } catch {
      stoleStale = true;
    }

    if (stoleStale) {
      if (Date.now() <= deadline) {
        continue;
      }
      return { acquired: false };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { acquired: false };
    }
    const waitMs = Math.min(remaining, 10 + Math.floor(Math.random() * 31));
    Atomics.wait(lockWaitCell, 0, 0, waitMs);
  }
}

function readRawModelsDoc(modelsPath) {
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const accounts = {};
      if (
        parsed.accounts !== null &&
        typeof parsed.accounts === "object" &&
        !Array.isArray(parsed.accounts)
      ) {
        for (const [k, v] of Object.entries(parsed.accounts)) {
          if (v !== null && typeof v === "object" && !Array.isArray(v)) {
            setOwn(accounts, k, { ...v });
          }
        }
      }
      const lastGlobalProbeAtMs =
        typeof parsed.lastGlobalProbeAtMs === "number" &&
        Number.isFinite(parsed.lastGlobalProbeAtMs) &&
        parsed.lastGlobalProbeAtMs >= 0
          ? parsed.lastGlobalProbeAtMs
          : undefined;
      return {
        accounts,
        ...(lastGlobalProbeAtMs !== undefined ? { lastGlobalProbeAtMs } : {}),
      };
    }
  } catch {}
  return { accounts: {} };
}

function serializeDoc(doc) {
  return {
    accounts: doc.accounts,
    ...(doc.lastGlobalProbeAtMs !== undefined
      ? { lastGlobalProbeAtMs: doc.lastGlobalProbeAtMs }
      : {}),
  };
}

function baseModelRecord(previous) {
  const raw = Array.isArray(previous?.raw)
    ? previous.raw
        .filter((e) => typeof e === "object" && e !== null && typeof e.id === "string")
        .map((e) => ({
          id: e.id,
          displayName: typeof e.displayName === "string" ? e.displayName : e.id,
        }))
    : [];
  const families = Array.isArray(previous?.families)
    ? previous.families.filter((f) => typeof f === "string")
    : [];
  const unsupported = {};
  if (
    previous?.unsupported !== null &&
    typeof previous?.unsupported === "object" &&
    !Array.isArray(previous?.unsupported)
  ) {
    for (const [k, v] of Object.entries(previous.unsupported)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        setOwn(unsupported, k, v);
      }
    }
  }
  const atMs =
    typeof previous?.atMs === "number" && Number.isFinite(previous.atMs)
      ? previous.atMs
      : 0;
  const probeFailure = parseProbeFailure(previous?.probeFailure);
  const probeState = parseProbeState(previous?.probeState);
  return {
    raw,
    families,
    unsupported,
    atMs,
    ...(probeFailure !== undefined ? { probeFailure } : {}),
    ...(probeState !== undefined ? { probeState } : {}),
  };
}

function withModelsWrite({ requireLock }, mutate) {
  const modelsPath = join(dataDir, ACCOUNTS_MODELS_FILE);
  const lockPath = join(dataDir, ACCOUNTS_MODELS_LOCK_FILE);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lock = acquireLock(lockPath);
    if (!lock.acquired) {
      if (requireLock) {
        return { ok: false };
      }
      process.stderr.write(
        `refresh-account-models: accounts-models.json lock busy after ${ACCOUNT_MODELS_LOCK_TIMEOUT_MS}ms; writing without lock\n`,
      );
      const doc = readRawModelsDoc(modelsPath);
      const { write, result } = mutate(doc);
      if (write) {
        writeJsonAtomic(modelsPath, serializeDoc(doc));
      }
      return { ok: true, result };
    }
    let retry = false;
    try {
      const doc = readRawModelsDoc(modelsPath);
      const { write, result } = mutate(doc);
      if (!write) {
        return { ok: true, result };
      }
      if (!lockOwnedBy(lockPath, lock.token)) {
        retry = true;
      } else {
        writeJsonAtomic(modelsPath, serializeDoc(doc));
        return { ok: true, result };
      }
    } finally {
      releaseLock(lockPath, lock.token);
    }
    if (!retry) {
      break;
    }
  }
  if (!requireLock) {
    process.stderr.write(
      `refresh-account-models: accounts-models.json lock lost before write; writing without lock\n`,
    );
    const doc = readRawModelsDoc(modelsPath);
    const { write, result } = mutate(doc);
    if (write) {
      writeJsonAtomic(modelsPath, serializeDoc(doc));
    }
    return { ok: true, result };
  }
  return { ok: false };
}

function removeDiskCache() {
  try {
    unlinkSync(join(dataDir, MODEL_DISK_CACHE_FILE));
  } catch {}
}

// ---------------------------------------------------------------------------
// --reset-only mode (§2.5 п.2): no Google requests, no parkedReason check.
// ---------------------------------------------------------------------------

if (resetOnly) {
  const res = withModelsWrite({ requireLock: true }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    const prevPs = base.probeState;
    const nextProbeState = {
      lastAttemptAtMs: prevPs?.lastAttemptAtMs ?? 0,
      consecutiveFailures: 0,
      nextEligibleAtMs: 0,
      ...(prevPs?.observedParked !== undefined
        ? { observedParked: prevPs.observedParked }
        : {}),
    };
    const { probeFailure: _removedFailure, ...rest } = base;
    setOwn(doc.accounts, label, {
      ...rest,
      probeState: nextProbeState,
    });
    return { write: true, result: undefined };
  });
  if (!res.ok) {
    fail("accounts-models.json lock is busy; retry later", 2);
  }
  removeDiskCache();
  console.log(`OK   ${label}: probe state reset (wrapper will re-probe on next catalog pass)`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Active single-account refresh (§2.5 пп. 3–6)
// ---------------------------------------------------------------------------

// Check merged parkedReason across accounts-state.json + accounts-overlay.json.
function mergedAccountEntry() {
  const shared = readAccountsState(dataDir).accounts;
  const s = Object.hasOwn(shared, label) ? shared[label] : undefined;
  let overlayAccounts = {};
  try {
    const parsed = JSON.parse(
      readFileSync(join(dataDir, ACCOUNTS_OVERLAY_FILE), "utf8"),
    );
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.accounts !== null &&
      typeof parsed.accounts === "object" &&
      !Array.isArray(parsed.accounts)
    ) {
      overlayAccounts = parsed.accounts;
    }
  } catch {}
  const o = Object.hasOwn(overlayAccounts, label)
    ? overlayAccounts[label]
    : undefined;
  const overlayApplies =
    o !== undefined && finiteNonNeg(o.writtenMs) >= finiteNonNeg(s?.lastUsedMs);
  const parkedReason = overlayApplies
    ? (o.parkedReason ?? s?.parkedReason)
    : s?.parkedReason;
  const install = typeof s?.install === "string" ? s.install : undefined;
  return { parkedReason, install };
}

const { parkedReason, install: boundInstall } = mergedAccountEntry();
if (typeof parkedReason === "string" && parkedReason.length > 0) {
  fail(
    `account ${label} is parked (${parkedReason}); clear parkedReason (and cooldownUntilMs) first before refreshing`,
    1,
  );
}

// Resolve binary and env from agy-installs.json or legacy lookup (same as add-account.mjs).
const isExecutable = (p) => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function resolveAccountInstall() {
  const registry = readInstallsRegistry(dataDir);
  if (registry.state === "broken") {
    return { ok: false, reason: `installs registry is invalid: ${registry.reason}` };
  }
  if (registry.state === "ok") {
    const targetName = boundInstall ?? registry.default;
    const rec = Object.hasOwn(registry.installs, targetName)
      ? registry.installs[targetName]
      : undefined;
    if (rec === undefined) {
      return {
        ok: false,
        reason: `install "${targetName}" for account ${label} is not declared in agy-installs.json`,
      };
    }
    if (!isExecutable(rec.bin)) {
      return {
        ok: false,
        reason: `install "${targetName}" binary is not executable: ${rec.bin}`,
      };
    }
    return { ok: true, bin: rec.bin, env: rec.env ?? {} };
  }
  // Legacy mode (no agy-installs.json): AGY_PATH -> ~/.local/bin/agy -> PATH agy.
  const pinned = process.env.AGY_PATH;
  if (pinned !== undefined && pinned.length > 0) {
    if (!isExecutable(pinned)) {
      return { ok: false, reason: `AGY_PATH=${pinned} is not executable` };
    }
    return { ok: true, bin: pinned, env: {} };
  }
  const home = process.env.HOME;
  if (home !== undefined && home.length > 0) {
    const local = join(home, ".local", "bin", "agy");
    if (isExecutable(local)) {
      return { ok: true, bin: local, env: {} };
    }
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir.length > 0 && isExecutable(join(dir, "agy"))) {
      return { ok: true, bin: join(dir, "agy"), env: {} };
    }
  }
  const def = defaultInstallBin(registry);
  if (def !== null && isExecutable(def.bin)) {
    return { ok: true, bin: def.bin, env: def.env ?? {} };
  }
  return { ok: false, reason: "agy binary not found on PATH" };
}

// Atomic reset + in-flight claim under lock (§2.5 п.3).
const claimNow = Date.now();
const claimOutcome = withModelsWrite({ requireLock: true }, (doc) => {
  const prevRaw = Object.hasOwn(doc.accounts, label)
    ? doc.accounts[label]
    : undefined;
  const base = baseModelRecord(prevRaw);
  const prevPs = base.probeState;
  const lastAttempt =
    prevPs !== undefined &&
    prevPs.lastAttemptAtMs > 0 &&
    prevPs.lastAttemptAtMs <= claimNow
      ? prevPs.lastAttemptAtMs
      : 0;
  if (
    prevPs?.lastOutcome === "in-flight" &&
    lastAttempt > 0 &&
    claimNow - lastAttempt < MODEL_PROBE_IN_FLIGHT_TTL_MS
  ) {
    return {
      write: false,
      result: { claimed: false, reason: "in-flight" },
    };
  }
  const snapshot = {
    hadRecord: prevRaw !== undefined,
    previousProbeState: prevPs !== undefined ? { ...prevPs } : undefined,
    previousProbeFailure:
      base.probeFailure !== undefined ? { ...base.probeFailure } : undefined,
    previousLastGlobalProbeAtMs: doc.lastGlobalProbeAtMs,
    claimedAtMs: claimNow,
  };
  const previousFamilies = [...base.families];
  const nextProbeState = {
    lastAttemptAtMs: claimNow,
    consecutiveFailures: 0,
    nextEligibleAtMs: claimNow + MODEL_PROBE_BACKOFF_BASE_MS,
    lastOutcome: "in-flight",
    ...(prevPs?.observedParked !== undefined
      ? { observedParked: prevPs.observedParked }
      : {}),
  };
  const { probeFailure: _removedFailure, ...rest } = base;
  setOwn(doc.accounts, label, {
    ...rest,
    probeState: nextProbeState,
  });
  doc.lastGlobalProbeAtMs = claimNow;
  return {
    write: true,
    result: { claimed: true, snapshot, previousFamilies },
  };
});

if (!claimOutcome.ok) {
  fail("accounts-models.json lock is busy; retry later", 2);
}
if (!claimOutcome.result.claimed) {
  fail(`probe for ${label} is already in-flight; retry later`, 2);
}

const { snapshot, previousFamilies } = claimOutcome.result;

function rollbackClaim() {
  withModelsWrite({ requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    if (prevRaw === undefined) {
      return { write: false, result: undefined };
    }
    const base = baseModelRecord(prevRaw);
    const curPs = base.probeState;
    if (
      curPs?.lastOutcome !== "in-flight" ||
      curPs.lastAttemptAtMs !== snapshot.claimedAtMs
    ) {
      return { write: false, result: undefined };
    }
    const restored = {
      raw: base.raw,
      families: base.families,
      unsupported: base.unsupported,
      atMs: base.atMs,
      ...(snapshot.previousProbeFailure !== undefined
        ? { probeFailure: snapshot.previousProbeFailure }
        : {}),
      ...(snapshot.previousProbeState !== undefined
        ? { probeState: snapshot.previousProbeState }
        : {}),
    };
    if (
      !snapshot.hadRecord &&
      restored.raw.length === 0 &&
      restored.families.length === 0 &&
      Object.keys(restored.unsupported).length === 0 &&
      restored.atMs === 0 &&
      restored.probeFailure === undefined &&
      restored.probeState === undefined
    ) {
      delete doc.accounts[label];
    } else {
      setOwn(doc.accounts, label, restored);
    }
    if (doc.lastGlobalProbeAtMs === snapshot.claimedAtMs) {
      if (snapshot.previousLastGlobalProbeAtMs !== undefined) {
        doc.lastGlobalProbeAtMs = snapshot.previousLastGlobalProbeAtMs;
      } else {
        delete doc.lastGlobalProbeAtMs;
      }
    }
    return { write: true, result: undefined };
  });
}

const resolved = resolveAccountInstall();
if (!resolved.ok) {
  rollbackClaim();
  fail(resolved.reason, 1);
}

// Optional account proxy file.
let proxy = null;
try {
  const rawProxy = readFileSync(join(accountDir, "proxy"), "utf8").trim();
  if (rawProxy.length > 0) {
    proxy = rawProxy;
  }
} catch {}

const childEnv = {
  ...process.env,
  ...resolved.env,
  ...(process.env.AGY_KEYRING === "1"
    ? {}
    : {
        SSH_CONNECTION:
          process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      }),
  HOME: accountDir,
  ...(proxy !== null
    ? {
        HTTPS_PROXY: proxy,
        https_proxy: proxy,
        HTTP_PROXY: proxy,
        http_proxy: proxy,
      }
    : {}),
};
delete childEnv.GEMINI_API_KEY;
delete childEnv.GOOGLE_GEMINI_BASE_URL;

const proc = spawnSync(resolved.bin, ["models"], {
  env: childEnv,
  timeout: PROBE_TIMEOUT_MS,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});

const finishNow = Date.now();
const stdout = typeof proc.stdout === "string" ? proc.stdout : "";
const stderr =
  typeof proc.stderr === "string"
    ? proc.stderr
    : proc.error
      ? String(proc.error.message ?? proc.error)
      : "";
const raw = proc.error === undefined ? parseAgyModelsOutput(stdout) : [];

if (proc.error === undefined && proc.status === 0 && raw.length > 0) {
  const families = [...new Set(raw.map((e) => modelFamilyOf(e.id)))];
  withModelsWrite({ requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    const prevPs = base.probeState;
    setOwn(doc.accounts, label, {
      raw,
      families,
      unsupported: { ...base.unsupported },
      atMs: finishNow,
      probeState: {
        lastAttemptAtMs: claimNow,
        consecutiveFailures: 0,
        nextEligibleAtMs: finishNow + ACCOUNT_MODELS_TTL_MS,
        lastOutcome: "ok",
        ...(prevPs?.observedParked !== undefined
          ? { observedParked: prevPs.observedParked }
          : {}),
      },
    });
    return { write: true, result: undefined };
  });
  removeDiskCache();
  const prevSet = new Set(previousFamilies);
  const newFamilies = families.filter((f) => !prevSet.has(f));
  console.log(
    `OK   ${label}: ${raw.length} models (${families.length} families)` +
      (newFamilies.length > 0
        ? `; new families: ${newFamilies.join(", ")}`
        : "; no new families"),
  );
  process.exit(0);
}

// Failure (§2.5 п.5): preserve previous catalog, record unrecognized + 30m backoff + new probeFailure streak.
withModelsWrite({ requireLock: false }, (doc) => {
  const prevRaw = Object.hasOwn(doc.accounts, label)
    ? doc.accounts[label]
    : undefined;
  const base = baseModelRecord(prevRaw);
  const prevPs = base.probeState;
  setOwn(doc.accounts, label, {
    raw: base.raw,
    families: base.families,
    unsupported: { ...base.unsupported },
    atMs: base.atMs,
    probeFailure: { count: 1, sinceMs: finishNow },
    probeState: {
      lastAttemptAtMs: claimNow,
      consecutiveFailures: 1,
      nextEligibleAtMs: finishNow + MODEL_PROBE_BACKOFF_BASE_MS,
      lastOutcome: "unrecognized",
      ...(prevPs?.observedParked !== undefined
        ? { observedParked: prevPs.observedParked }
        : {}),
    },
  });
  return { write: true, result: undefined };
});

const exitText =
  proc.error !== undefined
    ? "spawn-error"
    : proc.status !== null
      ? String(proc.status)
      : (proc.signal ?? "signal");
const tail = formatProbeStderrTail(
  stderr || (proc.error ? String(proc.error.message ?? proc.error) : ""),
);
fail(
  `agy models failed for ${label}: exit ${exitText}` +
    (tail !== "" ? ` — ${tail}` : ""),
  1,
);

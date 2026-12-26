#!/usr/bin/env node
/**
 * acp-web-gemini (legacy alias acp-argon) — ACP (JSON-RPC stdio) bridge to Google Gemini web client.
 * Wraps the patched google-gemini-cli driver (CDP + headless Chromium).
 *
 * Conforms strictly to docs/specs/provider-argon.md and ADR 0027.
 */
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as webTools from "./src/web-tools.mjs";
import { checkedAnswer, isShortNonAnswerShape, nonAnswer, collectTask, collectTaskAttachments, filterServiceLines, formatTaskToolResult, loadSettings, packTask, prepareTask, SEARCH_DIRECTIVE, taskInstruction, taskThread, taskTool } from "./src/inner-context.mjs";
import { gatherAgentContext } from "./src/fast-agent.mjs";
import { collectDiff } from "./src/review-git.mjs";
import * as journal from "./src/turn-journal.mjs";
import * as chats from "./src/chat-store.mjs";
import { classifyStudioFailure, filterStudioError, studioOutcomeReason } from "./src/aistudio-errors.mjs";
import { BUILTIN_QUOTA_PATTERNS, BUILTIN_UNAVAILABLE_PATTERNS, replaceWatchdogPatterns } from "./src/watchdog-patterns.mjs";
import {
  BUSY_WAITED_TTL_MS,
  DEFAULT_WAIT_BUSY_MS,
  busyVerdict,
  formatAccountUnavailableReason,
  formatBusyRefusalReason,
  formatUtcSec,
  orderCandidates,
  parsePoolSettings,
  resolveBusyWaitMs,
  resolveOrderRule,
} from "./src/account-order.mjs";
import fileEnvelope from "./src/file-envelope.cjs";
import { resultPaths, WorktreeWriter } from "./src/worktree-writer.mjs";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  unlinkSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  realpathSync,
  writeFileSync,
  appendFileSync,
  constants,
} from "node:fs";

export { BUILTIN_QUOTA_PATTERNS, BUILTIN_UNAVAILABLE_PATTERNS };

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "package.json"));
const browserGroups = require("./src/browser-groups.cjs");

// Diagnostics must stay off stdout — it is the JSON-RPC channel.
console.log = console.error;

const FAKE = process.env.WEB_GEMINI_FAKE === "1" || process.env.ARGON_FAKE === "1";
// Привязка к BB-треду приходит двумя каналами: argv `--bb-thread-id=`
// (запуск через deriveProviderOptions плагина) и env BB_THREAD_ID —
// единственный канал для `customAgents` provider-acp, чей argv статичен.
// В обоих случаях id проверяется через `bb thread show` до доверия.
const BB_THREAD_ARG = process.argv.find((arg) => arg.startsWith("--bb-thread-id=")) ??
  (process.env.BB_THREAD_ID ? "--bb-thread-id=" + process.env.BB_THREAD_ID : undefined);
const BB_THREAD_ID = BB_THREAD_ARG?.slice("--bb-thread-id=".length);
const SESSION_ACCESS = process.argv.find((arg) => arg.startsWith("--session-access="))?.split("=")[1];
export const SITE = process.env.WEB_GEMINI_SITE?.toLowerCase() === "aistudio" ? "aistudio" : "gemini";
const STUDIO = SITE === "aistudio";
const STUDIO_STOP_WAIT_MS = studioMs("STOP_WAIT_MS", 30_000);
const studioEmptyRecoveryMs = () => studioMs("EMPTY_RECOVERY_MS", 1_200_000);
const studioTaskBudget = () => Math.max(0, studioMs("MAX_INLINE_CHARS", 1_200_000) - 100_000);
const DEFAULT_STUDIO_FILES = process.env.WEB_GEMINI_AISTUDIO_FILES?.toLowerCase() === "upload" ? "upload" : "inline";
function studioMs(key, fallback, min = 1) {
  const value = Number(process.env["WEB_GEMINI_AISTUDIO_" + key] ?? fallback);
  return Number.isFinite(value) && value >= min ? value : fallback;
}
const WRITE_LAUNCH = !STUDIO && SESSION_ACCESS === "write" && Boolean(BB_THREAD_ID);
const FILE_CAPTURE_MARKER_BYTES = 64;
const FINAL_RESERVE_BYTES = 16_384;
const DELIVERY_PREFIX_BYTES = Buffer.byteLength("BBG_DELIVERY_" + "0".repeat(32) + "\n\n");
const WRITE_REFUSED = STUDIO ? "AI Studio provider is read-only" : "full grants read-only access; use accept-edits and a dedicated managed BB worktree for file output";
const HEADLESS = process.env.WEB_GEMINI_HEADLESS || process.env.ARGON_HEADLESS || process.env.GEMINI_HEADLESS || null;

export function resolveDefaultStateDir() {
  const geminiDir = join(homedir(), ".bb", "plugins", "provider-web-gemini");
  const argonDir = join(homedir(), ".bb", "plugins", "provider-argon");
  if (existsSync(geminiDir)) return geminiDir;
  if (existsSync(argonDir)) return argonDir;
  return geminiDir;
}

export function isNodeTestRuntime() {
  return Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test="));
}

function resolveStateDir() {
  const configured = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR;
  if (configured) return configured;
  const fallback = resolveDefaultStateDir();
  if (isNodeTestRuntime()) {
    throw new Error(`refusing to use default state directory under node --test: ${fallback}; set WEB_GEMINI_STATE_DIR or ARGON_STATE_DIR`);
  }
  return fallback;
}

const STATE_DIR = resolveStateDir();
const POOL_FILE = process.env.WEB_GEMINI_POOL_FILE || process.env.ARGON_POOL_FILE || join(STATE_DIR, "pool.json");
const LEDGER_FILE = join(STATE_DIR, "accounts-state.json");
const LOCK_FILE = join(STATE_DIR, "accounts-state.json.lock");
const LOCK_STALE_MS = 5000;
const LEASE_TTL_MS = 10 * 60_000;

let clockNow = () => Date.now();
let clockWaitSleep = (ms) => new Promise((r) => setTimeout(r, ms));
let clockLeaseRenewMs = 60_000;
let collectHook = null;
const nowMs = () => clockNow();
const waitSleep = (ms) => clockWaitSleep(ms);

export function _setClockHooks({ now, sleep: sleepFn, leaseRenewMs } = {}) {
  clockNow = typeof now === "function" ? now : () => Date.now();
  clockWaitSleep = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
  clockLeaseRenewMs = Number.isFinite(leaseRenewMs) && leaseRenewMs > 0 ? leaseRenewMs : 60_000;
}

export function _setCollectHook(fn) {
  collectHook = typeof fn === "function" ? fn : null;
}

export const MODELS = [
  { value: "neon", name: "Gemini 4 Neon" },
  { value: "carbon", name: "Gemini 4 Carbon" },
  { value: "hydrogen", name: "Gemini 4 Hydrogen" },
  { value: "pro", name: "Gemini 3.1 Pro" },
  { value: "flash-lite", name: "Gemini 3.5 Flash-Lite" },
];

export function resolveModelId(val) {
  if (!val || typeof val !== "string") return null;
  const v = val.toLowerCase().trim();
  if (v === "fast" || v === "flash" || v === "lite" || v.includes("flash-lite") || v.includes("flash")) return "flash-lite";
  if (v.includes("carbon")) return "carbon";
  if (v.includes("argon") || v.includes("neon")) return "neon";
  if (v.includes("hydrogen")) return "hydrogen";
  if (v.includes("pro")) return "pro";
  const exact = MODELS.find((m) => m.value === v || m.name.toLowerCase() === v);
  if (exact) return exact.value;
  return null;
}
// A marked group younger than this with a live foreign owner is treated as
// still launching (recordGroup precedes CDP readiness) — idle-reap skips it.
const GROUP_STARTUP_GRACE_MS = 60_000;
// 20 minutes (prevents timeout of long deep reviews on neon high).
const SEND_DEADLINE_MS = Number(process.env.WEB_GEMINI_SEND_DEADLINE_MS || process.env.ARGON_SEND_DEADLINE_MS) || 1_200_000;
// PLUG-371: абсолютный потолок хода — отдельный щедрый env (дефолт 4ч), только как страховка от вечного цикла.
const rawSessionCapMs = Number(process.env.WEB_GEMINI_SESSION_CAP_MS || process.env.ARGON_SESSION_CAP_MS);
const SESSION_CAP_MS = Number.isFinite(rawSessionCapMs) && rawSessionCapMs > 0 ? rawSessionCapMs : 4 * 3600_000;

// PLUG-291: каталоги веб-вложений (исходящие uploads, входящие downloads) и
// их чистка при старте — TTL 24ч и не более 20 файлов на каталог.
export const UPLOADS_DIR = join(STATE_DIR, "uploads");
export const DOWNLOADS_DIR = join(STATE_DIR, "downloads");
export const writeSpillPackage = webTools.writeSpillPackage;
const FILES_MAX_AGE_MS = 24 * 3600_000;
const FILES_KEEP_COUNT = 20;
const numEnv = (names, dflt) => {
  for (const name of [].concat(names)) {
    const v = Number(process.env[name]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return dflt;
};
const argonMaxUploadBytes = () => numEnv(["WEB_GEMINI_MAX_UPLOAD_BYTES", "ARGON_MAX_UPLOAD_BYTES"], 25 * 1024 * 1024);
const argonMaxUploadCount = () => Math.floor(numEnv(["WEB_GEMINI_MAX_UPLOAD_COUNT", "ARGON_MAX_UPLOAD_COUNT"], 5));

/* ---------- account pool loading (§3.1, §3.5.1) ---------- */
export function readPoolFile(poolFile = POOL_FILE) {
  if (!existsSync(poolFile)) {
    return { exists: false, unreadable: false, data: null, error: null };
  }
  try {
    const data = JSON.parse(readFileSync(poolFile, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { exists: true, unreadable: true, data: null, error: "pool file must contain a JSON object" };
    }
    return { exists: true, unreadable: false, data, error: null };
  } catch (e) {
    return { exists: true, unreadable: true, data: null, error: e?.message || String(e) };
  }
}

export function loadPool(stateDir = STATE_DIR, poolFile = POOL_FILE) {
  const byId = new Map();

  // 1. Primary: pool.json
  const poolRead = readPoolFile(poolFile);
  if (poolRead.exists && !poolRead.unreadable && Array.isArray(poolRead.data.accounts)) {
    for (const acc of poolRead.data.accounts) {
      if (!acc || !acc.id) continue;
      let profileDir = acc.profileDir || "";
      if (profileDir.startsWith("~/")) {
        profileDir = join(homedir(), profileDir.slice(2));
      } else if (profileDir.startsWith("~")) {
        profileDir = join(homedir(), profileDir.slice(1));
      }
      const cdp = String(acc.cdpPort ?? acc.cdp ?? 9222);
      if (!/^\d{2,5}$/.test(cdp)) continue;
      byId.set(acc.id, {
        id: acc.id,
        email: acc.email || `${acc.id}@example.com`,
        profileDir,
        profile: acc.profile || acc.id,
        cdp,
        tier: acc.tier || null,
        priority: Number.isInteger(acc.priority) ? acc.priority : 10,
      });
    }
  }

  // 2. Fallback / compatibility: $stateDir/accounts/<label>/backend.json
  const poolDir = join(stateDir, "accounts");
  try {
    if (existsSync(poolDir)) {
      for (const ent of readdirSync(poolDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (byId.has(ent.name)) continue;
        try {
          const b = JSON.parse(readFileSync(join(poolDir, ent.name, "backend.json"), "utf8"));
          const cdp = String(b.cdp ?? b.cdpPort ?? "");
          if (!/^\d{2,5}$/.test(cdp)) continue;
          let profileDir = b.profileDir || "";
          if (profileDir.startsWith("~/")) {
            profileDir = join(homedir(), profileDir.slice(2));
          } else if (profileDir.startsWith("~")) {
            profileDir = join(homedir(), profileDir.slice(1));
          }
          byId.set(ent.name, {
            id: ent.name,
            email: b.email || `${ent.name}@example.com`,
            profileDir,
            profile: b.profile || ent.name,
            cdp,
            tier: b.tier || null,
            priority: Number.isInteger(b.priority) ? b.priority : 10,
          });
        } catch {}
      }
    }
  } catch {}

  // 3. Migration fallback: ~/.config/argon-acp/accounts/*/backend.json if pool is empty
  if (byId.size === 0) {
    const legacyDir = join(homedir(), ".config", "argon-acp", "accounts");
    try {
      if (existsSync(legacyDir)) {
        for (const ent of readdirSync(legacyDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          if (byId.has(ent.name)) continue;
          try {
            const b = JSON.parse(readFileSync(join(legacyDir, ent.name, "backend.json"), "utf8"));
            const cdp = String(b.cdp ?? b.cdpPort ?? "");
            if (!/^\d{2,5}$/.test(cdp)) continue;
            let profileDir = b.profileDir || "";
            if (!profileDir && b.profile) {
              profileDir = join(homedir(), ".config", `google-chrome-${b.profile}`);
            } else if (profileDir.startsWith("~/")) {
              profileDir = join(homedir(), profileDir.slice(2));
            } else if (profileDir.startsWith("~")) {
              profileDir = join(homedir(), profileDir.slice(1));
            }
            byId.set(ent.name, {
              id: ent.name,
              email: b.email || `${ent.name}@example.com`,
              profileDir,
              profile: b.profile || ent.name,
              cdp,
              tier: b.tier || null,
              priority: Number.isInteger(b.priority) ? b.priority : 10,
            });
          } catch {}
        }
      }
    } catch {}
  }

  // 4. Env WEB_GEMINI_BACKENDS / ARGON_BACKENDS
  try {
    const rawBackends = process.env.WEB_GEMINI_BACKENDS || process.env.ARGON_BACKENDS || "";
    const arr = JSON.parse(rawBackends);
    if (Array.isArray(arr)) {
      for (const [i, b] of arr.entries()) {
        const id = b.id || `env-${i + 1}`;
        const cdp = String(b.cdp ?? b.cdpPort ?? 9222);
        if (!/^\d{2,5}$/.test(cdp)) continue;
        if (!byId.has(id)) {
          byId.set(id, {
            id,
            email: b.email || `${id}@example.com`,
            profileDir: b.profileDir || "",
            profile: b.profile || null,
            cdp,
            tier: b.tier || null,
            priority: Number.isInteger(b.priority) ? b.priority : 10,
          });
        }
      }
    }
  } catch {}

  // 5. Default fallback single profile
  if (byId.size === 0) {
    const envCdp = process.env.GEMINI_CDP_PORT || "9222";
    const envProfile =
      process.env.GEMINI_PROFILE_DIR || process.env.GEMINI_PROFILE || join(homedir(), ".gemini-cli-profile");
    byId.set("default", {
      id: "default",
      email: "default@example.com",
      profileDir: envProfile,
      profile: "default",
      cdp: /^\d{2,5}$/.test(envCdp) ? envCdp : "9222",
      tier: process.env.GEMINI_TIER || null,
      priority: 10,
    });
  }

  const backends = [...byId.values()];
  const settings = parsePoolSettings(poolRead.data, backends.map((b) => b.id), {
    models: MODELS,
    resolveModelId,
    unreadable: poolRead.unreadable,
  });

  return {
    backends,
    poolFile,
    poolExists: poolRead.exists,
    unreadable: poolRead.unreadable,
    readError: poolRead.error,
    rawPool: poolRead.data,
    settings,
  };
}

export function loadBackends(stateDir = STATE_DIR, poolFile = POOL_FILE) {
  return loadPool(stateDir, poolFile).backends;
}

const initialPool = loadPool();
export let BACKENDS = initialPool.backends;
export let POOL_SETTINGS = initialPool.settings;
const loggedSettingsIssues = new Set();

function logPoolSettingsIssues(settings = POOL_SETTINGS) {
  if (!settings || !Array.isArray(settings.issues) || settings.issues.length === 0) return;
  for (const issue of settings.issues) {
    const sig = JSON.stringify([issue.field, issue.key, issue.item, issue.why]);
    if (loggedSettingsIssues.has(sig)) continue;
    loggedSettingsIssues.add(sig);
    slog("pool:settings-invalid", {
      field: issue.field,
      key: issue.key,
      item: issue.item,
      why: issue.why,
    });
  }
}

export function refreshBackends(stateDir = STATE_DIR, poolFile = POOL_FILE) {
  const loaded = loadPool(stateDir, poolFile);
  BACKENDS = loaded.backends;
  POOL_SETTINGS = loaded.settings;
  loggedSettingsIssues.clear();
  return BACKENDS;
}
const cdpUrlOf = (b) => `http://localhost:${b.cdp}`;

/* ---------- state lock and ledger: accounts-state.json (§3.1-§3.2) ---------- */
function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function acquireLock(lockPath = LOCK_FILE) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR);
      closeSync(fd);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {}
      const start = Date.now();
      while (Date.now() - start < 40) {}
    }
  }
  throw new Error("accounts-state lock held for over 10s");
}

function releaseLock(lockPath = LOCK_FILE) {
  try {
    unlinkSync(lockPath);
  } catch {}
}

export function loadState(ledgerPath = LEDGER_FILE) {
  let state = { accounts: Object.create(null), leases: Object.create(null) };
  try {
    if (existsSync(ledgerPath)) {
      const raw = JSON.parse(readFileSync(ledgerPath, "utf8"));
      state.accounts = Object.assign(Object.create(null), raw.accounts || {});
      const loadedAt = nowMs();
      for (const acc of Object.values(state.accounts)) {
        for (const health of [acc, ...Object.values(acc?.sites ?? {})]) {
          if (Array.isArray(health?.lockedModels)) {
            health.lockedModels = [...new Set(health.lockedModels.map((m) => resolveModelId(m) || m))];
          }
          // r38: кулдаун модели — ключи нормализуются как lockedModels,
          // истёкшие и нечисловые записи удаляются при загрузке.
          if (health && Object.hasOwn(health, "modelCooldowns")) {
            const cooled = Object.create(null);
            if (health.modelCooldowns && typeof health.modelCooldowns === "object" && !Array.isArray(health.modelCooldowns)) {
              for (const [model, until] of Object.entries(health.modelCooldowns)) {
                if (!Number.isFinite(until) || until <= loadedAt) continue;
                const key = resolveModelId(model) || String(model).toLowerCase();
                cooled[key] = Math.max(cooled[key] ?? 0, until);
              }
            }
            health.modelCooldowns = { ...cooled };
          }
          // r39: истёкшие и нечисловые отметки uploadFailedUntilMs удаляются при загрузке.
          if (health && Object.hasOwn(health, "uploadFailedUntilMs")) {
            if (!Number.isFinite(health.uploadFailedUntilMs) || health.uploadFailedUntilMs <= loadedAt) {
              delete health.uploadFailedUntilMs;
            }
          }
        }
      }
      state.leases = Object.assign(Object.create(null), raw.leases || {});
      if (raw.breaker) state.breaker = raw.breaker;
      if (raw.breakers) state.breakers = raw.breakers;
    }
  } catch (e) {
    if (e.code !== "ENOENT" && existsSync(ledgerPath)) {
      try { renameSync(ledgerPath, `${ledgerPath}.corrupt-${Date.now()}`); } catch {}
    }
  }

  // Prune expired or dead leases
  const now = nowMs();
  for (const [id, lease] of Object.entries(state.leases)) {
    if (!lease || now - (lease.acquiredMs || 0) >= LEASE_TTL_MS || !isPidAlive(lease.pid)) {
      delete state.leases[id];
      // The lease and account reservation are written together. A crashed
      // provider leaves both behind, including before the first convId exists.
      const account = state.accounts[id];
      if (lease && account?.owner?.startsWith(`${lease.pid}:`)) {
        account.inUseUntilMs = 0;
        account.owner = null;
      }
    }
  }

  return state;
}

function saveState(state, ledgerPath = LEDGER_FILE) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const tmp = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
  const data = {
    accounts: state.accounts || {},
    leases: state.leases || {},
  };
  if (state.breaker) data.breaker = state.breaker;
  if (state.breakers) data.breakers = state.breakers;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, ledgerPath);
}

export function withStateLock(fn, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE) {
  acquireLock(lockPath);
  try {
    const state = loadState(ledgerPath);
    const result = fn(state);
    saveState(state, ledgerPath);
    return result;
  } finally {
    releaseLock(lockPath);
  }
}

export async function releaseLease(backendId) {
  if (!backendId) return;
  try {
    withStateLock((state) => {
      if (state.leases && state.leases[backendId]) {
        if (state.leases[backendId].pid === process.pid) {
          delete state.leases[backendId];
        }
      }
      const acc = state.accounts[backendId];
      if (acc && acc.owner && acc.owner.startsWith(`${process.pid}:`)) {
        acc.inUseUntilMs = 0;
        acc.owner = null;
      }
    });
  } catch {}
}

const accEntry = (state, id) =>
  Object.hasOwn(state.accounts, id) ? state.accounts[id] : undefined;
const accEnsure = (state, id, site) => {
  if (!Object.hasOwn(state.accounts, id) || typeof state.accounts[id] !== "object" || state.accounts[id] === null) {
    state.accounts[id] = site === "gemini" ? { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null } : { lastUsedMs: 0 };
  }
  return state.accounts[id];
};

export function siteHealth(entry, site, create = false) {
  if (!entry || site === "gemini") return entry;
  if (!create) return entry.sites?.[site];
  entry.sites ??= {};
  return entry.sites[site] ??= { cooldownUntilMs: 0, parkedReason: null, lockedModels: [], lastError: null };
}

// r38 (provider-argon §3.4 «Модели нет в выборе»): модель на аккаунте
// недоступна, пока modelCooldowns[<модель>] в будущем.
export function modelCooldownUntil(health, model, now = nowMs()) {
  const until = model ? health?.modelCooldowns?.[model] : 0;
  return Number.isFinite(until) && until > now ? until : 0;
}

function uploadFailedUntil(health, site, now = nowMs()) {
  if (site !== "gemini") return 0;
  const until = health?.uploadFailedUntilMs ?? 0;
  return Number.isFinite(until) && until > now ? until : 0;
}

export function getAccountTier(b, state) {
  if (!b) return "pro";
  const e = accEntry(state, b.id);
  if (e?.lockedModels && e.lockedModels.includes("carbon")) {
    return "pro";
  }
  if (e?.tier) {
    return e.tier.toLowerCase() === "ultra" ? "ultra" : "pro";
  }
  if (b?.tier) {
    return b.tier.toLowerCase() === "ultra" ? "ultra" : "pro";
  }
  return "pro";
}

export function getAccountPriority(b, state) {
  if (!b) return 10;
  const e = accEntry(state, b.id);
  if (typeof e?.priority === "number" && Number.isInteger(e.priority) && e.priority >= 0) {
    return e.priority;
  }
  if (typeof b?.priority === "number" && Number.isInteger(b.priority) && b.priority >= 0) {
    return b.priority;
  }
  return 10;
}

function leaseInfo(state, b, owner, now) {
  const l = state.leases && state.leases[b.id];
  if (l && l.pid !== process.pid && now - (l.acquiredMs || 0) < LEASE_TTL_MS && isPidAlive(l.pid)) {
    return {
      until: l.acquiredMs + LEASE_TTL_MS,
      startedMs: Number.isFinite(l.startedMs) ? l.startedMs : null,
      model: typeof l.model === "string" && l.model ? l.model : null,
      site: typeof l.site === "string" && l.site ? l.site : null,
      waitedOut: l.waitedOut && typeof l.waitedOut === "object" ? l.waitedOut : null,
      rawLease: l,
    };
  }
  const e = accEntry(state, b.id);
  if (e && (e.inUseUntilMs ?? 0) > now && e.owner !== owner) {
    return {
      until: e.inUseUntilMs,
      startedMs: null,
      model: null,
      site: null,
      waitedOut: null,
      rawLease: null,
    };
  }
  return null;
}

function leasedUntil(state, b, owner, now) {
  return leaseInfo(state, b, owner, now)?.until ?? 0;
}

// A port whose browser-group marker is flagged `reaping` is off-limits for
// new leases while the mark is fresh — the teardown owner frees it shortly.
function reapingBusyUntil(stateDir, port, now) {
  const meta = browserGroups.readMarker(stateDir, port);
  return browserGroups.isReaping(meta, now) ? meta.reaping.sinceMs + browserGroups.REAPING_TTL_MS : 0;
}

function inspectBackend(b, state, owner, now, reqModel, stateDir, site) {
  const entry = accEntry(state, b.id);
  const health = siteHealth(entry, site);
  const cool = health?.cooldownUntilMs ?? 0;
  return {
    priority: getAccountPriority(b, state),
    tier: getAccountTier(b, state),
    lastUsedMs: entry?.lastUsedMs ?? 0,
    locked: Boolean(reqModel && health?.lockedModels?.includes(reqModel)),
    modelCooldownUntil: modelCooldownUntil(health, reqModel, now),
    cooldownUntil: cool > now ? cool : 0,
    parkedReason: cool > now ? (health?.parkedReason ?? null) : null,
    uploadFailedUntil: uploadFailedUntil(health, site, now),
    lease: leaseInfo(state, b, owner, now),
    reapingUntil: reapingBusyUntil(stateDir, b.cdp, now),
  };
}

function buildSkippedForPicked(pickedId, backends, state, owner, now, reqModel, stateDir, site, orderRule = null, excludeId = null, hasFiles = false) {
  const res = orderCandidates({
    backends,
    orderRule,
    excludeId,
    site,
    model: reqModel,
    now,
    hasFiles,
    inspect: (b) => inspectBackend(b, state, owner, now, reqModel, stateDir, site),
  });
  const byId = new Map(res.skipped.map((entry) => [entry.account, entry]));
  if (res.winner && res.winner.id !== pickedId) {
    byId.set(res.winner.id, { account: res.winner.id, why: "later" });
  }
  const skipped = [];
  for (const b of backends) {
    if (b.id === pickedId) continue;
    const item = byId.get(b.id);
    if (item) skipped.push(item);
  }
  return skipped;
}

export function pickBackendFromState(
  state,
  excludeId,
  owner,
  now,
  requestedModel = null,
  backends = BACKENDS,
  stateDir = STATE_DIR,
  site = SITE,
  options = {},
) {
  const poolSettings = options.poolSettings !== undefined
    ? options.poolSettings
    : (backends === BACKENDS ? POOL_SETTINGS : null);

  if (poolSettings?.unreadable) {
    return { poolUnreadable: true, none: true, order: null, strict: false, skipped: [] };
  }

  const req = requestedModel ? (resolveModelId(requestedModel) || requestedModel.toLowerCase()) : null;
  const orderRule = resolveOrderRule(poolSettings, req).rule;
  const busyWaitSetting = resolveBusyWaitMs(poolSettings, req).value;
  const hasFiles = Boolean(options.hasFiles);
  const applyBusyWait = Boolean(options.applyBusyWait && busyWaitSetting !== null);
  const triedAny = Boolean(options.triedAny);

  const evalRes = orderCandidates({
    backends,
    orderRule,
    excludeId,
    site,
    model: req,
    now,
    hasFiles,
    inspect: (b) => inspectBackend(b, state, owner, now, req, stateDir, site),
  });

  if (evalRes.winner) {
    return {
      backend: evalRes.winner,
      by: evalRes.by,
      order: evalRes.order,
      strict: evalRes.strict,
      skipped: evalRes.skipped,
    };
  }

  if (evalRes.candidates.length === 0) {
    if (!triedAny && orderRule && evalRes.candidatesWithoutOrder.length > 0) {
      return {
        noneAllowed: true,
        none: true,
        order: evalRes.order,
        strict: evalRes.strict,
        skipped: evalRes.skipped,
      };
    }
    return {
      none: true,
      order: evalRes.order,
      strict: evalRes.strict,
      skipped: evalRes.skipped,
    };
  }

  const verdict = busyVerdict({
    candidates: evalRes.candidates,
    now,
    site,
    model: req,
    hasOrder: Boolean(orderRule),
    busyWaitSetting,
    applyBusyWait,
    explicitAccount: false,
    waitDeadline: options.waitDeadline ?? null,
    turnDeadline: options.turnDeadline ?? Infinity,
    leaseTtlMs: LEASE_TTL_MS,
  });

  if (verdict.kind === "cooled") {
    return {
      cooledUntil: verdict.cooledUntil,
      order: evalRes.order,
      strict: evalRes.strict,
      skipped: evalRes.skipped,
    };
  }
  if (verdict.kind === "busy") {
    return {
      busyUntil: verdict.busyUntil,
      waitable: verdict.waitable,
      holders: verdict.holders,
      noWait: verdict.noWait,
      alreadyWaited: verdict.alreadyWaited,
      order: evalRes.order,
      strict: evalRes.strict,
      skipped: evalRes.skipped,
    };
  }
  return {
    none: true,
    order: evalRes.order,
    strict: evalRes.strict,
    skipped: evalRes.skipped,
  };
}

export function acquireInState(state, b, owner, now, site = SITE, model = null) {
  const e = accEnsure(state, b.id, site);
  e.lastUsedMs = now;
  e.inUseUntilMs = now + LEASE_TTL_MS;
  e.owner = owner;
  siteHealth(e, site, true).parkedReason = null;
  // `cdp` lets non-ACP readers (the driver's stopChrome teardown) map the
  // lease to a browser-group port without loading the backend pool.
  // r42 (PLUG-600 §3.5.3): startedMs (not modified by renewal), model and site.
  const normModel = model ? (resolveModelId(model) || String(model).toLowerCase()) : null;
  state.leases[b.id] = {
    pid: process.pid,
    acquiredMs: now,
    startedMs: now,
    cdp: b.cdp,
    model: normModel,
    site: site || SITE,
  };
  // PLUG-374: the lease holder owns the browser group on this port — under
  // the same lock, so reapers always see a live verifiable owner. A refusal
  // (marker lock unavailable) must be recorded, not swallowed (заход 7).
  try {
    browserGroups.adoptGroup(STATE_DIR, b.cdp);
  } catch (e) {
    slog("lease:adopt-group-error", { cdp: b.cdp, error: String(e) });
  }
}

function markWaitedOut(waitable, model, now, site = SITE, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE) {
  if (!model || !Array.isArray(waitable) || waitable.length === 0) return;
  try {
    withStateLock((state) => {
      for (const c of waitable) {
        const id = c?.backend?.id;
        if (!id) continue;
        const l = state.leases?.[id];
        if (!l || l.pid === process.pid) continue;
        if (now - (l.acquiredMs || 0) >= LEASE_TTL_MS || !isPidAlive(l.pid)) continue;
        if (!l.waitedOut || typeof l.waitedOut !== "object") l.waitedOut = {};
        l.waitedOut[model] = { at: now, site };
      }
    }, ledgerPath, lockPath);
  } catch {}
}

/* ---------- parse reset time (§3.4) ---------- */
export function parseResetTimeMs(msg, nowMs = Date.now()) {
  const str = String(msg || "");
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

  // English format
  const enMatch = str.match(
    /Limit resets (?:on\s+)?(?:([A-Za-z]+)\s+(\d{1,2}),?\s+|tomorrow\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i
  );
  if (enMatch) {
    const monthStr = enMatch[1];
    const dayStr = enMatch[2];
    let hour = parseInt(enMatch[3], 10);
    const minute = enMatch[4] ? parseInt(enMatch[4], 10) : 0;
    const ampm = enMatch[5]?.toUpperCase();

    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;

    const d = new Date(nowMs);
    d.setSeconds(0, 0);
    d.setHours(hour, minute, 0, 0);

    if (monthStr && dayStr) {
      const mIdx = monthNames.findIndex((m) => monthStr.toLowerCase().startsWith(m));
      if (mIdx >= 0) {
        d.setMonth(mIdx, parseInt(dayStr, 10));
        if (nowMs - d.getTime() > 30 * 86_400_000) {
          d.setFullYear(d.getFullYear() + 1);
        }
      }
    } else if (/tomorrow/i.test(enMatch[0])) {
      d.setDate(d.getDate() + 1);
    } else {
      if (d.getTime() <= nowMs) {
        d.setDate(d.getDate() + 1);
      }
    }
    return d.getTime() + 2 * 60_000;
  }

  // Russian format
  const ruMatch = str.match(/(?:Лимит\s+)?(?:обновится|сбросится)[^0-9]*(\d{1,2}):(\d{2})/i);
  if (ruMatch) {
    let hour = parseInt(ruMatch[1], 10);
    const minute = parseInt(ruMatch[2], 10);
    const d = new Date(nowMs);
    d.setSeconds(0, 0);
    d.setHours(hour, minute, 0, 0);

    if (/завтра/i.test(str)) {
      d.setDate(d.getDate() + 1);
    } else if (d.getTime() <= nowMs) {
      d.setDate(d.getDate() + 1);
    }
    return d.getTime() + 2 * 60_000;
  }

  return null;
}

/* ---------- prompt-size guard (PLUG-281, §2.2/§4.1) ---------- */
// Unset → 100000 (below the observed ~120KB insertText hang). AI Studio fills a plain
// textarea without insertText, so there the default is its own message limit.
// WEB_GEMINI_MAX_PROMPT_BYTES or ARGON_MAX_PROMPT_BYTES=N overrides; non-positive → no limit.
export function webGeminiMaxPromptBytes() {
  const raw = process.env.WEB_GEMINI_MAX_PROMPT_BYTES ?? process.env.ARGON_MAX_PROMPT_BYTES;
  const fallback = STUDIO ? studioMs("MAX_INLINE_CHARS", 1_200_000) : 100_000;
  if (raw == null || raw === "") return fallback;
  const v = Number(raw);
  // NaN/garbage → default; non-positive → explicit "no limit".
  return Number.isFinite(v) ? (v > 0 ? v : Number.POSITIVE_INFINITY) : fallback;
}

// Central outbound-text check applied to every send to Gemini (§2.2):
// session/prompt text here, and the driver repeats it at the last boundary
// before page work so internal sends (packed/tool-loop messages) are covered.
export function promptTooLargeError(text) {
  const bytes = Buffer.byteLength(text || "", "utf8");
  const limit = webGeminiMaxPromptBytes();
  if (bytes <= limit) return null;
  const err = new Error(
    `prompt too large: ${bytes} bytes exceeds limit ${limit} bytes (WEB_GEMINI_MAX_PROMPT_BYTES). Shrink the request and retry.`
  );
  err.code = "WEB_GEMINI_PROMPT_TOO_LARGE";
  return err;
}

/* ---------- bb <system_instructions> strip (PLUG-285, §2.2) ---------- */
// bb кладёт свой агентский контекст (~29 КБ инструкций плагинов, манифеста
// инструментов и навыков) первым текст-блоком session/prompt. Веб-Gemini
// читал его как «нет инструментов и сети» и отказывался работать
// (инциденты 16.11). Блок, чей текст начинается с маркера
// `<system_instructions>`, — целиком bb-инъекция и вырезается до склейки;
// упоминание метки внутри пользовательского текста блок не портит.
const BB_SYSTEM_INSTRUCTIONS_MARKER = "<system_instructions>";
export function isBbSystemInstructionsBlock(block) {
  return Boolean(
    block &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trimStart().startsWith(BB_SYSTEM_INSTRUCTIONS_MARKER)
  );
}

/* ---------- PLUG-291: пользовательские файлы-вложения ---------- */

// Чистка каталогов uploads/downloads при старте: файлы старше maxAgeMs и
// сверх keep последних по mtime удаляются.
export function pruneDir(dir, { maxAgeMs = FILES_MAX_AGE_MS, keep = FILES_KEEP_COUNT, protectedPaths = null } = {}) {
  let removed = 0;
  try {
    if (!existsSync(dir)) return { removed };
    const now = Date.now();
    const ents = readdirSync(dir)
      .map((n) => {
        try {
          return { n, st: statSync(join(dir, n)) };
        } catch {
          return null;
        }
      })
      .filter((e) => e && e.st.isFile() && !(protectedPaths && protectedPaths.has(join(dir, e.n))))
      .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    let remaining = ents.length;
    for (const e of ents) {
      if (now - e.st.mtimeMs > maxAgeMs || remaining > keep) {
        try {
          unlinkSync(join(dir, e.n));
          removed += 1;
          remaining -= 1;
        } catch {}
      }
    }
  } catch {}
  return { removed };
}

// Корни, в пределах которых разрешена отправка локальных файлов в Gemini:
// cwd сессии + additionalDirectories/roots из session/new|load.
function uploadRootsFor(s) {
  const roots = [];
  const extra = s && Array.isArray(s.roots) ? s.roots : [];
  const threadStorage = process.env.BB_THREAD_STORAGE;
  if (threadStorage?.trim()) {
    try {
      const storage = realpathSync(threadStorage);
      const attachments = realpathSync(join(storage, "Attachments"));
      if (attachments.startsWith(storage + sep)) roots.push(attachments);
    } catch {}
  }
  for (const r of [s && s.cwd, ...extra]) {
    if (typeof r !== "string" || !r.trim()) continue;
    try {
      roots.push(realpathSync(r));
    } catch {}
  }
  return roots;
}

// additionalDirectories/roots из params session/new|load → список каталогов.
// Принимаются строки и объекты { uri: "file://…" }.
function dirRootsFrom(p) {
  const list = [];
  const raw = p
    ? Array.isArray(p.additionalDirectories)
      ? p.additionalDirectories
      : Array.isArray(p.roots)
        ? p.roots
        : []
    : [];
  for (const r of raw) {
    if (typeof r === "string" && r.trim()) {
      list.push(r);
      continue;
    }
    const uri = r && typeof r.uri === "string" ? r.uri : "";
    if (uri.startsWith("file://")) {
      try {
        list.push(decodeURIComponent(new URL(uri).pathname));
      } catch {}
    }
  }
  return list;
}

/**
 * Собрать локальные файлы-вложения из блоков ACP-промпта. Берутся
 * resource_link с uri=file://… и блоки image/localFile/localImage с полем
 * path; URL и не-файловые ресурсы не загружаются. Каждый путь проверяется:
 * существует, обычный файл, ≤ WEB_GEMINI_MAX_UPLOAD_BYTES, внутри корней сессии,
 * не в чёрном списке чувствительных файлов. Ошибка → { error } —
 * session/prompt отвечает JSON-RPC -32602.
 */
export function collectUploadFiles(promptBlocks, s, { limitCount = true } = {}) {
  const cands = [];
  for (const b of promptBlocks || []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "resource_link" && typeof b.uri === "string") {
      if (!b.uri.startsWith("file://")) continue;
      let p;
      try {
        p = decodeURIComponent(new URL(b.uri).pathname);
      } catch {
        continue;
      }
      cands.push({ path: p, block: b });
    } else if (
      (b.type === "localFile" || b.type === "localImage" || b.type === "image") &&
      typeof b.path === "string" &&
      b.path.trim()
    ) {
      cands.push({ path: b.path, block: b });
    }
  }
  const maxCount = argonMaxUploadCount();
  const maxBytes = argonMaxUploadBytes();
  const roots = uploadRootsFor(s);
  // Относительные path из блоков (image/localFile) резолвятся от cwd
  // сессии, а не от process.cwd() сервера.
  const base = (s && typeof s.cwd === "string" && s.cwd.trim()) || ".";
  const out = [];
  const seen = new Set();
  for (const { path: raw, block } of cands) {
    const abs = resolve(base, raw);
    let st;
    try {
      st = statSync(abs);
    } catch {
      return { error: `upload file not found: ${raw}` };
    }
    if (!st.isFile()) return { error: `upload path is not a file: ${raw}` };
    if (st.size > maxBytes) {
      return {
        error: `upload file too large: ${raw} (${st.size} bytes exceeds limit ${maxBytes} bytes)`,
      };
    }
    let real;
    try {
      real = realpathSync(abs);
    } catch {
      real = abs;
    }
    const root = roots.find((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep));
    if (!root) return { error: `upload file outside session roots: ${raw}` };
    const rel = relative(root, real);
    const sensitiveNames = [
      basename(real),
      rel,
      block.name,
      block.title,
      block.filename,
      block.fileName,
      block.resource?.name,
    ];
    if (sensitiveNames.some((name) => webTools.isSensitivePath(name))) {
      return { error: `upload denied to sensitive file: ${rel}` };
    }
    if (seen.has(real)) continue;
    seen.add(real);
    // Лимит считается по уникальным файлам после дедупликации:
    // N блоков на один и тот же файл — это один файл.
    if (limitCount !== false && out.length >= maxCount) {
      return {
        error: `too many upload files: exceeds limit ${maxCount} (WEB_GEMINI_MAX_UPLOAD_COUNT)`,
      };
    }
    out.push(real);
  }
  return { files: out };
}

/* ---------- classify failure (§3.4) ---------- */

// PLUG-286: driver/page faults — selector and navigation timeouts, page
// crashes, CDP/network drops — are transient browser-session failures, never
// DOM proof that the model is missing. They are rotatable so the turn
// retries on the next account inside the deadline, and parkedReason stays
// null so a repeat surfaces to the caller without parking the account
// (previously such errors could land on 6h model-unavailable).
const DRIVER_TRANSIENT_RE =
  /timeout|timed out|waiting for selector|waiting failed|target (?:closed|crashed|destroyed)|session closed|protocol error|websocket|connection (?:closed|refused|reset)|net::err_|navigation (?:failed|timeout)|frame (?:was )?detached|execution context (?:was destroyed|is not available)|inspected target navigated|browser (?:has been |was )?closed|page crashed|econnrefused|econnreset|socket hang up|failed to become ready|did not start within/i;

const dialogWaveStem = (site) => site === "aistudio" ? "aistudio-dialog-wave" : "dialog-wave";

function withWaveLock(stateDir, site, fn) {
  const lockPath = join(stateDir, dialogWaveStem(site) + ".lock");
  acquireLock(lockPath);
  try {
    return fn();
  } finally {
    releaseLock(lockPath);
  }
}

export function checkDialogWave(dialogText, accountId, now = Date.now(), stateDir = STATE_DIR, site = SITE) {
  const text120 = String(dialogText || "").slice(0, 120).trim();
  const windowMs = 30 * 60_000;
  return withWaveLock(stateDir, site, () => {
    const waveFile = join(stateDir, dialogWaveStem(site) + ".json");
    let state = { entries: [], warned: [] };
    try {
      if (existsSync(waveFile)) {
        state = JSON.parse(readFileSync(waveFile, "utf8"));
        if (!Array.isArray(state.entries)) state.entries = [];
        if (!Array.isArray(state.warned)) state.warned = [];
      }
    } catch {}

    state.entries = state.entries.filter((e) => now - e.ts <= windowMs);
    state.entries.push({ text120, accountId, ts: now });

    // Warned entries expire with the 30-minute window so subsequent waves trigger driver:dialog-wave again
    state.warned = (state.warned || [])
      .map((w) => (typeof w === "string" ? { text120: w, ts: 0 } : w))
      .filter((w) => w && typeof w.text120 === "string" && now - w.ts <= windowMs);

    const accounts = new Set(
      state.entries
        .filter((e) => e.text120 === text120 && e.accountId)
        .map((e) => e.accountId)
    );
    const isWave = accounts.size >= 3;
    const hasWarned = state.warned.some((w) => w.text120 === text120);
    if (isWave && !hasWarned) {
      state.warned.push({ text120, ts: now });
      slog("driver:dialog-wave", { text120, accountCount: accounts.size, accounts: Array.from(accounts) });
      console.warn(`[web-gemini] Dialog wave detected across ${accounts.size} accounts for: ${text120}`);
    }
    try {
      const tmp = `${waveFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      renameSync(tmp, waveFile);
    } catch {}
    return isWave;
  });
}
export function _resetDialogWaveHistory(stateDir = STATE_DIR, site = SITE) {
  try {
    const lockPath = join(stateDir, dialogWaveStem(site) + ".lock");
    try { unlinkSync(lockPath); } catch {}
    const waveFile = join(stateDir, dialogWaveStem(site) + ".json");
    try { unlinkSync(waveFile); } catch {}
  } catch {}
}

export function getThoughtsLogPath(stateDir, sessionId, tj = null) {
  if (tj && tj.sessKey && tj.turn) {
    const dir = journal.turnDir(stateDir, tj.sessKey, tj.turn.turnNo);
    return join(dir, "thoughts.jsonl");
  }
  return join(stateDir, "sessions", sessionId, "thoughts.jsonl");
}

export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  let s = rawUrl.trim();
  try {
    const parsed = new URL(s);
    parsed.username = "";
    parsed.password = "";
    const sensitiveParamRegex = /^(?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|secret|password|passwd|bearer|sid|f\.sid|f_sid|session_id|sessionid|cookie|client_secret)$/i;
    const toDelete = [];
    for (const [k] of parsed.searchParams.entries()) {
      if (sensitiveParamRegex.test(k) || /(?:token|secret|password|auth|cookie|passwd)/i.test(k)) {
        toDelete.push(k);
      }
    }
    for (const k of toDelete) {
      parsed.searchParams.delete(k);
    }
    s = parsed.toString();
  } catch {
    s = s.replace(/(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+@/g, "$1");
    s = s.replace(/(^|[\s?&;])(access_token|refresh_token|id_token|auth_token|token|api_key|apikey|secret|password|passwd|bearer|sid|f\.sid|f_sid|session_id|sessionid|cookie|client_secret)=[^&\s#;,]*/gi, "$1$2=[REDACTED]");
  }
  return s;
}

export function sanitizeThoughtString(str) {
  if (typeof str !== "string") return str;
  let val = str;
  // 1. Strip URL credentials: https://user:pass@host -> https://host
  val = val.replace(/(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+@/g, "$1");
  // 2. Structural URL sanitization for URLs found in text
  val = val.replace(/https?:\/\/[^\s<>"'()]+/g, (u) => sanitizeUrl(u));
  // 3. Mask Authorization headers and Bearer tokens (with or without token value)
  val = val.replace(/\b(?:authorization\s*:\s*)(?:bearer|basic)(\s+[A-Za-z0-9_\-\.~+/=]+|\s*)/gi, "Authorization: [REDACTED]");
  val = val.replace(/\b(?:authorization\s*:\s*)\S+/gi, "Authorization: [REDACTED]");
  val = val.replace(/\bbearer\s*[:=]\s*\S+/gi, "Bearer: [REDACTED]");
  val = val.replace(/\bbearer(?:\s+(?!\[REDACTED\])[A-Za-z0-9_\-\.~+/=]{4,}|\s*(?![:=]|\s*\[REDACTED\])\b)/gi, "Bearer [REDACTED]");
  // 4. Mask Cookie headers (entire line / all pairs, including second and further pairs)
  val = val.replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/gi, "Cookie: [REDACTED]");
  // 5. Mask sensitive parameters in query strings or assignments
  val = val.replace(/(^|[\s?&;])(access_token|refresh_token|id_token|auth_token|token|api_key|apikey|secret|password|passwd|bearer|sid|f\.sid|f_sid|session_id|sessionid|cookie|client_secret)\s*([:=])\s*[^&\s#;,]+/gi, (m, p1, p2, p3) => `${p1}${p2}${p3 === ":" ? ": " : "="}[REDACTED]`);
  return val;
}

export function sanitizeThoughtPayload(payload) {
  if (typeof payload === "string") {
    return sanitizeThoughtString(payload);
  }
  if (!payload || typeof payload !== "object") return payload;
  const sanitized = Array.isArray(payload) ? [] : {};
  for (const [k, v] of Object.entries(payload)) {
    if (/^(?:cookie|token|auth|authorization|sid|f\.sid|f_sid|password|secret|bearer|access_token|refresh_token|apikey|api_key)$/i.test(k) ||
        /(?:cookie|token|auth|authorization|password|secret|passwd)/i.test(k)) {
      continue;
    }
    if (typeof v === "string") {
      if (k === "url" || k === "uri") {
        sanitized[k] = sanitizeUrl(v);
      } else {
        sanitized[k] = sanitizeThoughtString(v);
      }
    } else if (typeof v === "object" && v !== null) {
      sanitized[k] = sanitizeThoughtPayload(v);
    } else {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

export function appendThoughtLog(filePath, eventType, payload) {
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const entry = JSON.stringify({
      time: new Date().toISOString(),
      event: eventType,
      payload: sanitizeThoughtPayload(payload),
    }) + "\n";
    appendFileSync(filePath, entry, { mode: 0o600 });
  } catch {}
}

export const MODEL_COOLDOWN_MS = 6 * 3600_000;

export function classifyFailure(err, authHint = null) {
  if (err?.name === "AiStudioError") return classifyStudioFailure(err, parseResetTimeMs);
  const message = (err?.message || String(err || "")).trim();

  // site-error (provider-argon §3.4 r38, inner-agent §7.4.6): the page showed
  // an error block in the response and one retry did not help. No cooldown,
  // no parking; rotation only for a new chat by the general rule.
  if (err?.code === "WEB_GEMINI_SITE_ERROR") {
    return { category: "site-error", cooldownMs: 0, untilMs: 0, rotatable: true, parkedReason: null };
  }

  // 0. unknown-dialog
  if (
    (err && (err.code === "WEB_GEMINI_UNKNOWN_DIALOG" || err.code === "ARGON_UNKNOWN_DIALOG" || err.code === "WEB_GEMINI_DIALOG_UNCLOSED")) ||
    /unknown dialog/i.test(message)
  ) {
    return {
      category: "unknown-dialog",
      cooldownMs: 900_000,
      untilMs: Date.now() + 900_000,
      rotatable: true,
      parkedReason: "unknown-dialog",
    };
  }

  // 1. auth-dead
  if (
    authHint ||
    /not logged in|sign[- ]in|войти|check login status|auth_required|not authenticated/i.test(message)
  ) {
    return {
      category: "auth-dead",
      cooldownMs: 7 * 24 * 3600_000,
      untilMs: Date.now() + 7 * 24 * 3600_000,
      rotatable: true,
      parkedReason: "auth-dead",
    };
  }

  // 2. transient (stream caps + driver/page faults, PLUG-286, PLUG-371)
  if (
    /generation still running after (?:540|900|\d+)s cap|generation did not complete within (?:540|900|\d+)s cap|stream_timeout|argon_stream_timeout|web_gemini_stream_timeout|hung page|stalled generation|generation stalled/i.test(
      message
    ) ||
    (err && (err.code === "WEB_GEMINI_STREAM_TIMEOUT" || err.code === "ARGON_STREAM_TIMEOUT" || err.code === "WEB_GEMINI_STALLED" || err.code === "ARGON_STALLED" || err.name === "TimeoutError")) ||
    DRIVER_TRANSIENT_RE.test(message)
  ) {
    return {
      category: "transient",
      cooldownMs: 0,
      untilMs: 0,
      rotatable: true,
      parkedReason: null,
    };
  }

  // 3. rate-limit
  const parsedReset = parseResetTimeMs(message);
  if (
    parsedReset !== null ||
    /rate-limit|rate limit|quota|limit resets|thinking level unavailable|thinking level is rate-limited|try again later|too many requests|лимит|повторите попытку позже/i.test(
      message
    )
  ) {
    const now = Date.now();
    let untilMs = parsedReset ?? now + 30 * 60_000;
    let cooldownMs = Math.max(0, untilMs - now);
    cooldownMs = Math.min(cooldownMs, 7 * 86_400_000);
    untilMs = now + cooldownMs;
    return {
      category: "rate-limit",
      cooldownMs,
      untilMs,
      rotatable: true,
      parkedReason: null,
    };
  }

  // 4. model-locked (specific model requires subscription / has lock icon)
  if (
    (err && (err.isLocked || err.code === "ARGON_MODEL_LOCKED")) ||
    /locked:\s*paid upgrade required|paid upgrade required/i.test(message)
  ) {
    const rawLocked =
      err?.lockedModel ||
      (message.match(/^(\w+)\s+locked/i)?.[1] || "carbon");
    const lockedModel = (resolveModelId(rawLocked) || String(rawLocked).toLowerCase());
    return {
      category: "model-locked",
      cooldownMs: 0,
      untilMs: 0,
      rotatable: true,
      parkedReason: null,
      lockedModel,
    };
  }

  // 5a. model-missing (r38): DOM proof that the open, non-empty picker has no
  // item for the requested model. Cools the model on the account for 6 h;
  // the account itself is neither parked nor cooled. Lock and limit errors
  // with kind "model" are matched above (model-locked, rate-limit).
  if (
    err && (err.code === "WEB_GEMINI_MODEL_UNAVAILABLE" || err.code === "ARGON_MODEL_UNAVAILABLE") &&
    err.kind === "model" && !err.isLocked && (err.modelMissing || /not in picker/i.test(message))
  ) {
    const rawModel = err.missingModel || message.match(/^model-unavailable:\s*(\S+)\s+not in picker/i)?.[1] || null;
    return {
      category: "model-missing",
      cooldownMs: 0,
      untilMs: 0,
      rotatable: true,
      parkedReason: null,
      cooledModel: rawModel ? (resolveModelId(rawModel) || String(rawModel).toLowerCase()) : null,
      modelCooldownMs: MODEL_COOLDOWN_MS,
    };
  }

  // 5. model-unavailable — DOM proof only (PLUG-286): the driver raises
  // ModelUnavailable (code) solely on proven absence — item missing from the
  // picker, level disabled/locked, upsell dialog confirmed by the §3.4
  // predicate. The text branch is a fallback for those same errors: a bare
  // "недоступна" without model context (e.g. a nav-error page) is not proof
  // and falls through to default transient.
  if (
    (err && (err.code === "WEB_GEMINI_MODEL_UNAVAILABLE" || err.code === "ARGON_MODEL_UNAVAILABLE")) ||
    /(?:model|thinking)[- ]?unavailable|model is unavailable|not available for this account|модел\w*[^.\n]{0,40}недоступн|недоступн\w*[^.\n]{0,40}модел|недоступн\w* для (?:этого|вашего) аккаунта/i.test(
      message
    )
  ) {
    return {
      category: "model-unavailable",
      cooldownMs: 6 * 3600_000,
      untilMs: Date.now() + 6 * 3600_000,
      rotatable: true,
      parkedReason: "model-unavailable",
    };
  }

  // 6. default transient
  return {
    category: "transient",
    cooldownMs: 0,
    untilMs: 0,
    rotatable: false,
    parkedReason: null,
  };
}

export async function settleBackend(backendId, sessionId, untilMs, message, parkedReason, lockedModel = null, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE, site = SITE, modelCooldown = null) {
  const owner = `${process.pid}:${sessionId}`;
  return withStateLock((state) => {
    if (state.leases && state.leases[backendId] && state.leases[backendId].pid === process.pid) {
      delete state.leases[backendId];
    }
    const account = accEnsure(state, backendId, site);
    if (account.owner === owner) {
      account.inUseUntilMs = 0;
      account.owner = null;
    }
    const e = siteHealth(account, site, true);
    e.lastError = String(message).slice(0, 500);
    if (lockedModel) {
      const canonical = resolveModelId(lockedModel) || String(lockedModel).toLowerCase();
      if (!Array.isArray(e.lockedModels)) e.lockedModels = [];
      if (!e.lockedModels.includes(canonical)) {
        e.lockedModels.push(canonical);
      }
      if (site === "gemini" && canonical === "carbon") {
        e.tier = "pro";
      }
    }
    if (modelCooldown?.model && modelCooldown.untilMs > nowMs()) {
      const canonical = resolveModelId(modelCooldown.model) || String(modelCooldown.model).toLowerCase();
      if (!e.modelCooldowns || typeof e.modelCooldowns !== "object" || Array.isArray(e.modelCooldowns)) e.modelCooldowns = {};
      e.modelCooldowns[canonical] = Math.max(e.modelCooldowns[canonical] ?? 0, modelCooldown.untilMs);
    }
    if (parkedReason) {
      const enabled = BACKENDS.filter((b) => getAccountPriority(b, state) > 0).length;
      const parked = Object.entries(state.accounts).filter(
        ([k, v]) =>
          k !== backendId &&
          siteHealth(v, site)?.parkedReason &&
          (siteHealth(v, site)?.cooldownUntilMs ?? 0) > nowMs() &&
          BACKENDS.some((b) => b.id === k && getAccountPriority(b, state) > 0)
      ).length;
      if (enabled > 1 && parked >= enabled - 1) {
        const breaker = { at: nowMs(), reason: parkedReason, account: backendId };
        if (site === "gemini") {
          state.breaker = breaker;
        } else {
          (state.breakers ??= {})[site] = breaker;
        }
        return "breaker";
      }
      e.parkedReason = parkedReason;
    }
    if (untilMs > 0) e.cooldownUntilMs = Math.max(e.cooldownUntilMs ?? 0, untilMs);
    return "cooled";
  }, ledgerPath, lockPath);
}

let driver = null;
function getDriver() {
  if (!driver) {
    // Test hook: a fixture driver module (e.g. tests/test-driver.js) can be
    // injected instead of the real CDP driver so failure/rotation paths run
    // without a browser. Unset in production launches.
    const override = process.env.WEB_GEMINI_DRIVER_MODULE || process.env.ARGON_DRIVER_MODULE;
    driver = override ? require(override) : require(STUDIO ? "./src/aistudio-driver.js" : "./src/gemini-driver.js");
  }
  return driver;
}

async function fakeTaskReply({ onSubmitted, convId, signal }) {
  onSubmitted?.();
  const wait = Number(process.env.WEB_GEMINI_FAKE_DELAY_MS || process.env.ARGON_FAKE_DELAY_MS) || 0;
  if (wait > 0) await delay(wait, null, { signal });
  return { convId: convId ?? "fake-task", text: 'FAKE_WEB_GEMINI_TASK\n{"verdict":"OK","blockers":0}' };
}

export const RATE_LIMIT_CATEGORY_RE = /rate-limit|rate limit|quota|limit resets|thinking level unavailable|thinking level is rate-limited|try again later|too many requests|лимит|повторите попытку позже/i;

export function replaceNonBoundary429(str) {
  return str.replace(/(?<=^|[\s\S])429(?=[\s\S]|$)/g, (match, offset, full) => {
    const prevChar = offset > 0 ? full[offset - 1] : "";
    const nextChar = offset + 3 < full.length ? full[offset + 3] : "";
    const isBoundary = (!prevChar || !/[0-9a-zA-Z_#-]/.test(prevChar)) && (!nextChar || !/[0-9a-zA-Z_-]/.test(nextChar));
    return isBoundary ? "429" : "-";
  });
}

export function formatStallDuration(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const mins = Math.floor(safeMs / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  return `${mins}m${secs}s`;
}

export function formatStallOutcomeReason(branch, rec, maskFn = webTools?.maskForWeb) {
  const branchPrefixes = {
    "target-found": `stalled (${branch}):`,
    "target-lost": `stalled (${branch}):`,
    "cap": "stream timeout:",
    "deadline": "deadline exceeded:",
    "dialog": "unknown dialog:",
    "no-start": "generation did not start:",
    "site-error": "site error:",
  };
  const prefix = branchPrefixes[branch] ?? `stalled (${branch}):`;

  if (!rec) {
    return `${prefix} evidence=none`;
  }

  const stop = rec.page?.hasStopButton == null ? "?" : (rec.page.hasStopButton ? "yes" : "no");
  const target = rec.page?.targetFound == null ? "?" : (rec.page.targetFound ? "yes" : "no");
  const generating = rec.page?.isGenerating == null ? "?" : (rec.page.isGenerating ? "yes" : "no");
  const answer = rec.page?.hasFinishedContent == null ? "?" : (rec.page.hasFinishedContent ? "yes" : "no");
  const domIdle = formatStallDuration(rec.page?.domIdleMs ?? rec.domIdleMs);
  const noProgress = formatStallDuration(rec.sinceProgressMs);
  const dialogsCount = rec.page?.dialogs == null ? "?" : (Array.isArray(rec.page.dialogs) ? rec.page.dialogs.length : 0);
  const shot = rec.snapshot ? "yes" : "no";

  let shortEvidence = rec.evidence ? String(rec.evidence).replace(/^inner-agent\/turns\/[^/]+\//, "") : "none";

  // Status handling
  let hasStatusLimit = false;
  let statusFragment = "-";
  let statusStart = 0;
  let statusMinLen = 0;

  if (rec.page?.statusText != null && String(rec.page.statusText).trim().length > 0) {
    const mask = typeof maskFn === "function" ? maskFn : (webTools?.maskForWeb ?? ((t) => t));
    const rawStatus = mask(String(rec.page.statusText)).replace(/\s+/g, " ").trim().replace(/"/g, "'");
    const replacedStatus = replaceNonBoundary429(rawStatus);

    const matchA = replacedStatus.match(RATE_LIMIT_CATEGORY_RE);
    let matchB = null;
    let matchBIndex = -1;
    let matchBLen = 0;
    const lowerReplaced = replacedStatus.toLowerCase();
    for (const pat of BUILTIN_QUOTA_PATTERNS) {
      const idx = lowerReplaced.indexOf(pat.toLowerCase());
      if (idx !== -1) {
        if (matchBIndex === -1 || idx < matchBIndex) {
          matchB = pat;
          matchBIndex = idx;
          matchBLen = pat.length;
        }
      }
    }

    if (!matchA && !matchB) {
      hasStatusLimit = false;
      statusFragment = replacedStatus.slice(0, 40);
      statusMinLen = 0;
    } else {
      hasStatusLimit = true;
      let earliestIdx = -1;
      if (matchA && matchB) {
        earliestIdx = Math.min(matchA.index, matchBIndex);
      } else if (matchA) {
        earliestIdx = matchA.index;
      } else {
        earliestIdx = matchBIndex;
      }

      if (matchB && earliestIdx + 40 < matchBIndex + matchBLen) {
        statusStart = matchBIndex;
      } else {
        statusStart = earliestIdx;
      }
      statusFragment = replacedStatus.slice(statusStart, statusStart + 40);
      if (matchB) {
        statusMinLen = Math.max(0, (matchBIndex + matchBLen) - statusStart);
      } else if (matchA) {
        statusMinLen = Math.max(0, (matchA.index + matchA[0].length) - statusStart);
      }
    }
  }

  // Dialog handling: only on branch "dialog" and only if rec.page.dialogs[0]?.text exists
  let hasDialogLimit = false;
  let dialogFragment = null;
  let dialogStart = 0;
  let dialogMinLen = 0;

  if (branch === "dialog" && rec.page?.dialogs?.[0]?.text) {
    const rawDialog = String(rec.page.dialogs[0].text).replace(/\s+/g, " ").trim().replace(/"/g, "'");
    const matchA = rawDialog.match(RATE_LIMIT_CATEGORY_RE);
    let matchB = null;
    let matchBIndex = -1;
    let matchBLen = 0;
    const lowerDialog = rawDialog.toLowerCase();
    for (const pat of BUILTIN_QUOTA_PATTERNS) {
      const idx = lowerDialog.indexOf(pat.toLowerCase());
      if (idx !== -1) {
        if (matchBIndex === -1 || idx < matchBIndex) {
          matchB = pat;
          matchBIndex = idx;
          matchBLen = pat.length;
        }
      }
    }

    if (matchA || matchB) {
      hasDialogLimit = true;
      let earliestIdx = -1;
      if (matchA && matchB) {
        earliestIdx = Math.min(matchA.index, matchBIndex);
      } else if (matchA) {
        earliestIdx = matchA.index;
      } else {
        earliestIdx = matchBIndex;
      }

      if (matchB && earliestIdx + 40 < matchBIndex + matchBLen) {
        dialogStart = matchBIndex;
      } else {
        dialogStart = earliestIdx;
      }
      dialogFragment = rawDialog.slice(dialogStart, dialogStart + 40);
      if (matchB) {
        dialogMinLen = Math.max(0, (matchBIndex + matchBLen) - dialogStart);
      } else if (matchA) {
        dialogMinLen = Math.max(0, (matchA.index + matchA[0].length) - dialogStart);
      }
    }
  }

  function applyStep2Filter(text) {
    return replaceWatchdogPatterns(text);
  }

  let statusVal = statusFragment === "-" ? "-" : `"${statusFragment}"`;
  if (!hasStatusLimit && statusVal !== "-") {
    statusVal = `"${applyStep2Filter(statusFragment)}"`;
  }
  const filteredEvidence = applyStep2Filter(shortEvidence);
  const rawTrigger = (branch === "target-found" || branch === "target-lost") && rec.trigger != null
    ? String(rec.trigger).trim()
    : "";
  const triggerPart = rawTrigger ? ` trigger=${applyStep2Filter(rawTrigger)}` : "";

  const assemble = (curStatus, curDialog, incEvidence = true) => {
    let sPart = `status=${curStatus}`;
    let dPart = curDialog !== null ? `dialog="${curDialog}" ` : "";
    let evPart = incEvidence ? ` evidence=${filteredEvidence}` : "";
    return `${prefix} stop=${stop} target=${target} generating=${generating} answer=${answer} ${sPart} ${dPart}domIdle=${domIdle} noProgress=${noProgress}${triggerPart} dialogs=${dialogsCount} shot=${shot}${evPart}`;
  };

  let curStatusStr = statusVal;
  let curDialogStr = dialogFragment;
  let includeEvidence = true;

  const MAX_LINE_LEN = 284;
  const PREFIX_LEN = "[web-gemini:failed] ".length; // 20
  const MAX_REASON_LEN = MAX_LINE_LEN - PREFIX_LEN; // 264

  let line = assemble(curStatusStr, curDialogStr, includeEvidence);

  // If line exceeds 264 chars, shorten status from the end
  if (line.length > MAX_REASON_LEN && curStatusStr.startsWith('"') && curStatusStr.endsWith('"')) {
    let inner = curStatusStr.slice(1, -1);
    while (line.length > MAX_REASON_LEN && inner.length > statusMinLen) {
      inner = inner.slice(0, -1);
      curStatusStr = `"${inner}"`;
      line = assemble(curStatusStr, curDialogStr, includeEvidence);
    }
  }

  // If still exceeds, shorten dialog from the end
  if (line.length > MAX_REASON_LEN && curDialogStr !== null) {
    while (line.length > MAX_REASON_LEN && curDialogStr.length > dialogMinLen) {
      curDialogStr = curDialogStr.slice(0, -1);
      line = assemble(curStatusStr, curDialogStr, includeEvidence);
    }
  }

  // If still exceeds, drop evidence
  if (line.length > MAX_REASON_LEN) {
    includeEvidence = false;
    line = assemble(curStatusStr, curDialogStr, includeEvidence);
  }

  return line;
}

const writeOutput = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);
let output = writeOutput;
const out = (v) => output(STUDIO && v.error ? { ...v, error: filterStudioError(v.error) } : v);
export function _setOutputHook(fn) {
  output = fn || writeOutput;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stage log: every prompt transition lands here so a silent hang shows its
// exact stage (bindBackend wait, driver call, streaming) — postmortem 17.11.
export const slog = (stage, extra) => {
  try {
    const dir = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || STATE_DIR;
    appendFileSync(
      join(dir, "acp-server.log"),
      `${new Date().toISOString()} pid=${process.pid} ${stage}${extra ? " " + JSON.stringify(extra) : ""}\n`
    );
  } catch {}
};

// --- process lifecycle & orphan reaper (PLUG-278 / PLUG-274 postmortem) ---
const serverFilePath = fileURLToPath(import.meta.url);
let startupMtime = 0;
try {
  startupMtime = statSync(serverFilePath).mtimeMs;
} catch {}

export function checkStaleCode() {
  if (startupMtime <= 0) return false;
  try {
    const curMtime = statSync(serverFilePath).mtimeMs;
    if (curMtime > startupMtime) {
      slog("server:stale-code-exit", { startupMtime, curMtime });
      void cleanShutdown();
      return true;
    }
  } catch {}
  return false;
}

export function reapOrphanAcpServers() {
  if (process.platform !== "linux") return 0;
  let reaped = 0;
  try {
    const entries = readdirSync("/proc");
    const myPid = process.pid;
    for (const ent of entries) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      if (pid === myPid) continue;
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (!cmdline.includes("acp-server.mjs")) continue;
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const match = stat.match(/\)\s+[RSDZTW]\s+(\d+)/);
        if (!match) continue;
        const ppid = Number(match[1]);
        if (ppid === 1) {
          slog("reaper:killing-orphan", { pid });
          try {
            process.kill(pid, "SIGTERM");
            reaped++;
          } catch {}
        }
      } catch {}
    }
  } catch (e) {
    slog("reaper:error", { error: String(e) });
  }
  return reaped;
}

// --- managed browser groups (PLUG-374) ---
const backendsOnPort = (port, backends) =>
  backends.filter((b) => String(b.cdp) === String(port));

function hasLiveLeaseForPort(state, port, backends, now) {
  for (const b of backendsOnPort(port, backends)) {
    const l = state.leases && state.leases[b.id];
    if (l && now - (l.acquiredMs || 0) < LEASE_TTL_MS && isPidAlive(l.pid)) return true;
  }
  return false;
}

// The teardown itself is the shared browser-groups pipeline (заход 6):
// decision, `reaping` mark, AND first signal inside the ledger lock AND the
// per-port marker lock: no fresh lease and no concurrent marker write
// (adoption, fresh launch, another reaper) can land between the checks and
// SIGTERM, and the fresh mark keeps leases/adoptions out for the whole grace
// window — the teardown can never race a lease someone just took (§3, з.5).
// Lock order is always ledger → marker; nothing holding the marker lock ever
// waits on the ledger.
async function teardownMarkedGroup(meta, { stateDir, ledgerPath, lockPath, backends, ownOnly = false, ignoreInodes = null }) {
  const withOuterLock = (fn) => {
    acquireLock(lockPath);
    try {
      return fn();
    } finally {
      releaseLock(lockPath);
    }
  };
  const busy = (cur, now) => {
    const state = loadState(ledgerPath);
    return hasLiveLeaseForPort(state, cur.port, backends, now) ? "lease" : null;
  };
  const res = await browserGroups.teardownGroup({
    stateDir,
    port: meta.port,
    meta,
    withOuterLock,
    busy,
    ownOnly,
    ignoreInodes,
    ownerGraceMs: GROUP_STARTUP_GRACE_MS,
  });
  return res.status === "torn-down";
}

export async function reapOrphanBrowserGroups({ stateDir = STATE_DIR, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE, backends = BACKENDS } = {}) {
  if (process.platform !== "linux") return 0;
  let reaped = 0;
  for (const meta of browserGroups.listMarkers(stateDir)) {
    try {
      const diag = {};
      const identity = browserGroups.identifyGroup(meta, diag);
      if (identity === "boot-unknown") {
        // The marker's boot cannot be verified — it may be ours. Fail
        // closed: no signals, no adoption, no marker deletion (заход 5).
        slog("reaper:browser-group-boot-unknown", { port: meta.port, pgid: meta.pgid, reason: diag.reason });
        continue;
      }
      if (identity === "dead") {
        // Verify-and-unlink under the per-port lock: a marker rewritten
        // meanwhile (fresh launch or adoption on the port) survives.
        browserGroups.withMarkerLock(stateDir, meta.port, () => {
          const cur = browserGroups.readMarker(stateDir, meta.port);
          if (!cur || cur.pgid !== meta.pgid) return;
          if (browserGroups.isReaping(cur)) return; // in-flight teardown owns it
          if (browserGroups.identifyGroup(cur) !== "dead") return;
          browserGroups.removeMarker(stateDir, meta.port);
        });
        continue;
      }
      if (identity === "stale-boot") {
        // The marker describes a group that died with a previous boot — its
        // pgid may now name a foreign group, so only the stale marker is
        // cleaned; processes are never touched (заход 4). Re-verify under
        // the marker lock so a marker rewritten meanwhile (fresh launch on
        // the port) is never lost; 'null' (boot turned indeterminate) and
        // 'true' (rewritten for this boot) both keep the marker (заход 5).
        browserGroups.withMarkerLock(stateDir, meta.port, () => {
          const cur = browserGroups.readMarker(stateDir, meta.port);
          if (!cur || cur.pgid !== meta.pgid) return;
          if (browserGroups.markerMatchesBoot(cur) !== false) return;
          browserGroups.removeMarker(stateDir, meta.port);
        });
        slog("reaper:browser-group-stale", { port: meta.port, pgid: meta.pgid, reason: diag.reason });
        continue;
      }
      if (identity === "doubtful") {
        // Members survive that cannot be attributed to our browser stack —
        // leave the group alone and keep the marker (annotated with the
        // reason) for the next pass. The annotate is serialized: a rewrite
        // since the snapshot is re-verified, not clobbered.
        browserGroups.withMarkerLock(stateDir, meta.port, () => {
          const cur = browserGroups.readMarker(stateDir, meta.port);
          if (!cur || cur.pgid !== meta.pgid) return;
          if (browserGroups.isReaping(cur)) return; // a teardown is in flight
          const reDiag = {};
          if (browserGroups.identifyGroup(cur, reDiag) !== "doubtful") return;
          const reason = reDiag.reason || diag.reason || "unidentified";
          cur.doubt = { reason, sinceMs: cur.doubt?.reason === reason ? cur.doubt.sinceMs : Date.now() };
          try {
            browserGroups.writeMarker(stateDir, cur);
          } catch {}
        });
        slog("reaper:browser-group-doubtful", { port: meta.port, pgid: meta.pgid, ownerPid: meta.ownerPid, reason: diag.reason });
        continue;
      }
      if (await teardownMarkedGroup(meta, { stateDir, ledgerPath, lockPath, backends })) {
        reaped++;
        slog("reaper:browser-group", { port: meta.port, pgid: meta.pgid, ownerPid: meta.ownerPid });
      }
    } catch (e) {
      slog("reaper:browser-group-error", { port: meta && meta.port, error: String(e) });
    }
  }
  return reaped;
}

// Clean shutdown path: tear down groups this process owns — unless someone
// else meanwhile leased the port or external CDP clients are still attached.
// Our own CDP sockets are excluded: the playwright connection outlives the
// last prompt and would otherwise mask the group as busy.
export async function cleanupOwnBrowserGroups({ stateDir = STATE_DIR, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE, backends = BACKENDS } = {}) {
  if (process.platform !== "linux") return 0;
  const ownInodes = browserGroups.socketInodesOf(process.pid);
  let cleaned = 0;
  for (const meta of browserGroups.listMarkers(stateDir)) {
    try {
      if (meta.ownerPid !== process.pid) continue;
      if (await teardownMarkedGroup(meta, { stateDir, ledgerPath, lockPath, backends, ownOnly: true, ignoreInodes: ownInodes })) {
        cleaned++;
        slog("shutdown:browser-group", { port: meta.port, pgid: meta.pgid });
      }
    } catch (e) {
      slog("shutdown:browser-group-error", { port: meta && meta.port, error: String(e) });
    }
  }
  return cleaned;
}

// Parent-death watchdog: reparented onto init/systemd means bridge parent died
const ownerPpid = process.ppid;
let ppidWatchTicks = 0;
const ppidWatch = setInterval(() => {
  if (process.ppid !== ownerPpid || process.ppid === 1) {
    slog("process:reparented-exit", { ownerPpid, currentPpid: process.ppid });
    void cleanShutdown();
    return;
  }
  if (++ppidWatchTicks % 12 === 0) {
    void reapOrphanBrowserGroups().catch(() => {});
  }
  if (!activePromptSessionId) {
    checkStaleCode();
  }
}, 5_000);
ppidWatch.unref?.();

/* ---------- session state ---------- */
export const sessions = new Map();
let sessionCounter = 0;

export function normalizeThinking(val) {
  const v = String(val || "").toLowerCase();
  if (v === "fast" || v === "low") return "low";
  if (v === "pro" || v === "high") return "high";
  return "medium";
}

// PLUG-280 §2.1: model↔account compatibility predicate — mirrors the
// runtime checks in pickBackendFromState and bindBackend (lockedModels in
// accounts-state.json + carbon requires the ultra tier).
export function modelSupportedOnAccount(model, b, state, site = SITE) {
  const req = model ? (resolveModelId(model) || String(model).toLowerCase()) : null;
  if (!req || !b) return true;
  const st = state || { accounts: Object.create(null) };
  const e = siteHealth(accEntry(st, b.id), site);
  if (e?.lockedModels?.includes(req)) return false;
  if (modelCooldownUntil(e, req)) return false;
  if (site === "gemini" && req === "carbon" && getAccountTier(b, st) !== "ultra") return false;
  return true;
}

// The user's intent is the value just picked; the other axis falls back to
// its default when the combination became incompatible.
function resetAccountForModel(s, backends = BACKENDS) {
  if (!s.account || s.account === "auto") return;
  const b = backends.find((x) => x.id === s.account);
  if (b && !modelSupportedOnAccount(s.model, b, loadState())) {
    s.account = "auto";
    s.backend = null;
    s.convId = null;
  }
}

function resetModelForAccount(s, backends = BACKENDS) {
  if (!s.account || s.account === "auto") return;
  const b = backends.find((x) => x.id === s.account);
  if (b && !modelSupportedOnAccount(s.model, b, loadState())) {
    s.model = "neon";
  }
}

export function configOptionsFor(s, backends = BACKENDS, state = null) {
  const normalizedLevel = normalizeThinking(s.thinking);
  const st = state || { accounts: Object.create(null) };
  const explicit =
    s.account && s.account !== "auto"
      ? backends.find((b) => b.id === s.account) || null
      : null;
  const opts = [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: MODELS.filter((m) =>
        explicit
          ? modelSupportedOnAccount(m.value, explicit, st)
          : backends.length === 0 ||
            backends.some((b) => modelSupportedOnAccount(m.value, b, st))
      ).map((m) => ({ value: m.value, name: m.name })),
    },
    {
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: normalizedLevel,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
  if (STUDIO) opts.push({
    id: "aistudio_files", category: "files", type: "select",
    currentValue: s.aistudioFiles ?? DEFAULT_STUDIO_FILES,
    options: [
      { value: "inline", name: "Вставлять текст в сообщение" },
      { value: "upload", name: "Загружать в AI Studio (сохранится в Google Drive)" },
    ],
  });
  if (backends.length > 1) {
    const capable = backends.filter((b) => modelSupportedOnAccount(s.model, b, st));
    let currentAccount = "auto";
    if (explicit && modelSupportedOnAccount(s.model, explicit, st)) {
      currentAccount = explicit.id;
    } else if (capable.length === 1) {
      currentAccount = capable[0].id;
    }
    opts.push({
      id: "account",
      category: "account",
      type: "select",
      currentValue: currentAccount,
      options: [
        { value: "auto", name: "auto" },
        ...capable.map((b) => ({ value: b.id, name: b.id })),
      ],
    });
  }
  return opts;
}

function canWrite(session) {
  const owner = session.thread?.thread;
  const worktree = session.thread?.environment;
  if (!WRITE_LAUNCH || owner?.id !== BB_THREAD_ID || worktree?.managed !== true ||
      worktree.isWorktree !== true || worktree.isGitRepo !== true || !worktree.branchName ||
      (owner.environmentId && worktree.id !== owner.environmentId) ||
      (worktree.projectId && worktree.projectId !== owner.projectId) || !isAbsolute(session.cwd ?? "")) return false;
  try { return realpathSync(session.cwd) === realpathSync(worktree.path); }
  catch { return false; }
}

function sessionMode(session) {
  return canWrite(session) && (session.mode ?? "write") === "write" ? "write" : "read-only";
}

/* ---------- global prompt queue ---------- */
let queue = Promise.resolve();
function enqueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => {}, () => {});
  return run;
}

class TaskTurnError extends Error {}
// inner-agent §6 r22/r24: ответ модели — заготовленный отказ/текст ошибки
// (match=phrase) либо короткий ответ без вердикта в задаче с вердиктом (match=shape).
class NonAnswerError extends Error {
  constructor(kind, { match = "phrase", chars, generationMs, rounds, sendNo = null, selection = null }) {
    super("model non-answer: " + kind);
    this.kind = kind;
    this.match = kind === "errored" ? "phrase" : match;
    this.chars = chars;
    this.generationMs = generationMs;
    this.rounds = rounds;
    this.sendNo = sendNo;
    this.selection = selection;
  }
}

export function classifyTaskNonAnswer(res, { context, write = false } = {}) {
  if (!res || res.files?.length || res.hasGeneratedFile) return null;
  const raw = typeof res.rawText === "string" && res.rawText.trim() ? res.rawText : null;
  const replyText = String(raw ?? res.text ?? "");
  const phraseKind = nonAnswer(replyText);
  if (phraseKind) {
    return { kind: phraseKind, match: "phrase", chars: replyText.trim().length };
  }
  if (!write && context?.verdict && !context?.research && isShortNonAnswerShape(replyText)) {
    const final = checkedAnswer(context, res);
    if (final.verdictMissing) {
      return { kind: "refused", match: "shape", chars: replyText.trim().length };
    }
  }
  return null;
}

// Строка исхода не-ответа (§6 «Реакция»): шаг 2 фильтра §7.4.6 повторяется,
// пока текст меняется; длина строки с префиксом — не более 284 символов.
export function formatNonAnswerReason(kind, { match = "phrase", chars = 0, generationMs = 0, rounds = 0, retried = false, evidence = null, accountsNoneLeft = false } = {}) {
  const lead = kind === "errored" ? "site error: source=answer" : "model refused:";
  const matchPart = kind === "errored" ? "" : ` match=${match === "shape" ? "shape" : "phrase"}`;
  const accountsPart = accountsNoneLeft ? " accounts=none-left" : "";
  const shortEvidence = evidence ? String(evidence).replace(/^inner-agent\/turns\/[^/]+\//, "") : "none";
  const assemble = (incEvidence) => {
    const evPart = incEvidence ? ` evidence=${shortEvidence}` : "";
    let line = `${lead} chars=${chars} generation=${formatStallDuration(generationMs)} rounds=${rounds} retried=${retried ? "yes" : "no"}${matchPart}${accountsPart}${evPart}`;
    for (let previous = null; previous !== line;) {
      previous = line;
      line = replaceWatchdogPatterns(line);
    }
    return line;
  };
  const MAX_REASON_LEN = 284 - "[web-gemini:failed] ".length;
  let line = assemble(true);
  if (line.length > MAX_REASON_LEN) {
    line = assemble(false);
  }
  return line;
}

// Строка исхода сверки модели (§7.6.2 п. 6): проходит фильтр §7.4.6 и бюджет 284 символа.
export function formatModelNotSelectedReason(wantedModel, rec, fallbackSelection = null, maskFn = webTools?.maskForWeb) {
  const wanted = String(rec?.selection?.model ?? fallbackSelection?.model ?? wantedModel ?? "-").trim() || "-";
  const rawPicker = rec?.selection?.pickerText ?? fallbackSelection?.pickerText ?? null;
  let shownText = "";
  if (rawPicker != null && String(rawPicker).length > 0) {
    const mask = typeof maskFn === "function" ? maskFn : (webTools?.maskForWeb ?? null);
    if (typeof mask === "function") {
      try {
        shownText = mask(String(rawPicker)).replace(/\s+/g, " ").trim().replace(/"/g, "'").slice(0, 40);
      } catch {
        shownText = "";
      }
    }
  }
  const shot = rec?.snapshot ? "yes" : "no";
  const shortEvidence = rec?.evidence ? String(rec.evidence).replace(/^inner-agent\/turns\/[^/]+\//, "") : "none";
  const assemble = (curShown, incEvidence) => {
    const evPart = incEvidence ? ` evidence=${shortEvidence}` : "";
    let line = `model not selected: wanted=${wanted} shown="${curShown}" shot=${shot}${evPart}`;
    for (let previous = null; previous !== line;) {
      previous = line;
      line = replaceWatchdogPatterns(line);
    }
    return line;
  };
  const MAX_REASON_LEN = 284 - "[web-gemini:failed] ".length;
  let curShown = shownText;
  let line = assemble(curShown, true);
  while (line.length > MAX_REASON_LEN && curShown.length > 0) {
    curShown = curShown.slice(0, -1);
    line = assemble(curShown, true);
  }
  if (line.length > MAX_REASON_LEN) {
    line = assemble(curShown, false);
  }
  return line;
}
// BB's host projector can coalesce updates within 500 ms of opening or
// updating the same item and drop a coalesced update when the item closes.
const BB_PROGRESS_WINDOW_MS = 600;

function turnError(id, outcome, reason, stage = "preflight", driverCode) {
  slog("task:error", { outcome, reason, stage });
  out({ jsonrpc: "2.0", id, error: {
    code: -32000, message: "[web-gemini:" + outcome + "] " + reason, data: { outcome, reason, stage, ...(driverCode ? { driverCode } : {}) },
  } });
}

export function createTaskTurn(sessionId) {
  const controller = new AbortController();
  const started = nowMs();
  const sessionCapAt = started + SESSION_CAP_MS;
  let deadline = started + SEND_DEADLINE_MS;
  const toolCallId = "gemini-turn-" + randomUUID();
  const update = (fields) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId, ...fields } } });
  let stage = "preflight";
  let interval;
  let closed = false;
  let lastUpdateAt = started;
  let sentOutsideOpenWindow = false;
  let wake;
  const aborted = new Promise((resolve) => { wake = resolve; });
  const stop = (reason) => {
    if (closed || controller.signal.aborted) return;
    controller.abort(reason);
    wake({ cancelled: true });
  };
  let timer;
  let deadlineWatch = null;
  const setDeadline = (value) => {
    deadline = value;
    clearTimeout(timer);
    const remaining = deadline - nowMs();
    if (remaining <= 0) stop("deadline exceeded");
    else {
      timer = setTimeout(() => stop("deadline exceeded"), remaining);
      timer.unref();
    }
    deadlineWatch?.(deadline);
  };
  setDeadline(deadline);
  const progress = (status, message) => {
    if (status === "in_progress") {
      lastUpdateAt = nowMs();
      sentOutsideOpenWindow ||= lastUpdateAt - started >= BB_PROGRESS_WINDOW_MS;
    }
    update({
      sessionUpdate: "tool_call_update", status, content: [{ type: "content", content: {
        type: "text", text: message ?? (stage + " · " + Math.floor((nowMs() - started) / 1000) + "s"),
      } }],
    });
  };
  update({ sessionUpdate: "tool_call", title: "Gemini task", kind: "other", status: "in_progress" });
  progress("in_progress");
  const turn = {
    get stage() { return stage; },
    get deadline() { return deadline; },
    get started() { return started; },
    get sessionCapAt() { return sessionCapAt; },
    setDeadline, signal: controller.signal, aborted, stop, ownedFiles: [],
    pinnedSha: null,
    packageSha256: null,
    get onDeadlineChange() { return deadlineWatch; },
    set onDeadlineChange(fn) { deadlineWatch = typeof fn === "function" ? fn : null; },
    ping(next, extra) {
      if (closed || controller.signal.aborted) return;
      const prevStage = stage;
      stage = typeof next === "object" ? next.stage : next;
      const data = typeof next === "object" ? next : (extra ? { stage, ...extra } : { stage });
      slog("task:stage", { sessionId, ...data });
      // PLUG-371: дедлайн пересчитывается только при смене стадии — heartbeat
      // ping той же стадии не должен сдвигать фазовый лимит. На время
      // генерации действует потолок сессии, при выходе из неё и на
      // verify/commit возвращается окно SEND_DEADLINE_MS.
      if (stage !== prevStage) {
        if (stage === "generation") {
          setDeadline(sessionCapAt);
        } else if (prevStage === "generation" || stage === "verify" || stage === "commit") {
          setDeadline(Math.min(nowMs() + SEND_DEADLINE_MS, sessionCapAt));
        }
      }
      if (turn.journal && turn.journal.turn.stage !== stage) {
        turn.journal.turn.stage = stage;
        try {
          journal.saveTurn(STATE_DIR, turn.journal.sessKey, turn.journal.turn);
        } catch {}
      }
      progress("in_progress");
    },
    heartbeat(ms) {
      clearInterval(interval);
      interval = setInterval(() => turn.ping(stage), ms);
      interval.unref();
    },
    async finish(outcome, reason = "", answerText = null) {
      if (closed) return;
      if (turn.journal) {
        try {
          journal.completeTurn(STATE_DIR, turn.journal.sessKey, turn.journal.turn, { outcome, reason: reason || null, answer: answerText });
        } catch (error) {
          slog("task:journal-error", { sessionId, code: error?.code });
          if (outcome === "passed") throw new TaskTurnError("could not save the final task result");
        }
      }
      closed = true;
      clearInterval(interval);
      clearTimeout(timer);
      slog("task:outcome", {
        sessionId,
        outcome,
        reason: reason || null,
        stage,
        pinnedSha: turn.pinnedSha ?? null,
        packageSha256: turn.packageSha256 ?? null,
      });
      const result = "[web-gemini:" + outcome + "]" + (reason ? " " + reason : "");
      if (outcome === "failed" && controller.signal.reason === "cancelled") {
        progress("in_progress", result);
        await sleep(BB_PROGRESS_WINDOW_MS);
        progress("in_progress", result);
      } else if (outcome === "passed" && !sentOutsideOpenWindow) {
        await sleep(Math.max(0, Math.min(lastUpdateAt + BB_PROGRESS_WINDOW_MS, deadline) - nowMs()));
        progress("in_progress");
      }
      progress(outcome === "passed" ? "completed" : "failed", result);
      for (const file of turn.ownedFiles) {
        try { unlinkSync(file); } catch {}
      }
    },
  };
  turn.heartbeat(15_000);
  return turn;
}

export function cancelSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  s.cancelled = true;
  s.activeTask?.stop("cancelled");
  s._cancelRes?.();
  if (sessions.get(activePromptSessionId) === s) activeAbort?.abort("cancelled");
}

/* ---------- auth probe on error path ---------- */
async function probeAuthHint(backend) {
  if (STUDIO) return null;
  try {
    const pw = getDriver().getPlaywright();
    const browser = await pw.chromium.connectOverCDP(cdpUrlOf(backend));
    try {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          if (!p.url().includes("gemini.google.com") && !p.url().includes("accounts.google")) continue;
          const st = await p
            .evaluate(() => {
              const onLogin = location.hostname === "accounts.google.com";
              const onApp = location.pathname.startsWith("/app");
              const editor = !!document.querySelector('div[contenteditable="true"][role="textbox"]');
              const cta = [...document.querySelectorAll("a,button")]
                .filter((e) => e.offsetParent !== null)
                .some((e) => /^\s*(sign in|войти)\s*$/i.test((e.innerText || "").trim()));
              return { onLogin, onApp, editor, cta };
            })
            .catch(() => null);
          if (st && !st.editor && (st.onLogin || (st.cta && st.onApp))) {
            return "Gemini web session is NOT authenticated. Complete Google login first.";
          }
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
  } catch {}
  return null;
}

/* ---------- backend binding ---------- */
function isExcludedAccount(excludeId, id) {
  if (!excludeId) return false;
  if (excludeId instanceof Set) return excludeId.has(id);
  if (Array.isArray(excludeId)) return excludeId.includes(id);
  return id === excludeId;
}

async function bindBackend(
  s,
  sessionId,
  profile = s,
  {
    allowSameBackend = false,
    excludeId = null,
    softRetryBackendId = null,
    sameAccountHint = null,
    site = SITE,
    hasFiles = false,
    applyBusyWait = false,
    waitDeadline = null,
    turnDeadline = Infinity,
    triedAny = false,
    poolSettings = POOL_SETTINGS,
  } = {},
) {
  logPoolSettingsIssues(poolSettings);
  const owner = `${process.pid}:${sessionId}`;
  const reqModel = profile.model
    ? (resolveModelId(profile.model) || profile.model.toLowerCase())
    : null;

  if (profile.account && profile.account !== "auto") {
    const b = BACKENDS.find((x) => x.id === profile.account);
    if (!b) {
      return { error: `unknown account "${profile.account}" — pool has: ${BACKENDS.map((x) => x.id).join(", ")}` };
    }
    const st = withStateLock((state) => {
      const now = nowMs();
      const e = siteHealth(accEntry(state, b.id), site);
      const tier = getAccountTier(b, state);
      if (site === "gemini" && reqModel === "carbon" && tier !== "ultra") {
        return { error: `account "${b.id}" has ${tier} tier and does not support Carbon (Ultra tier required)` };
      }
      if (reqModel && e?.lockedModels?.includes(reqModel)) {
        return { error: `account "${b.id}" does not support model "${reqModel}" (locked: paid upgrade required)` };
      }
      const modelCool = modelCooldownUntil(e, reqModel, now);
      if (modelCool) {
        return { error: `account "${b.id}" does not offer model "${reqModel}" until ${new Date(modelCool).toISOString()}`,
          unavailable: { reason: "cooldown", until: modelCool } };
      }
      const cool = e?.cooldownUntilMs ?? 0;
      if (cool > now) {
        return { error: `account "${b.id}" is in cooldown until ${new Date(cool).toISOString()}`,
          unavailable: { reason: e?.parkedReason ? "parked" : "cooldown", until: cool } };
      }
      const info = inspectBackend(b, state, owner, now, reqModel, STATE_DIR, site);
      if (info.lease || info.reapingUntil > now) {
        const cand = {
          backend: b,
          priority: info.priority,
          tier: info.tier,
          lastUsedMs: info.lastUsedMs,
          cooldownUntil: 0,
          parkedReason: null,
          uploadFailedUntil: info.uploadFailedUntil,
          lease: info.lease,
          reapingUntil: info.reapingUntil,
          freeAt: Math.max(info.lease?.until ?? 0, info.reapingUntil),
        };
        const busyWaitSetting = resolveBusyWaitMs(poolSettings, reqModel).value;
        const verdict = busyVerdict({
          candidates: [cand],
          now,
          site,
          model: reqModel,
          hasOrder: false,
          busyWaitSetting,
          applyBusyWait: Boolean(applyBusyWait && busyWaitSetting !== null),
          explicitAccount: true,
          waitDeadline,
          turnDeadline,
          leaseTtlMs: LEASE_TTL_MS,
        });
        const skipped = buildSkippedForPicked(null, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, null, hasFiles);
        return {
          busyUntil: verdict.busyUntil,
          account: b.id,
          waitable: verdict.waitable,
          holders: verdict.holders,
          noWait: verdict.noWait,
          alreadyWaited: verdict.alreadyWaited,
          order: null,
          skipped,
        };
      }
      acquireInState(state, b, owner, now, site, reqModel);
      const skipped = buildSkippedForPicked(b.id, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, null, hasFiles);
      return { ok: true, by: "explicit", order: null, skipped };
    });
    if (st.ok) {
      s.backend = b;
      return { backend: b, by: st.by, order: st.order, skipped: st.skipped };
    }
    return st;
  }

  const st = withStateLock((state) => {
    const now = nowMs();
    if (s.backend && s.convId) {
      const e = siteHealth(accEntry(state, s.backend.id), site);
      const tier = getAccountTier(s.backend, state);
      const modelCool = modelCooldownUntil(e, reqModel, now);
      const isLocked = (reqModel && e?.lockedModels?.includes(reqModel)) || Boolean(modelCool) || (site === "gemini" && reqModel === "carbon" && tier !== "ultra");
      const cool = e?.cooldownUntilMs ?? 0;
      const info = inspectBackend(s.backend, state, owner, now, reqModel, STATE_DIR, site);
      const busy = Boolean(info.lease);
      const reaping = info.reapingUntil > now;

      if (cool <= now && !busy && !isLocked && !reaping) {
        acquireInState(state, s.backend, owner, now, site, reqModel);
        const skipped = buildSkippedForPicked(s.backend.id, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, null, hasFiles);
        return { backend: s.backend, by: "pinned", order: null, skipped };
      }
      const prev = s.backend.id;
      if (busy || reaping) {
        const cand = {
          backend: s.backend,
          priority: info.priority,
          tier: info.tier,
          lastUsedMs: info.lastUsedMs,
          cooldownUntil: 0,
          parkedReason: null,
          uploadFailedUntil: info.uploadFailedUntil,
          lease: info.lease,
          reapingUntil: info.reapingUntil,
          freeAt: Math.max(info.lease?.until ?? 0, info.reapingUntil),
        };
        const verdict = busyVerdict({
          candidates: [cand],
          now,
          site,
          model: reqModel,
          hasOrder: false,
          busyWaitSetting: null,
          applyBusyWait: false,
          explicitAccount: true,
          waitDeadline,
          turnDeadline,
          leaseTtlMs: LEASE_TTL_MS,
        });
        const skipped = buildSkippedForPicked(null, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, null, hasFiles);
        return {
          busyUntil: verdict.busyUntil,
          account: prev,
          waitable: verdict.waitable,
          holders: verdict.holders,
          noWait: false,
          alreadyWaited: false,
          order: null,
          skipped,
        };
      }
      if (modelCool) {
        return { error: `account "${prev}" does not offer model "${reqModel}" until ${new Date(modelCool).toISOString()}; this conversation is pinned to it`,
          unavailable: { reason: "cooldown", until: modelCool } };
      }
      if (isLocked) return { error: `account "${prev}" does not support model "${reqModel}" (tier: ${tier}); this conversation is pinned to it` };
      return { error: `account "${prev}" is in cooldown until ${new Date(cool).toISOString()}; this conversation is pinned to it`,
        unavailable: { reason: e?.parkedReason ? "parked" : "cooldown", until: cool } };
    }

    if (poolSettings?.unreadable) {
      return {
        error: "account unavailable: accounts=pool-unreadable evidence=none",
        poolUnreadable: true,
        unavailable: { accounts: "pool-unreadable" },
        order: null,
        skipped: [],
      };
    }

    const orderRule = resolveOrderRule(poolSettings, reqModel).rule;

    // §3.5.1: with an active `accountOrder`, remembered `s.backend` without a
    // started conversation is NOT reused sticky; selection runs fresh and does
    // not exclude `s.backend`.
    // §3.3 r39: when sending files on Gemini Web, bypass sticky `s.backend` if
    // it carries an active `uploadFailedUntilMs` mark.
    const canReuseSticky = Boolean(s.backend) && !orderRule && !isExcludedAccount(excludeId, s.backend.id) &&
      !(hasFiles && site === "gemini" && uploadFailedUntil(siteHealth(accEntry(state, s.backend.id), site), site, now) > now);

    if (canReuseSticky) {
      const e = siteHealth(accEntry(state, s.backend.id), site);
      const tier = getAccountTier(s.backend, state);
      const modelCool = modelCooldownUntil(e, reqModel, now);
      const isLocked = (reqModel && e?.lockedModels?.includes(reqModel)) || Boolean(modelCool) || (site === "gemini" && reqModel === "carbon" && tier !== "ultra");
      const cool = e?.cooldownUntilMs ?? 0;
      const info = inspectBackend(s.backend, state, owner, now, reqModel, STATE_DIR, site);
      const busy = Boolean(info.lease);
      const reaping = info.reapingUntil > now;

      if (cool <= now && !busy && !isLocked && !reaping) {
        acquireInState(state, s.backend, owner, now, site, reqModel);
        const skipped = buildSkippedForPicked(s.backend.id, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, excludeId, hasFiles);
        return { backend: s.backend, by: "sticky", order: null, skipped };
      }
      const prev = s.backend.id;
      const r = pickBackendFromState(state, prev, owner, now, reqModel, BACKENDS, STATE_DIR, site, {
        poolSettings, hasFiles, applyBusyWait, waitDeadline, turnDeadline, triedAny,
      });
      if (r.backend) {
        acquireInState(state, r.backend, owner, now, site, reqModel);
        return { backend: r.backend, by: r.by, order: r.order, skipped: r.skipped };
      }
      if (r.busyUntil) {
        return {
          busyUntil: r.busyUntil,
          waitable: r.waitable,
          holders: r.holders,
          noWait: r.noWait,
          alreadyWaited: r.alreadyWaited,
          order: r.order,
          skipped: r.skipped,
        };
      }
      if (busy || reaping) {
        const cand = {
          backend: s.backend,
          priority: info.priority,
          tier: info.tier,
          lastUsedMs: info.lastUsedMs,
          cooldownUntil: 0,
          parkedReason: null,
          uploadFailedUntil: info.uploadFailedUntil,
          lease: info.lease,
          reapingUntil: info.reapingUntil,
          freeAt: Math.max(info.lease?.until ?? 0, info.reapingUntil),
        };
        const busyWaitSetting = resolveBusyWaitMs(poolSettings, reqModel).value;
        const verdict = busyVerdict({
          candidates: [cand],
          now,
          site,
          model: reqModel,
          hasOrder: false,
          busyWaitSetting,
          applyBusyWait: Boolean(applyBusyWait && busyWaitSetting !== null),
          explicitAccount: false,
          waitDeadline,
          turnDeadline,
          leaseTtlMs: LEASE_TTL_MS,
        });
        const skipped = buildSkippedForPicked(null, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, null, hasFiles);
        return {
          busyUntil: verdict.busyUntil,
          account: prev,
          waitable: verdict.waitable,
          holders: verdict.holders,
          noWait: verdict.noWait,
          alreadyWaited: verdict.alreadyWaited,
          order: null,
          skipped,
        };
      }
      if (r.none) {
        if (allowSameBackend) {
          const same = BACKENDS.find((b) => b.id === prev);
          const coolUntil = siteHealth(accEntry(state, prev), site)?.cooldownUntilMs ?? 0;
          if (same && !isLocked && coolUntil <= now && leasedUntil(state, same, owner, now) === 0 && reapingBusyUntil(STATE_DIR, same.cdp, now) <= now) {
            acquireInState(state, same, owner, now, site, reqModel);
            const skipped = buildSkippedForPicked(same.id, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, null, excludeId, hasFiles);
            return { backend: same, by: "same-account", order: null, skipped };
          }
        }
        return { error: site === "gemini" && reqModel === "carbon" ? "no accounts in pool with Carbon available" : "all accounts are in cooldown or busy and no sibling is free" };
      }
      return { error: `account "${prev}" is in cooldown until ${new Date(cool).toISOString()} and no sibling is free` };
    }

    const r = pickBackendFromState(state, excludeId, owner, now, reqModel, BACKENDS, STATE_DIR, site, {
      poolSettings, hasFiles, applyBusyWait, waitDeadline, turnDeadline, triedAny,
    });
    if (r.poolUnreadable) {
      return {
        error: "account unavailable: accounts=pool-unreadable evidence=none",
        poolUnreadable: true,
        unavailable: { accounts: "pool-unreadable" },
        order: null,
        skipped: [],
      };
    }
    if (r.noneAllowed) {
      return {
        error: "account unavailable: accounts=none-allowed evidence=none",
        noneAllowed: true,
        unavailable: { accounts: "none-allowed" },
        order: r.order,
        skipped: r.skipped,
      };
    }
    if (r.backend) {
      acquireInState(state, r.backend, owner, now, site, reqModel);
      const pickedBy = sameAccountHint && r.backend.id === sameAccountHint ? "same-account" : r.by;
      return { backend: r.backend, by: pickedBy, order: r.order, skipped: r.skipped };
    }
    if (r.busyUntil) {
      return {
        busyUntil: r.busyUntil,
        waitable: r.waitable,
        holders: r.holders,
        noWait: r.noWait,
        alreadyWaited: r.alreadyWaited,
        order: r.order,
        skipped: r.skipped,
      };
    }
    if (r.none) {
      // PLUG-371: ретрай стола — исключённый аккаунт возвращаем только когда
      // свободных соседей в пуле совсем нет. При строгом списке возврат разрешён
      // только для softRetryBackendId, который разрешён списком и не исключён на ход.
      const retryTarget = softRetryBackendId ?? (typeof excludeId === "string" ? excludeId : null);
      if (allowSameBackend && retryTarget) {
        const same = BACKENDS.find((b) => b.id === retryTarget);
        const allowedByOrder = !(orderRule?.strict && same && !orderRule.allowed.has(same.id));
        const e = same ? siteHealth(accEntry(state, same.id), site) : null;
        const tier = same ? getAccountTier(same, state) : null;
        const sameLocked = Boolean(same) && (
          (reqModel && e?.lockedModels?.includes(reqModel)) || Boolean(modelCooldownUntil(e, reqModel, now)) ||
          (site === "gemini" && reqModel === "carbon" && tier !== "ultra")
        );
        if (same && allowedByOrder && !sameLocked && (e?.cooldownUntilMs ?? 0) <= now &&
            leasedUntil(state, same, owner, now) === 0 && reapingBusyUntil(STATE_DIR, same.cdp, now) <= now) {
          acquireInState(state, same, owner, now, site, reqModel);
          const skipped = buildSkippedForPicked(same.id, BACKENDS, state, owner, now, reqModel, STATE_DIR, site, orderRule, excludeId, hasFiles);
          return { backend: same, by: "same-account", order: r.order, skipped };
        }
      }
      return { error: site === "gemini" && reqModel === "carbon" ? "no accounts in pool with Carbon available" : "account pool is empty (no enabled backends)" };
    }
    if (r.cooledUntil) {
      const breaker = site === "gemini" ? state.breaker : state.breakers?.[site];
      const brk = breaker ? ` (breaker: ${breaker.reason} on ${breaker.account})` : "";
      return { error: `all accounts are in cooldown; nearest reopen ${new Date(r.cooledUntil).toISOString()}${brk}`, order: r.order, skipped: r.skipped };
    }
    return { error: "account pool is empty (no enabled backends)" };
  });

  if (st.backend) s.backend = st.backend;
  return st;
}

/* ---------- prompt execution ---------- */
let activeBackendId = null;
let activeAbort = null;
let activeAttempt = null;
let activeClosePage = null;

function clearStudioConversation(s, tj) {
  s.convId = null;
  s.backend = null;
  if (!tj) return;
  tj.turn.convId = null;
  tj.turn.backendId = null;
  try {
    journal.saveTurn(STATE_DIR, tj.sessKey, tj.turn);
    if ((tj.entry.record.site ?? "gemini") === SITE) {
      journal.saveSessionRecord(STATE_DIR, tj.entry, { convId: null, backendId: null });
    }
  } catch (error) {
    slog("aistudio:clear-conversation-error", { error: String(error) });
  }
}

async function stopStudioAttempt(attempt, ms, closePage = () => activeClosePage) {
  let timer;
  const timeout = Symbol("timeout");
  const result = await Promise.race([
    attempt.then(() => null, (err) => err),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, timeout); }),
  ]).finally(() => clearTimeout(timer));
  if (result !== timeout) return { error: result, timedOut: false };
  try { await closePage()?.(); }
  catch (error) { slog("aistudio:close-attempt-error", { error: String(error) }); }
  return { error: null, timedOut: true };
}
let activePromptSessionId = null;

function measureInlineStudioChars(message, files = []) {
  let chars = String(message ?? "").replace(/\r\n?/g, "\n").length;
  let fileBytes = 0;
  for (const raw of files || []) {
    const filePath = typeof raw === "string" ? raw : raw?.path;
    if (!filePath) continue;
    const name = basename(filePath);
    const buf = readFileSync(filePath);
    fileBytes += buf.length;
    const body = buf.toString("utf8").replace(/\r\n?/g, "\n");
    const headerLen = `\n\n<<<BB_FILE id=${"0".repeat(24)} name=${JSON.stringify(name)}>>>\n`.length;
    const footerLen = `\n<<<BB_END_FILE id=${"0".repeat(24)}>>>`.length;
    chars += headerLen + body.length + footerLen;
  }
  return { inlineChars: chars, deliveryBytes: Buffer.byteLength(String(message ?? ""), "utf8") + fileBytes };
}

export async function runPrompt(id, sessionId, text, attachments = {}) {
  const s = sessions.get(sessionId) ?? {
    model: "neon",
    thinking: "thinking",
    convId: null,
    account: "auto",
    backend: null,
  };
  sessions.set(sessionId, s);
  const upd = (update) =>
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  const { task, context } = attachments;
  // A cancelled ordinary turn must not poison the next generation while the
  // previous attempt is still unwinding.
  if (s.cancelled || s._cancelRequested) {
    s.cancelled = false;
    s._cancelRequested = false;
  }
  const tj = task?.journal;
  const profile = tj?.turn.profile ?? s;
  if (profile?.model) {
    profile.model = resolveModelId(profile.model) || profile.model.toLowerCase();
  }
  if (s.model) {
    s.model = resolveModelId(s.model) || s.model.toLowerCase();
  }
  const budgets = tj?.turn.budgets;
  const savedContextBytes = budgets?.maxTotalBytes ?? context?.settings.maxTotalBytes;
  // The AI Studio limit is per message; all messages of a turn together may take twice as much
  // (about 2.2 MB, well inside the model's 1M-token window).
  const maxPackageBytes = STUDIO && task ? Math.min(savedContextBytes, studioTaskBudget()) : savedContextBytes;
  const maxContextBytes = STUDIO && task ? 2 * maxPackageBytes : savedContextBytes;
  const studioStats = { accounts: 0, retries: 0, waitedMs: 0 };
  const excludedAccounts = new Set(Array.isArray(tj?.turn?.excludedAccounts) ? tj.turn.excludedAccounts : []);
  const usedStudioBackends = new Set(excludedAccounts);
  let studioAlternate = false;
  let studioEmptyNewChatStarted = false;
  const maxToolRounds = budgets?.maxToolRounds ?? webTools.MAX_TOOL_ROUNDS;
  const maxRepairRounds = budgets?.maxRepairRounds ?? context?.settings.maxRepairRounds;
  const write = context?.write;
  const writer = context?.writer;

  const streamThoughtsEnv = process.env.WEB_GEMINI_STREAM_THOUGHTS ?? process.env.ARGON_STREAM_THOUGHTS ?? "1";
  const streamThoughtsEnabled = streamThoughtsEnv !== "0";
  const thoughtsLogPath = getThoughtsLogPath(STATE_DIR, sessionId, tj);

  const persistJournal = (write = () => journal.saveTurn(STATE_DIR, tj.sessKey, tj.turn)) => {
    try {
      write();
    } catch (error) {
      slog("task:journal-error", { sessionId, code: error?.code });
      throw new TaskTurnError("could not update task journal");
    }
  };
  const recordExchange = (entry) => persistJournal(() => journal.appendExchange(STATE_DIR, tj.sessKey, tj.turn, entry));
  // PLUG-351: исход первого файлового ответа учитывается один раз на ход —
  // конверты после запросов исправления в счётчик не входят.
  const recordFirstResponse = (result) => {
    if (!tj?.turn || tj.turn.firstFileResponse) return;
    persistJournal(() => journal.recordFirstFileResponse(STATE_DIR, tj.sessKey, tj.turn,
      { format: fileEnvelope.FORMAT, ...result }));
  };

  const gen = (s.gen || 0) + 1;
  s.gen = gen;
  s.activeGen = gen;

  // PLUG-291: локальные файлы-вложения текущего промпта (уже провалидированы
  // в session/prompt через collectUploadFiles) + собранные файлы Gemini.
  const uploadFiles = Array.isArray(attachments.uploadFiles) ? attachments.uploadFiles.slice() : [];
  const turnFiles = [];
  const seenFilePaths = new Set();
  const emitGenerated = (res) => {
    for (const f of (res && res.files) || []) {
      if (!f || !f.path || seenFilePaths.has(f.path)) continue;
      seenFilePaths.add(f.path);
      turnFiles.push(f);
      upd({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "resource_link",
          uri: pathToFileURL(f.path).href,
          name: f.name || basename(f.path),
          ...(f.mimeType ? { mimeType: f.mimeType } : {}),
        },
      });
    }
    for (const sk of (res && res.skippedDownloads) || []) {
      upd({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `\n\n[Файл Gemini пропущен: ${sk.name} — ${sk.reason}]` },
      });
    }
  };

  let currentAttempt = 0;
  let activeSendNo = null;
  const findTurnEvidenceRecord = (allowedBranches, targetAttempt, targetSendNo) => {
    if (!tj || !targetAttempt) return null;
    const matchesEntry = (entry) => {
      if (!entry) return false;
      if (allowedBranches != null && !allowedBranches.includes(entry.branch)) return false;
      if (entry.attempt !== targetAttempt) return false;
      if (entry.sendNo != null) {
        return targetSendNo != null && entry.sendNo === targetSendNo;
      }
      return true;
    };
    if (Array.isArray(tj.stallRecords)) {
      for (let i = tj.stallRecords.length - 1; i >= 0; i--) {
        if (matchesEntry(tj.stallRecords[i])) return tj.stallRecords[i];
      }
    }
    if (Array.isArray(tj.turn?.stallEvidence)) {
      for (let i = tj.turn.stallEvidence.length - 1; i >= 0; i--) {
        const ev = tj.turn.stallEvidence[i];
        if (!matchesEntry(ev)) continue;
        try {
          const fullEvPath = join(STATE_DIR, ev.evidence);
          const loaded = JSON.parse(readFileSync(fullEvPath, "utf8"));
          loaded.evidence = ev.evidence;
          if (ev.sendNo != null) loaded.sendNo = ev.sendNo;
          return loaded;
        } catch {}
      }
    }
    return null;
  };
  try {
    // PLUG-281: >~100KB prompts hang execCommand('insertText') in the driver
    // and used to surface as model-unavailable — fail fast BEFORE any
    // lease/park, but inside try so the client gets a -32000, not a dead
    // server (throw above try → void runPrompt() → unhandled rejection).
    const earlyTooLarge = task ? null : promptTooLargeError(text);
    if (earlyTooLarge) throw earlyTooLarge;
    slog("prompt:enqueue", { sessionId, chars: text.length, model: s.model });
    task?.ping("queue");
    let inQueue = true;
    const queued = enqueue(async () => {
      inQueue = false;
      if (s.cancelled || task?.signal.aborted) return { cancelled: true };
      slog("prompt:dequeue", { sessionId });

      if (FAKE && !task) {
        const bound = await bindBackend(s, sessionId);
        if (bound.error) throw new Error(bound.error);
        const backend = bound.backend || BACKENDS[0];
        activeBackendId = backend.id;
        activePromptSessionId = sessionId;
        const abortCtrl = new AbortController();
        activeAbort = {
          abort: (reason = "cancelled") => {
            s.cancelled = true;
            abortCtrl.abort(reason || "cancelled");
          },
        };
        const fakeAttempt = (async () => {
          const chunkText = "FAKE_WEB_GEMINI_ECHO: " + text.slice(0, 80);
          upd({
            sessionUpdate: "agent_message_chunk",
            text: chunkText,
            content: { type: "text", text: chunkText },
          });
          const delayMs = Number(process.env.WEB_GEMINI_FAKE_DELAY_MS || process.env.ARGON_FAKE_DELAY_MS) || 0;
          if (delayMs > 0) {
            const start = Date.now();
            while (Date.now() - start < delayMs) {
              if (s.cancelled || abortCtrl.signal.aborted) break;
              await sleep(20);
            }
          }
          const isCancelled = s.cancelled || abortCtrl.signal.aborted;
          return { cancelled: isCancelled, stopReason: isCancelled ? "cancelled" : "end_turn" };
        })();
        activeAttempt = fakeAttempt;
        try {
          const res = await fakeAttempt;
          return res;
        } finally {
          await releaseLease(backend.id);
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
        }
      }

      const maxAttempts = Math.min(BACKENDS.length, 3);
      const turnStarted = task?.started ?? nowMs();
      const initialTurnDeadline = task?.deadline ?? (turnStarted + SEND_DEADLINE_MS);
      const currentTurnDeadline = () => (task ? task.deadline : initialTurnDeadline);
      const sessionCapAt = task?.sessionCapAt ?? (turnStarted + SESSION_CAP_MS);
      const dequeueAt = nowMs();
      let defaultWaitDeadline = Math.min(dequeueAt + DEFAULT_WAIT_BUSY_MS, currentTurnDeadline());
      let waitState = null;
      let attempts = 0;
      let triedCount = 0;
      // AI Studio accounts that turned out not to offer the model. Finding that out costs one
      // page visit and closes the model there, so it does not use up the turn's attempts.
      let modelMisses = 0;
      let stallRetries = 0;
      let refusalRestarted = false;
      let softExcludeId = null;
      let sameAccountHint = null;
      let lastErr = null;
      let lastErrAttempt = 0;
      let lastErrSendNo = null;
      let streamedAny = false;

      logPoolSettingsIssues(POOL_SETTINGS);
      const reqModel = profile.model
        ? (resolveModelId(profile.model) || profile.model.toLowerCase())
        : null;
      const orderRule = resolveOrderRule(POOL_SETTINGS, reqModel).rule;
      const busyWaitSetting = resolveBusyWaitMs(POOL_SETTINGS, reqModel).value;

      const addExcludedAccount = (accountId) => {
        if (!accountId) return;
        excludedAccounts.add(accountId);
        if (STUDIO) usedStudioBackends.add(accountId);
        if (tj?.turn) {
          tj.turn.excludedAccounts = [...excludedAccounts];
          persistJournal();
        }
      };

      const recordRefusal = ({ order = null, beforeCollect = false, wait = null, accounts = null, skipped = [] }) => {
        const payload = {
          site: SITE,
          model: reqModel,
          order,
          beforeCollect,
          wait,
          accounts,
          skipped,
        };
        slog("bind:refused", { sessionId, ...payload });
        if (tj?.turn) {
          tj.turn.busyRefusal = payload;
          persistJournal();
        }
      };

      const recordPick = ({ account, by, order = null, skipped = [], wait = null }) => {
        const payload = {
          site: SITE,
          model: reqModel,
          account,
          by,
          order,
          skipped,
          wait,
        };
        slog("bind:pick", { sessionId, ...payload });
        if (tj?.turn) {
          if (!Array.isArray(tj.turn.accountPicks)) tj.turn.accountPicks = [];
          tj.turn.accountPicks.push({ at: nowMs(), ...payload });
          if (tj.turn.accountPicks.length > 10) {
            tj.turn.accountPicks = tj.turn.accountPicks.slice(-10);
          }
          persistJournal();
        }
      };

      // §3.5.1 & §3.5.2 pre-collect checks:
      // 1. pool-unreadable in auto mode without started conv
      // 2. none-allowed in auto mode without started conv (before any account tried)
      // 3. busy check before collect for new tasks when busyWaitMs is configured
      {
        const isAutoNewConv = (!profile.account || profile.account === "auto") && !s.convId;
        const owner = `${process.pid}:${sessionId}`;
        if (isAutoNewConv && POOL_SETTINGS?.unreadable) {
          recordRefusal({ order: null, beforeCollect: true, wait: null, accounts: "pool-unreadable", skipped: [] });
          throw Object.assign(new Error("account unavailable: accounts=pool-unreadable evidence=none"), {
            serverRefusal: true,
            accountUnavailable: { accounts: "pool-unreadable" },
          });
        }
        if (isAutoNewConv && orderRule && excludedAccounts.size === 0) {
          const checkNow = nowMs();
          const checkState = loadState();
          const checkPick = pickBackendFromState(checkState, null, owner, checkNow, reqModel, BACKENDS, STATE_DIR, SITE, {
            poolSettings: POOL_SETTINGS,
            triedAny: false,
          });
          if (checkPick.noneAllowed) {
            recordRefusal({ order: checkPick.order, beforeCollect: true, wait: null, accounts: "none-allowed", skipped: checkPick.skipped });
            throw Object.assign(new Error("account unavailable: accounts=none-allowed evidence=none"), {
              serverRefusal: true,
              accountUnavailable: { accounts: "none-allowed" },
            });
          }
        }
        if (task && !task.resume && !s.convId && busyWaitSetting !== null) {
          const checkNow = nowMs();
          const checkState = loadState();
          let checkRes = null;
          if (profile.account && profile.account !== "auto") {
            const b = BACKENDS.find((x) => x.id === profile.account);
            if (b) {
              const e = siteHealth(accEntry(checkState, b.id), SITE);
              const tier = getAccountTier(b, checkState);
              const modelCool = modelCooldownUntil(e, reqModel, checkNow);
              const isLocked = (reqModel && e?.lockedModels?.includes(reqModel)) || Boolean(modelCool) || (SITE === "gemini" && reqModel === "carbon" && tier !== "ultra");
              const cool = e?.cooldownUntilMs ?? 0;
              if (!isLocked && cool <= checkNow) {
                const info = inspectBackend(b, checkState, owner, checkNow, reqModel, STATE_DIR, SITE);
                if (info.lease || info.reapingUntil > checkNow) {
                  const cand = {
                    backend: b,
                    priority: info.priority,
                    tier: info.tier,
                    lastUsedMs: info.lastUsedMs,
                    cooldownUntil: 0,
                    parkedReason: null,
                    uploadFailedUntil: info.uploadFailedUntil,
                    lease: info.lease,
                    reapingUntil: info.reapingUntil,
                    freeAt: Math.max(info.lease?.until ?? 0, info.reapingUntil),
                  };
                  const verdict = busyVerdict({
                    candidates: [cand],
                    now: checkNow,
                    site: SITE,
                    model: reqModel,
                    hasOrder: false,
                    busyWaitSetting,
                    applyBusyWait: true,
                    explicitAccount: true,
                    waitDeadline: null,
                    turnDeadline: currentTurnDeadline(),
                    leaseTtlMs: LEASE_TTL_MS,
                  });
                  if (verdict.kind === "busy") {
                    const skipped = buildSkippedForPicked(null, BACKENDS, checkState, owner, checkNow, reqModel, STATE_DIR, SITE, null, null, false);
                    checkRes = { ...verdict, order: null, skipped };
                  }
                }
              }
            }
          } else {
            checkRes = pickBackendFromState(
              checkState,
              excludedAccounts.size > 0 ? excludedAccounts : null,
              owner,
              checkNow,
              reqModel,
              BACKENDS,
              STATE_DIR,
              SITE,
              {
                poolSettings: POOL_SETTINGS,
                applyBusyWait: true,
                waitDeadline: null,
                turnDeadline: currentTurnDeadline(),
                triedAny: excludedAccounts.size > 0,
              },
            );
          }
          if (checkRes?.busyUntil && (checkRes.noWait || checkRes.alreadyWaited)) {
            const rule = checkRes.noWait ? "no-wait" : "already-waited";
            const limitMs = checkRes.noWait ? 0 : Math.max(0, Math.min(busyWaitSetting, currentTurnDeadline() - checkNow));
            const waitObj = { waitedMs: 0, limitMs, outcome: "refused", rule, holders: checkRes.holders };
            recordRefusal({ order: checkRes.order ?? null, beforeCollect: true, wait: waitObj, accounts: null, skipped: checkRes.skipped ?? [] });
            const busyReason = formatBusyRefusalReason({ waitable: checkRes.waitable, now: checkNow, waitedMs: 0, rule });
            throw Object.assign(new Error(busyReason), {
              serverRefusal: true,
              accountUnavailable: { reason: "busy", formatted: busyReason, until: checkRes.busyUntil },
            });
          }
        }
      }

      const loggedStallEvidence = new Set();
      const loggedSelections = new WeakSet();
      const recordSelection = (accountId, selection) => {
        if (STUDIO || !selection || typeof selection !== "object") return;
        if (loggedSelections.has(selection)) return;
        loggedSelections.add(selection);
        if (tj && tj.turn) {
          tj.turn.selection = selection;
          try {
            persistJournal();
          } catch {}
        }
        slog("driver:selection", {
          sessionId,
          account: accountId,
          model: selection.model ?? null,
          thinking: selection.thinking ?? null,
          modelStep: selection.modelStep ?? null,
          thinkingStep: selection.thinkingStep ?? null,
          pickerText: selection.pickerText ?? null,
          pickerAria: selection.pickerAria ?? null,
          shown: selection.shown ?? null,
          tierLabel: selection.tierLabel ?? null,
          previews: selection.previews ?? null,
        });
      };
      const recordStallEvidence = (stallEvidence, explicitSendNo = null) => {
        if (!stallEvidence || !stallEvidence.record || stallEvidence.record.branch === "empty-answer") return;
        const rec = stallEvidence.record;
        const relPath = stallEvidence.path;
        const effectiveSendNo = explicitSendNo ?? activeSendNo ?? tj?.turn?.sendCount ?? null;
        const key = relPath || `${rec.attempt}-${effectiveSendNo ?? 0}-${rec.branch}`;
        if (loggedStallEvidence.has(key)) return;
        loggedStallEvidence.add(key);
        if (tj && tj.turn) {
          if (!Array.isArray(tj.turn.stallEvidence)) tj.turn.stallEvidence = [];
          if (!tj.turn.stallEvidence.some((e) => e.evidence === relPath)) {
            tj.turn.stallEvidence.push({
              attempt: rec.attempt,
              ...(effectiveSendNo != null ? { sendNo: effectiveSendNo } : {}),
              code: rec.code,
              branch: rec.branch,
              at: rec.at,
              evidence: relPath,
              snapshot: rec.snapshot,
            });
            if (!Array.isArray(tj.stallRecords)) tj.stallRecords = [];
            tj.stallRecords.push({
              ...rec,
              evidence: relPath,
              ...(effectiveSendNo != null ? { sendNo: effectiveSendNo } : {}),
            });
            try {
              persistJournal();
            } catch (e) {
              slog("driver:stall:persist_error", {
                sessionId,
                error: e?.message || String(e),
              });
            }
          }
        }
        const page = rec.page || {};
        slog("driver:stall", {
          sessionId,
          turn: tj?.turn?.turnNo ?? null,
          attempt: rec.attempt,
          account: rec.account,
          code: rec.code,
          branch: rec.branch,
          targetFound: page.targetFound,
          hasStopButton: page.hasStopButton,
          isGenerating: page.isGenerating,
          isBusyOrThinking: page.isBusyOrThinking,
          hasFinishedContent: page.hasFinishedContent,
          hasActiveThinkingOrTool: page.hasActiveThinkingOrTool,
          statusText: page.statusText,
          targetTextLength: page.targetTextLength,
          lastDomChangeAt: page.lastDomChangeAt,
          domIdleMs: page.domIdleMs,
          visibleTextTailChars: page.visibleTextTail ? page.visibleTextTail.length : 0,
          ...(Object.hasOwn(page, "visibleTextSkipped") ? { visibleTextSkipped: page.visibleTextSkipped } : {}),
          dialogs: (page.dialogs || []).map((d) => ({ role: d.role, ariaLabel: d.ariaLabel })),
          trigger: rec.trigger ?? null,
          firstTextMs: rec.firstTextMs ?? null,
          signFlips: rec.signFlips ?? null,
          sinceContentProgressMs: rec.sinceContentProgressMs ?? null,
          stallMs: rec.stallMs,
          sinceProgressMs: rec.sinceProgressMs,
          highWindowMs: rec.highWindowMs,
          lastThoughtAt: rec.lastThoughtAt,
          snapshot: rec.snapshot,
          evidence: relPath,
        });
      };

      // §5 web-gemini-tools: первое сообщение нового разговора несёт
      // системную шапку инструментов и упакованные материалы (дифф, файлы,
      // треды, задачи). У существующего разговора (s.convId) текст идёт как есть.
      let collected;
      let packed;
      let messageLimit = STUDIO && task ? maxPackageBytes : webTools.effectiveMessageBytes() - (write ? FILE_CAPTURE_MARKER_BYTES : 0);
      let packageOptions;

      // §7.3: состояние продолжения хода. resumedConv — ход продолжается в
      // прежнем разговоре (первая отправка — напоминание, не пакет);
      // конвертация в повторную доставку одноразовая (resumeFallbackDone).
      let resumedConv = Boolean(task?.resume?.convId);
      let convVerify = resumedConv;
      let resumeFallbackDone = false;
      // inner-agent §6 r23: байты последней доставки пакета хода — перед повтором
      // после не-ответа они возвращаются в contextBytes, чтобы повторная
      // отправка того же пакета не списывалась второй раз.
      let packageCharge = null;
      // Повторная доставка «продолжай»: сохранённый пакет целиком + обмены
      // хода + поручение. При переполнении лимита пакет+обмены уходят
      // spill-файлом, поручение обязано поместиться (§5.2).
      const buildRedelivery = (instruction) => {
        const stored = task.resume.pkg;
        const isLight = context.research && !write;
        let prior;
        try {
          const exchanges = journal.readExchanges(STATE_DIR, tj.sessKey, tj.turn.turnNo);
          // §6 r22: после повтора хода в новом чате прежние обмены не в счёт.
          const restartAt = exchanges.findLastIndex((entry) => entry.kind === "restart");
          prior = exchanges.slice(restartAt + 1).filter((entry) => typeof entry.text === "string")
            .map((entry) => isLight ? context.settings.maskResearch(entry.text, context.key) : context.settings.mask(entry.text))
            .filter(Boolean).join("\n");
        } catch {
          throw new TaskTurnError("recovery: saved exchange log is missing or corrupt");
        }
        if (task.resume.exact && !prior && Buffer.byteLength(stored.message) <= messageLimit) return stored;
        const heading = isLight ? "\n\n" : "\n\n=== Продолжение прерванного хода / Resumed turn ===\n";
        const tail = isLight ? (instruction ? "\n\n" + instruction : "") : ("=== Поручение / Instruction ===\n" + instruction);
        let extraFiles = [];
        let message = stored.message + heading + (prior ? prior + "\n\n" : "") + tail;
        if (Buffer.byteLength(message) > messageLimit) {
          const spill = webTools.writeSpillPackage(UPLOADS_DIR, randomUUID(), stored.message + heading + prior);
          task.ownedFiles.push(spill.pkgPath);
          extraFiles = [spill.pkgPath];
          message = isLight
            ? (SEARCH_DIRECTIVE + "\n\nRead the entire task in the attached " + spill.pkgName + "." + (instruction ? "\n\n" + instruction : ""))
            : ("Resume the interrupted task: the complete saved package and prior tool results are in the attached " +
              spill.pkgName + ".\n\n" + tail);
        }
        if (Buffer.byteLength(message) > messageLimit) {
          throw new TaskTurnError("recovery: saved instruction does not fit the web textbox limit");
        }
        const fileBytes = [...stored.files, ...extraFiles].reduce((total, path) => {
          try { return total + statSync(path).size; } catch { return total; }
        }, 0);
        const totalBytes = Buffer.byteLength(message) + fileBytes;
        return { message, files: [...stored.files, ...extraFiles], packageSha256: stored.packageSha256, totalBytes };
      };
      const redeliveryPackage = () => buildRedelivery(task.resume.instruction);
      // Конвертация продолжения в повторную доставку: разговор недоступен —
      // новый чат получает сохранённый пакет (§7.3), не пустой промпт.
      const switchToRedelivery = (reason) => {
        resumeFallbackDone = true;
        resumedConv = false;
        convVerify = false;
        s.convId = null;
        s.backend = null;
        task.resume.convId = null;
        tj.turn.convId = null;
        persistJournal();
        packed = redeliveryPackage();
        slog("task:resume-redeliver", { sessionId, turnNo: task.journal?.turn?.turnNo, reason });
      };

      // Ordinary chat: a new web conversation also gets the earlier messages of this chat.
      let chatRestarted = false;
      let deliveryRetried = false;
      const packChat = () => {
        if (s.convId) return { message: text };
        const history = attachments.history ?? [];
        let note = "";
        if (history.length) {
          const { pkgName, pkgPath } = webTools.writeSpillPackage(UPLOADS_DIR, sessionId + "-history", chats.historyText(history));
          uploadFiles.push(pkgPath);
          // Files of a message that never got an answer are still needed.
          const last = history.at(-1);
          for (const file of last.role === "user" ? last.files ?? [] : []) {
            if (existsSync(file) && !uploadFiles.includes(file)) uploadFiles.push(file);
          }
          note = `[Это продолжение разговора. Прежняя переписка — в файле «${pkgName}»: прочитай её целиком и учитывай. ` +
            "Если последний вопрос в ней остался без ответа, ответь и на него.]\n\n";
          slog("chat:history", { sessionId, messages: history.length, bytes: statSync(pkgPath).size });
        }
        const first = webTools.packFirstMessage({
          text: note + text,
          cwd: s.cwd,
          embeddedResources: attachments.embeddedResources ?? [],
          // PLUG-291: материалы сверх лимита первого сообщения уходят
          // .md-файлом в uploads/ и прикладываются как веб-вложение.
          spillDir: UPLOADS_DIR,
          spillId: sessionId,
          repo: Boolean(s.cwd),
        });
        // Наши .md идут сверх WEB_GEMINI_MAX_UPLOAD_COUNT и без проверки
        // WEB_GEMINI_MAX_UPLOAD_BYTES: их доставка обязательна, лимиты —
        // про пользовательские пути на валидации collectUploadFiles.
        if (first.spilledFile) uploadFiles.push(first.spilledFile);
        return first;
      };
      // The web conversation or its account is lost: carry the chat on in a new
      // conversation, once per turn. An account the user picked is not changed.
      const restartChat = (reason, account) => {
        chatRestarted = true;
        s.convId = null;
        s.backend = null;
        packed = packChat();
        slog("chat:restart", { sessionId, account, reason });
      };

      if (task) {
        task.ping("collect");
        if (collectHook) await collectHook({ sessionId, resume: Boolean(task.resume) });
        try {
          if (task.resume) {
            // §7.3: продолжение хода — пакет берётся из записи журнала
            // (целостность проверена loadTurnPackage); diff для инструментов
            // перечитывается по записанному в ходе закреплённому SHA.
            collected = { reviewDiff: null };
            if (context.pin) {
              const diffs = await collectDiff(context.root, context.pin, context.settings.maxTotalBytes, task.signal);
              collected.reviewDiff = diffs.length ? Object.freeze({ stat: diffs[0].stat, patch: diffs[0].patch }) : null;
            }
            if (!resumedConv) packed = redeliveryPackage();
            task.packageSha256 = task.resume.pkg.packageSha256;
            slog("task:package-resume", { sessionId, packageSha256: task.packageSha256, turnNo: tj.turn.turnNo });
          } else {
            packageOptions = { ...taskAttachmentOptions(s, task), limit: messageLimit, reserveBytes: write ? FILE_CAPTURE_MARKER_BYTES : 0, isFirstTurn: !s.convId };
            const materials = attachments.materials ?? await collectTaskAttachments(context, attachments.blocks, packageOptions);
            if (materials.stats && !task.resume) {
              slog("task:attachments", materials.stats);
            }
            tj.turn.taskSha256 = taskInputSha256(tj.turn.inputBlocksSha256, materials, context.settings.mask);
            tj.turn.mandatorySha256 = taskMandatorySha256(tj.turn.inputBlocksSha256, materials, context.settings.mask);
            tj.turn.attempts[0].inputSha256 = tj.turn.taskSha256;
            collected = await collectTask(context, attachments.blocks, materials, packageOptions);
            packed = packTask(context, collected, packageOptions);
            // PLUG-384: публичный research без локального инвентаря —
            // быстрый агент по дереву не запускается.
            if (context.settings.innerAgent && (context.root || context.pin) && !context.research) {
              const agent = await gatherAgentContext(context, collected.core, {
                signal: task.signal,
                maxExtraBytes: context.settings.maxTotalBytes - packed.totalBytes - packageOptions.reserveBytes,
                onStage: (stage, extra) => task.ping(stage, extra),
                onToolStart: (name) => {
                  const toolCallId = "gemini-fast-" + randomUUID();
                  upd({ sessionUpdate: "tool_call", toolCallId, title: "Fast agent · " + name,
                    kind: webTools.toolKind(name), status: "in_progress" });
                  return toolCallId;
                },
                onToolEnd: (toolCallId, ok) => {
                  upd({ sessionUpdate: "tool_call_update", toolCallId, status: ok ? "completed" : "failed" });
                },
              });
              if (agent.supplements.length || agent.omitted.length || agent.gateway) {
                collected = { ...collected, agent };
                packed = packTask(context, collected, packageOptions);
                if (packed.agentDeliveryLimited) task.ping("fast_agent_delivery_limit");
              }
              if (agent.agy) {
                const { references, account, attempts, failures, ms } = agent.agy;
                slog("task:fast-agent-agy", { sessionId, account, attempts, failures, references: references?.length ?? null, ms });
              }
              if (agent.failover && agent.gateway) {
                slog("task:fast-agent-failover", { sessionId, gateway: agent.gateway, index: agent.gatewayIndex });
                if (task.journal) {
                  task.journal.turn.fastAgentGateway = agent.gateway;
                  try {
                    journal.saveTurn(STATE_DIR, task.journal.sessKey, task.journal.turn);
                  } catch {}
                }
              }
            }
            task.packageSha256 = packed.packageSha256;
            // §7.2: пакет сохраняется в журнал до доставки — повторная
            // доставка после рестарта шлёт именно его, а не пустой промпт.
            if (task.journal) {
              journal.stageTurnPackage(STATE_DIR, task.journal.sessKey, task.journal.turn, packed);
            }
            slog("task:package", { sessionId, packageSha256: packed.packageSha256, totalBytes: packed.totalBytes });
          }
        } catch (error) {
          if (task.signal.aborted) return { cancelled: true };
          if (STUDIO && error.name === "TaskBudgetError") {
            slog("task:collect-error", { sessionId, reason: context.settings.mask(error.message), bytes: error.bytes, limit: error.limit });
            throw Object.assign(new TaskTurnError("request too large"), {
              code: "WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE", bytes: error.bytes, limit: error.limit,
            });
          }
          const reason = error.code ? "could not read or stage mandatory task materials" : error.message;
          throw new TaskTurnError(context.settings.mask(reason));
        }
      } else {
        packed = packChat();
      }

      while (true) {
        activeSendNo = null;
        if (s.cancelled || task?.signal.aborted) return { cancelled: true };
        const applyBusyWaitNow = Boolean(task && !s.convId && busyWaitSetting !== null);
        const isStrictAutoNow = Boolean(orderRule?.strict && (!profile.account || profile.account === "auto"));
        const effectiveExclude = STUDIO
          ? usedStudioBackends
          : (() => {
              const set = new Set(excludedAccounts);
              if (softExcludeId) set.add(softExcludeId);
              return set.size > 0 ? set : null;
            })();
        const softRetryBackendId = !STUDIO && (stallRetries > 0 || (!isStrictAutoNow && refusalRestarted)) &&
          softExcludeId && !excludedAccounts.has(softExcludeId)
          ? softExcludeId
          : null;
        const hasFilesNow = Boolean(
          task ? (!resumedConv && packed?.files?.length) : (uploadFiles.length > 0),
        );
        const curTurnDeadline = currentTurnDeadline();
        const bound = await bindBackend(s, sessionId, profile, {
          allowSameBackend: Boolean(softRetryBackendId),
          excludeId: effectiveExclude,
          softRetryBackendId,
          sameAccountHint,
          hasFiles: hasFilesNow,
          applyBusyWait: applyBusyWaitNow,
          waitDeadline: waitState?.deadline ?? (applyBusyWaitNow ? null : Math.min(defaultWaitDeadline, curTurnDeadline)),
          turnDeadline: curTurnDeadline,
          triedAny: triedCount > 0 || excludedAccounts.size > 0 || usedStudioBackends.size > 0,
        });
        if (bound.error) {
          waitState = null;
          if (task?.resume?.convId && s.convId && !resumeFallbackDone) {
            // Прежний backend недоступен — повторная доставка в новый чат.
            switchToRedelivery("backend-unavailable");
            continue;
          }
          if (bound.noneAllowed || bound.poolUnreadable) {
            recordRefusal({
              order: bound.order ?? null,
              beforeCollect: false,
              wait: null,
              accounts: bound.poolUnreadable ? "pool-unreadable" : "none-allowed",
              skipped: bound.skipped ?? [],
            });
          }
          slog("bind:error", { sessionId, error: bound.error });
          if (!task && s.convId && !chatRestarted && profile.account === "auto") {
            restartChat("account-unavailable", s.backend?.id ?? null);
            continue;
          }
          // AI Studio §8: отказ сервера до драйвера — строка account
          // unavailable / provider error без driverCode, не site error.
          if (STUDIO && lastErr) {
            currentAttempt = lastErrAttempt;
            activeSendNo = lastErrSendNo;
            throw lastErr;
          }
          throw Object.assign(new Error(bound.error), {
            serverRefusal: true, ...(bound.unavailable ? { accountUnavailable: bound.unavailable } : {}),
          });
        }
        if (bound.busyUntil) {
          task?.ping("queue");
          if (s.cancelled || task?.signal.aborted) return { cancelled: true };
          const now = nowMs();
          const curBusyTurnDeadline = currentTurnDeadline();
          if (!waitState) {
            const deadline = applyBusyWaitNow
              ? (busyWaitSetting === 0 ? now : Math.min(now + busyWaitSetting, curBusyTurnDeadline))
              : Math.min(defaultWaitDeadline, curBusyTurnDeadline);
            const limitMs = applyBusyWaitNow
              ? (busyWaitSetting === 0 ? 0 : Math.max(0, deadline - now))
              : Math.max(0, deadline - now);
            waitState = {
              startedAt: now,
              deadline,
              limitMs,
              lastHolders: bound.holders ?? [],
              applyBusyWait: applyBusyWaitNow,
            };
          } else {
            waitState.lastHolders = bound.holders ?? [];
          }
          let refuseRule = null;
          if (bound.noWait) refuseRule = "no-wait";
          else if (bound.alreadyWaited) refuseRule = "already-waited";
          else if (now >= waitState.deadline) refuseRule = "timeout";

          if (refuseRule) {
            const waitedMs = Math.max(0, now - waitState.startedAt);
            if (refuseRule === "timeout" && waitState.applyBusyWait && busyWaitSetting > 0) {
              markWaitedOut(bound.waitable, reqModel, now, SITE);
            }
            const waitObj = {
              waitedMs,
              limitMs: waitState.limitMs,
              outcome: "refused",
              rule: refuseRule,
              holders: bound.holders ?? [],
            };
            recordRefusal({
              order: bound.order ?? null,
              beforeCollect: false,
              wait: waitObj,
              accounts: null,
              skipped: bound.skipped ?? [],
            });
            const busyReason = formatBusyRefusalReason({
              waitable: bound.waitable ?? [],
              now,
              waitedMs,
              rule: refuseRule,
            });
            waitState = null;
            throw Object.assign(new Error(busyReason), {
              serverRefusal: true,
              accountUnavailable: { reason: "busy", formatted: busyReason, until: bound.busyUntil },
            });
          }
          slog("bind:busy", {
            sessionId,
            account: bound.account,
            busyUntil: new Date(bound.busyUntil).toISOString(),
            holders: bound.holders ?? [],
            waitUntil: formatUtcSec(waitState.deadline),
          });
          const rawWake = Math.min(now + Math.max(bound.busyUntil - now + 500, 3000), now + 15_000);
          const wakeAt = (waitState.applyBusyWait && busyWaitSetting > 0)
            ? Math.min(rawWake, waitState.deadline)
            : rawWake;
          while (!s.cancelled && !task?.signal.aborted && nowMs() < wakeAt) {
            const step = Math.min(500, Math.max(1, wakeAt - nowMs()));
            await waitSleep(step);
          }
          continue;
        }
        if (s.cancelled || task?.signal.aborted || nowMs() >= currentTurnDeadline()) {
          if (bound.backend) await releaseLease(bound.backend.id);
          if (s.cancelled || task?.signal.aborted) return { cancelled: true };
          throw new TaskTurnError("deadline exceeded");
        }

        const pickWaitObj = waitState
          ? {
              waitedMs: Math.max(0, nowMs() - waitState.startedAt),
              limitMs: waitState.limitMs,
              outcome: "acquired",
              rule: null,
              holders: waitState.lastHolders,
            }
          : null;
        waitState = null;
        sameAccountHint = null;
        triedCount += 1;

        const backend = bound.backend;
        recordPick({
          account: backend.id,
          by: bound.by ?? (orderRule ? "order" : "priority"),
          order: bound.order ?? null,
          skipped: bound.skipped ?? [],
          wait: pickWaitObj,
        });
        if (STUDIO) {
          usedStudioBackends.add(backend.id);
          studioStats.accounts = usedStudioBackends.size;
        }
        let closeAttemptPage = null;
        activeClosePage = () => closeAttemptPage?.();
        activeBackendId = backend.id;
        activePromptSessionId = sessionId;
        const abortCtrl = new AbortController();
        activeAbort = { abort: (reason = "deadline") => abortCtrl.abort(reason || "deadline") };

        const renewLease = () => {
          try {
            withStateLock((state) => {
              if (state.leases && state.leases[backend.id] && state.leases[backend.id].pid === process.pid) {
                state.leases[backend.id].acquiredMs = nowMs();
              }
            });
          } catch {}
        };
        const renew = setInterval(renewLease, clockLeaseRenewMs);
        renew.unref?.();

        const mappedThinking = normalizeThinking(profile.thinking);
        currentAttempt = attempts + 1;
        if (tj) tj.currentAttempt = currentAttempt;
        const attempt = (async () => {
          try {
            const sendWebPrompt = task && FAKE ? fakeTaskReply : getDriver().sendPrompt;
            // PLUG-291: пользовательские файлы идут веб-вложениями первой
            // отправкой попытки (перед вставкой текста, без insertText);
            // при ротации на новый чат файлы прикладываются заново.
            let filesPending = task ? (resumedConv ? null : [...packed.files]) : uploadFiles.length ? uploadFiles.slice() : null;
            let delivered = resumedConv;
            const toolLimit = Math.min(webTools.MAX_TOOL_RESULT_BYTES, webTools.effectiveMessageBytes());
            const contract = task ? taskInstruction(context) : "";
            let lastSendGenerationMs = 0;
            let lastSendNo = null;
            let lastSendSelection = null;
            // §3 Tool Loop: все раунды — в том же convId на том же бэкенде,
            // лиз удерживается до конца хода.
            const sendOnce = async (message, canRepack = true) => {
              const originalMessage = message;
              let outboundBytes = 0;
              if (task) {
                if (task.signal.aborted) throw Object.assign(new Error("prompt cancelled"), { code: "ARGON_CANCELLED" });
                if (delivered && !s.convId) throw new TaskTurnError("web conversation identity is missing for the follow-up");
                outboundBytes = delivered ? Buffer.byteLength(message) : packed.totalBytes;
                if (delivered && Buffer.byteLength(message) > messageLimit) {
                  if (outboundBytes > maxContextBytes - budgets.contextBytes) throw new TaskTurnError("tool follow-up exceeds remaining context budget");
                  let spill;
                  try {
                    spill = webTools.writeSpillPackage(UPLOADS_DIR, randomUUID(), message);
                  } catch {
                    throw new TaskTurnError("could not stage complete tool results");
                  }
                  task.ownedFiles.push(spill.pkgPath);
                  filesPending = [spill.pkgPath];
                  message = "Read the complete tool results and instructions in " + spill.pkgName + ".";
                  outboundBytes += Buffer.byteLength(message);
                }
                if (outboundBytes > maxContextBytes - budgets.contextBytes) {
                  throw new TaskTurnError(task.resume
                    ? "recovery: saved task context exceeds remaining byte budget"
                    : "outgoing task context exceeds byte budget");
                }
              }
              // PLUG-281/§4.1: каждый уходящий в Gemini текст (первое
              // упакованное сообщение, блоки результатов инструментов,
              // принудительный финал) проверяется до отправки — это ошибка
              // вызывающего, драйвер повторяет проверку последним рубежом.
              let fileCapture;
              if (write) {
                const marker = "BBG_DELIVERY_" + randomBytes(16).toString("hex");
                const prefix = marker + "\n\n";
                if (outboundBytes + Buffer.byteLength(prefix) > maxContextBytes - budgets.contextBytes) {
                  throw new TaskTurnError("outgoing file response instructions exceed the context budget");
                }
                outboundBytes += Buffer.byteLength(prefix);
                message = prefix + message;
                fileCapture = { nonce: write.nonce, marker };
              }
              const tooLargeMsg = promptTooLargeError(message);
              if (tooLargeMsg) throw tooLargeMsg;
              if (task) {
                // Charge before the driver can submit. A crash during generation
                // must not let the next attempt spend the same budget again.
                budgets.contextBytes += outboundBytes;
                if (!delivered) packageCharge = outboundBytes;
                persistJournal();
                task.ping("delivery");
              }
              slog("driver:send", {
                sessionId,
                account: backend.id,
                model: profile.model,
                thinking: mappedThinking,
                chars: message.length,
                convId: s.convId || null,
              });
              let rawThoughtAccumulator = "";
              let emittedCleanText = "";
              const flushThoughts = () => {
                if (!rawThoughtAccumulator || s.cancelled || s.activeGen !== gen) return;
                const cleanAll = sanitizeThoughtString(rawThoughtAccumulator);
                let delta = "";
                if (cleanAll.startsWith(emittedCleanText)) {
                  delta = cleanAll.slice(emittedCleanText.length);
                } else {
                  let i = 0;
                  while (i < emittedCleanText.length && i < cleanAll.length && emittedCleanText[i] === cleanAll[i]) i++;
                  delta = cleanAll.slice(i);
                }
                if (!delta) return;
                emittedCleanText = cleanAll;
                appendThoughtLog(thoughtsLogPath, "thought", { text: delta });
                if (streamThoughtsEnabled) {
                  if (!STUDIO) streamedAny = true;
                  upd({
                    sessionUpdate: "agent_thought_chunk",
                    content: { type: "text", text: delta },
                  });
                }
              };
              let sendStartedAt = Date.now();
              let submittedAt = null;
              let currentSendNo = null;
              const emitStudioNotice = (title, body = title) => {
                if (abortCtrl.signal.aborted || s.activeGen !== gen) return;
                const toolCallId = `aistudio-${gen}-${randomUUID()}`;
                upd({ sessionUpdate: "tool_call", toolCallId, kind: "other", title, status: "in_progress" });
                upd({ sessionUpdate: "tool_call_update", toolCallId, status: "completed",
                  content: [{ type: "content", content: { type: "text", text: body } }] });
              };
              const recordEmptyAnswer = ({ n, sendNo, action, generationMs, evidence, contextBytesOverride = null }) => {
                const relPath = evidence?.path ?? null;
                const at = evidence?.record?.at ?? new Date(nowMs()).toISOString();
                const genMs = Number.isFinite(generationMs) && generationMs >= 0 ? generationMs : 0;
                const rounds = budgets?.toolRounds ?? 0;
                const ctxBytes = contextBytesOverride ?? (budgets?.contextBytes ?? 0);
                if (tj?.turn) {
                  if (!Array.isArray(tj.turn.emptyAnswers)) tj.turn.emptyAnswers = [];
                  tj.turn.emptyAnswers.push({ n, sendNo, at, action, result: null, generationMs: genMs, evidence: relPath });
                  persistJournal();
                }
                slog("aistudio:empty-answer", {
                  sessionId,
                  account: backend.id,
                  sendNo,
                  n,
                  action,
                  rounds,
                  contextBytes: ctxBytes,
                  generationMs: genMs,
                  evidence: relPath,
                });
              };
              const resolveEmptyRecovery = ({ n, action, result, generationMs }) => {
                const genMs = Number.isFinite(generationMs) && generationMs >= 0 ? generationMs : 0;
                if (tj?.turn && Array.isArray(tj.turn.emptyAnswers)) {
                  const item = [...tj.turn.emptyAnswers].reverse().find((e) => e.n === n && e.action === action);
                  if (item) {
                    item.result = result;
                    persistJournal();
                  }
                }
                slog("aistudio:empty-recovery", {
                  sessionId,
                  n,
                  action,
                  result,
                  generationMs: genMs,
                });
              };
              const request = {
                prompt: message,
                model: profile.model,
                thinking: mappedThinking,
                convId: s.convId,
                isNewChat: !s.convId,
                headless: HEADLESS,
                profile: backend.profileDir || backend.profile || backend.id,
                cdpPort: backend.cdp,
                strict: true,
                strictModel: true,
                signal: abortCtrl.signal,
                files: filesPending,
                ...(STUDIO ? {
                  fileMode: task ? "inline" : s.aistudioFiles ?? DEFAULT_STUDIO_FILES,
                  unavailableBudgetMs: Math.max(0, studioMs("UNAVAILABLE_BUDGET_MS", 360_000, 0) - studioStats.waitedMs),
                  ...(studioAlternate ? { unavailableRetries: 0 } : {}),
                  askForText: task ? (budgets?.emptyAsks ?? 0) < 1 : true,
                  emptyRecoveryMs: studioEmptyRecoveryMs(),
                  emptyIndexBase: Array.isArray(tj?.turn?.emptyAnswers) ? tj.turn.emptyAnswers.length : 0,
                  onEmptyAnswer: (ev) => {
                    if (!ev) return;
                    if (ev.phase === "detected" && ev.action === "ask") {
                      if (task && budgets) {
                        budgets.emptyAsks = (budgets.emptyAsks ?? 0) + 1;
                      }
                      recordEmptyAnswer({
                        n: ev.n,
                        sendNo: currentSendNo,
                        action: "ask",
                        generationMs: ev.generationMs,
                        evidence: ev.evidence,
                      });
                      emitStudioNotice("AI Studio: пришёл пустой ответ, прошу прислать текст");
                    } else if (ev.phase === "resolved" && ev.action === "ask") {
                      resolveEmptyRecovery({
                        n: ev.n,
                        action: "ask",
                        result: ev.result,
                        generationMs: ev.generationMs,
                      });
                    }
                  },
                  onRetry: (waitedMs) => {
                    studioStats.retries++;
                    studioStats.waitedMs += waitedMs;
                  },
                  onAttemptPage: (close) => { closeAttemptPage = close; },
                  onEvent: (event) => {
                    const message = typeof event?.msg === "string" ? event.msg : "";
                    if (abortCtrl.signal.aborted || s.activeGen !== gen ||
                        (event?.kind !== "capacity-retry" && !message.startsWith("AI Studio: файлы "))) return;
                    emitStudioNotice(message.split(". Они")[0], message);
                    slog(event.kind === "capacity-retry" ? "aistudio:retry" : "aistudio:drive-warning", { sessionId, account: backend.id });
                  },
                } : {}),
                sessionId,
                downloadsDir: task ? null : DOWNLOADS_DIR,
                requireFullDelivery: Boolean(task),
                onSubmitted: task ? () => {
                  submittedAt = Date.now();
                  task.ping("generation");
                } : null,
                shouldCancel: () => {
                  if (s.cancelled || s._cancelRequested) return "cancelled";
                  if (abortCtrl.signal.aborted && abortCtrl.signal.reason === "deadline") return "deadline";
                  if (task?.signal?.aborted && task?.signal?.reason === "deadline exceeded") return "deadline";
                  if (abortCtrl.signal.aborted || task?.signal?.aborted || s.activeGen !== gen) return "cancelled";
                  return false;
                },
                attempt: attempts + 1,
                maskText: (task && context?.settings?.maskResponse) ? context.settings.maskResponse : webTools.maskForWeb,
                backend: backend,
                accountId: backend.id,
                tier: backend.tier,
                stateDir: STATE_DIR,
                screenshotDir: (tj && tj.sessKey && tj.turn)
                  ? journal.turnDir(STATE_DIR, tj.sessKey, tj.turn.turnNo)
                  : join(STATE_DIR, "screenshots"),
                // §7.3: проверяемое восстановление — драйвер подтверждает,
                // что страница осталась тем же разговором.
                // Gemini opens an empty chat instead of a missing one; a chat must notice that too.
                verifyConversation: convVerify || (!task && Boolean(s.convId)),
                ...(fileCapture ? { fileCapture } : {}),
                onThoughtChunk: (chunk) => {
                  if (!chunk || s.cancelled || s.activeGen !== gen) return;
                  rawThoughtAccumulator += chunk;
                  // Hold uncompleted token/URL tail until whitespace or newline
                  const lastSpaceIdx = rawThoughtAccumulator.search(/\s[^\s]*$/);
                  const safeCut = lastSpaceIdx !== -1 ? lastSpaceIdx + 1 : -1;
                  if (safeCut === -1) return;
                  const safePart = rawThoughtAccumulator.slice(0, safeCut);
                  const cleanSafe = sanitizeThoughtString(safePart);
                  let delta = "";
                  if (cleanSafe.startsWith(emittedCleanText)) {
                    delta = cleanSafe.slice(emittedCleanText.length);
                  } else {
                    let i = 0;
                    while (i < emittedCleanText.length && i < cleanSafe.length && emittedCleanText[i] === cleanSafe[i]) i++;
                    delta = cleanSafe.slice(i);
                  }
                  if (!delta) return;
                  emittedCleanText = cleanSafe;
                  appendThoughtLog(thoughtsLogPath, "thought", { text: delta });
                  if (streamThoughtsEnabled) {
                    if (!STUDIO) streamedAny = true;
                    upd({
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: delta },
                    });
                  }
                },
                onChunk: task ? null : (c) => {
                  if (c && !s.cancelled && s.activeGen === gen) {
                    streamedAny = true;
                    upd({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: c },
                    });
                  }
                },
              };
              const openSearchToolCalls = [];
              let res;
              try {
                s.geminiTurnCount = (s.geminiTurnCount ?? 0) + 1;
                if (tj?.turn) {
                  tj.turn.sendCount = (tj.turn.sendCount ?? 0) + 1;
                  persistJournal();
                  currentSendNo = tj.turn.sendCount;
                }
                activeSendNo = currentSendNo;
                lastSendNo = currentSendNo;
                if (currentSendNo != null) request.sendNo = currentSendNo;
                if (!STUDIO) {
                  if (task) {
                    request.nonAnswerProbe = (result) => classifyTaskNonAnswer(result, { context, write })?.kind ?? null;
                  }
                }
                sendStartedAt = Date.now();
                res = await sendWebPrompt(request);
                if (!STUDIO && res?.selection) {
                  lastSendSelection = res.selection;
                  recordSelection(backend.id, res.selection);
                } else {
                  lastSendSelection = null;
                }
                if (!STUDIO && res?.nonAnswerEvidence) {
                  recordStallEvidence(res.nonAnswerEvidence, currentSendNo);
                }
                activeSendNo = null;
                flushThoughts();

                const isCancelled = s.cancelled || abortCtrl.signal.aborted || task?.signal.aborted;
                if (!isCancelled && res?.search?.queries?.length) {
                  const promptIdx = (tj?.turn?.turnNo != null)
                    ? `${tj.turn.turnNo}_${budgets.repairRounds ?? 0}_${tj.turn.sendCount ?? 1}`
                    : `${s.geminiTurnCount}`;
                  const activeConvId = res.convId || s.convId || sessionId;
                  for (let qIdx = 0; qIdx < res.search.queries.length; qIdx++) {
                    const q = res.search.queries[qIdx];
                    const cleanQ = sanitizeThoughtString(q);
                    const toolCallId = `call_${activeConvId}_${promptIdx}_${qIdx}`;
                    openSearchToolCalls.push(toolCallId);
                    if (streamThoughtsEnabled) {
                      upd({
                        sessionUpdate: "tool_call",
                        toolCallId,
                        kind: "search",
                        title: `Google Search: ${cleanQ}`,
                        status: "in_progress",
                      });
                    }
                    appendThoughtLog(thoughtsLogPath, "tool_call", {
                      toolCallId,
                      query: cleanQ,
                      status: "in_progress",
                    });

                    const cancelDuring = s.cancelled || abortCtrl.signal.aborted || task?.signal.aborted;
                    if (!cancelDuring && res.search.status === 4) {
                      if (streamThoughtsEnabled) {
                        upd({
                          sessionUpdate: "tool_call_update",
                          toolCallId,
                          status: "completed",
                          content: res.search.sources?.map((src) => ({
                            type: "content",
                            content: {
                              type: "resource_link",
                              uri: sanitizeUrl(src.url),
                              name: sanitizeThoughtString(src.title),
                            },
                          })) || [],
                        });
                      }
                      appendThoughtLog(thoughtsLogPath, "tool_call_update", {
                        toolCallId,
                        status: "completed",
                        sources: res.search.sources?.map((src) => ({
                          url: sanitizeUrl(src.url),
                          title: sanitizeThoughtString(src.title),
                          ...(src.snippet ? { snippet: sanitizeThoughtString(src.snippet) } : {}),
                        })) || [],
                      });
                    } else {
                      if (streamThoughtsEnabled) {
                        upd({
                          sessionUpdate: "tool_call_update",
                          toolCallId,
                          status: "failed",
                        });
                      }
                      appendThoughtLog(thoughtsLogPath, "tool_call_update", {
                        toolCallId,
                        status: "failed",
                      });
                    }
                    openSearchToolCalls.pop();
                  }
                }
              } catch (error) {
                if (!STUDIO && error?.selection) {
                  lastSendSelection = error.selection;
                  recordSelection(backend.id, error.selection);
                }
                for (const toolCallId of openSearchToolCalls) {
                  if (streamThoughtsEnabled) {
                    upd({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                    });
                  }
                  appendThoughtLog(thoughtsLogPath, "tool_call_update", {
                    toolCallId,
                    status: "failed",
                  });
                }
                openSearchToolCalls.length = 0;
                if (STUDIO && task && error?.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER" &&
                    (error.emptyAnswerConvId || error.emptyRecoveryTimeout)) {
                  const isCancelledNow = s.cancelled || abortCtrl.signal.aborted || task.signal.aborted;
                  const errGenMs = Number.isFinite(error.generationMs) && error.generationMs >= 0 ? error.generationMs : 0;
                  const rounds = budgets?.toolRounds ?? 0;
                  const askedAlready = (budgets?.emptyAsks ?? 0) > 0;
                  if (error.emptyRecoveryTimeout) {
                    error.emptyAnswer = {
                      asked: askedAlready,
                      newChat: (budgets?.emptyRestarts ?? 0) > 0 ? "yes" : "no",
                      last: "timeout",
                      generationMs: errGenMs,
                      rounds,
                    };
                    throw error;
                  }
                  const nextN = (Array.isArray(tj?.turn?.emptyAnswers) ? tj.turn.emptyAnswers.length : 0) + 1;
                  const canNewChat = !isCancelledNow && (budgets?.emptyRestarts ?? 0) < 1;
                  const recoveryDeadline = Number.isFinite(error.emptyRecoveryDeadline)
                    ? error.emptyRecoveryDeadline
                    : nowMs() + studioEmptyRecoveryMs();
                  const failEmpty = (newChatStatus, lastStatus = "empty") => {
                    recordEmptyAnswer({
                      n: nextN,
                      sendNo: currentSendNo,
                      action: "fail",
                      generationMs: errGenMs,
                      evidence: error.stallEvidence ?? null,
                    });
                    error.emptyAnswer = {
                      asked: askedAlready,
                      newChat: newChatStatus,
                      last: lastStatus,
                      generationMs: errGenMs,
                      rounds,
                    };
                    throw error;
                  };
                  if (!canNewChat) {
                    failEmpty((budgets?.emptyRestarts ?? 0) > 0 ? "yes" : "no", "empty");
                  }
                  if (nowMs() >= recoveryDeadline) {
                    failEmpty("no", "timeout");
                  }
                  const pkg = tj ? journal.loadTurnPackage(STATE_DIR, tj.sessKey, tj.turn) : null;
                  let exchanges = null;
                  if (pkg?.ok) {
                    try {
                      exchanges = journal.readExchanges(STATE_DIR, tj.sessKey, tj.turn.turnNo);
                    } catch {
                      exchanges = null;
                    }
                  }
                  if (!pkg?.ok || !exchanges) {
                    failEmpty("no", "empty");
                  }
                  const restartAt = exchanges.findLastIndex((entry) => entry.kind === "restart");
                  const prior = exchanges.slice(restartAt + 1)
                    .filter((entry) => typeof entry.text === "string")
                    .map((entry) => context.settings.mask(entry.text))
                    .filter(Boolean)
                    .join("\n");
                  const isBudgetExhausted = typeof originalMessage === "string" && originalMessage.includes(webTools.BUDGET_FINAL_MESSAGE);
                  const remainingRounds = Math.max(0, maxToolRounds - (budgets?.toolRounds ?? 0));
                  const roundsLine = isBudgetExhausted
                    ? webTools.BUDGET_FINAL_MESSAGE
                    : remainingRounds > 0
                      ? `Осталось раундов инструментов: ${remainingRounds}.`
                      : webTools.forceFinalMessage(maxToolRounds);
                  const instruction = [
                    "Прежний разговор прервался: на последнее сообщение пришёл пустой ответ. Выше — исходная задача, твои запросы инструментов и их результаты. Продолжай с этого места.",
                    roundsLine,
                    contract,
                  ].filter(Boolean).join("\n\n");
                  const deliveryMessage = prior
                    ? `${pkg.message}\n\n=== Продолжение прерванного хода / Resumed turn ===\n${prior}\n\n=== Поручение / Instruction ===\n${instruction}`
                    : pkg.message;
                  const deliveryFiles = [...pkg.files];
                  let measured = null;
                  try {
                    measured = measureInlineStudioChars(deliveryMessage, deliveryFiles);
                  } catch {
                    measured = null;
                  }
                  if (!measured) {
                    failEmpty("no", "empty");
                  }
                  const maxInlineChars = studioMs("MAX_INLINE_CHARS", 1_200_000);
                  const explicitPromptLimit = Boolean(process.env.WEB_GEMINI_MAX_PROMPT_BYTES || process.env.ARGON_MAX_PROMPT_BYTES);
                  const tooLarge = measured.inlineChars > maxInlineChars ||
                    measured.deliveryBytes > maxContextBytes ||
                    (explicitPromptLimit && Boolean(promptTooLargeError(deliveryMessage)));
                  if (tooLarge) {
                    failEmpty("too-large", "empty");
                  }
                  const prevContextBytes = budgets.contextBytes ?? 0;
                  const oldConvId = error.emptyAnswerConvId || s.convId || null;
                  budgets.emptyRestarts = (budgets.emptyRestarts ?? 0) + 1;
                  budgets.contextBytes = measured.deliveryBytes;
                  packageCharge = measured.deliveryBytes;
                  recordEmptyAnswer({
                    n: nextN,
                    sendNo: currentSendNo,
                    action: "new-chat",
                    generationMs: errGenMs,
                    evidence: error.stallEvidence ?? null,
                    contextBytesOverride: prevContextBytes,
                  });
                  emitStudioNotice("AI Studio: снова пустой ответ, продолжаю в новом чате");
                  studioEmptyNewChatStarted = true;
                  renewLease();
                  task.ping("delivery");
                  slog("driver:send", {
                    sessionId,
                    account: backend.id,
                    model: profile.model,
                    thinking: mappedThinking,
                    chars: deliveryMessage.length,
                    convId: null,
                  });
                  let step2SubmittedAt = null;
                  const step2StartedAt = Date.now();
                  const step2Request = {
                    ...request,
                    prompt: deliveryMessage,
                    files: deliveryFiles,
                    convId: null,
                    isNewChat: true,
                    verifyConversation: false,
                    askForText: false,
                    closeOldConvId: oldConvId,
                    emptyRecoveryDeadline: recoveryDeadline,
                    emptyIndexBase: Array.isArray(tj?.turn?.emptyAnswers) ? tj.turn.emptyAnswers.length : nextN,
                    unavailableBudgetMs: Math.max(0, studioMs("UNAVAILABLE_BUDGET_MS", 360_000, 0) - studioStats.waitedMs),
                    onEmptyAnswer: null,
                    onSubmitted: () => {
                      step2SubmittedAt = Date.now();
                      submittedAt = step2SubmittedAt;
                      s.convId = null;
                      task.ping("generation");
                    },
                  };
                  try {
                    res = await sendWebPrompt(step2Request);
                    const step2GenMs = Number.isFinite(res?.generationMs) && res.generationMs >= 0
                      ? res.generationMs
                      : Math.max(0, Date.now() - (step2SubmittedAt ?? step2StartedAt));
                    resolveEmptyRecovery({
                      n: nextN,
                      action: "new-chat",
                      result: "answered",
                      generationMs: step2GenMs,
                    });
                    activeSendNo = null;
                    flushThoughts();
                  } catch (step2Err) {
                    const step2Cancelled = step2Err?.code === "ARGON_CANCELLED" || s.cancelled || abortCtrl.signal.aborted || task.signal.aborted;
                    const step2GenMs = Number.isFinite(step2Err?.generationMs) && step2Err.generationMs >= 0
                      ? step2Err.generationMs
                      : (step2SubmittedAt ? Math.max(0, Date.now() - step2SubmittedAt) : 0);
                    if (step2Cancelled) {
                      throw step2Err;
                    }
                    if (step2Err?.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER" && step2Err.emptyRecoveryTimeout) {
                      resolveEmptyRecovery({
                        n: nextN,
                        action: "new-chat",
                        result: "timeout",
                        generationMs: step2GenMs,
                      });
                      step2Err.emptyAnswer = {
                        asked: (budgets?.emptyAsks ?? 0) > 0,
                        newChat: "yes",
                        last: "timeout",
                        generationMs: step2GenMs,
                        rounds: budgets?.toolRounds ?? 0,
                      };
                      throw step2Err;
                    }
                    if (step2Err?.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER") {
                      resolveEmptyRecovery({
                        n: nextN,
                        action: "new-chat",
                        result: "empty",
                        generationMs: step2GenMs,
                      });
                      const n3 = (Array.isArray(tj?.turn?.emptyAnswers) ? tj.turn.emptyAnswers.length : nextN) + 1;
                      recordEmptyAnswer({
                        n: n3,
                        sendNo: currentSendNo,
                        action: "fail",
                        generationMs: step2GenMs,
                        evidence: step2Err.stallEvidence ?? null,
                      });
                      step2Err.emptyAnswer = {
                        asked: (budgets?.emptyAsks ?? 0) > 0,
                        newChat: "yes",
                        last: "empty",
                        generationMs: step2GenMs,
                        rounds: budgets?.toolRounds ?? 0,
                      };
                      throw step2Err;
                    }
                    resolveEmptyRecovery({
                      n: nextN,
                      action: "new-chat",
                      result: "error",
                      generationMs: step2GenMs,
                    });
                    throw step2Err;
                  }
                } else {
                  if (task && (error.code === "WEB_GEMINI_STALLED" || error.code === "ARGON_STALLED" || /generation stalled|stalled generation/i.test(error?.message || ""))) {
                    budgets.contextBytes = Math.max(0, budgets.contextBytes - outboundBytes);
                    persistJournal();
                  }
                  // §7.3: сохранённый разговор недоступен (редирект на новый
                  // чат) — одноразовая конвертация в повторную доставку
                  // сохранённого пакета с обменами хода.
                  if (task && resumedConv && error.code === "WEB_GEMINI_CONVERSATION_LOST" && !resumeFallbackDone) {
                    budgets.contextBytes -= outboundBytes;
                    switchToRedelivery("conversation-lost");
                    delivered = false;
                    filesPending = [...packed.files];
                    task.ping("delivery");
                    return sendOnce(packed.message, false);
                  }
                  if (task && error.code === "WEB_GEMINI_PROMPT_TOO_LARGE") {
                    // The driver reports maxlength before uploading anything.
                    budgets.contextBytes -= outboundBytes;
                    persistJournal();
                  }
                  const smallerLimit = error?.maxPromptBytes - (write ? FILE_CAPTURE_MARKER_BYTES : 0);
                  if (!task || !canRepack || error.code !== "WEB_GEMINI_PROMPT_TOO_LARGE" ||
                      !Number.isSafeInteger(smallerLimit) || smallerLimit <= 0 ||
                      smallerLimit >= messageLimit) throw error;
                  messageLimit = smallerLimit;
                  if (!delivered) {
                    try {
                      if (task.resume) {
                        // Повторная доставка собирается из сохранённого пакета —
                        // перепаковывается под новый лимит только её обёртка.
                        packed = redeliveryPackage();
                      } else {
                        packed = packTask(context, collected, { ...packageOptions, limit: messageLimit });
                        if (packed.agentDeliveryLimited) task.ping("fast_agent_delivery_limit");
                        if (task.journal) {
                          journal.stageTurnPackage(STATE_DIR, task.journal.sessKey, task.journal.turn, packed);
                        }
                      }
                      task.packageSha256 = packed.packageSha256;
                      slog("task:package", { sessionId, packageSha256: packed.packageSha256, totalBytes: packed.totalBytes });
                    } catch {
                      throw new TaskTurnError("mandatory task context could not be delivered within the web textbox limit");
                    }
                  }
                  filesPending = delivered ? null : [...packed.files];
                  return sendOnce(delivered ? originalMessage : packed.message, false);
                }
              }
              if (STUDIO && (abortCtrl.signal.aborted || s.activeGen !== gen)) {
                throw Object.assign(new Error("prompt cancelled"), { code: "ARGON_CANCELLED" });
              }
              filesPending = null;
              if (task) delivered = true;
              convVerify = false;
              if (res && res.convId) {
                s.convId = res.convId;
                s.backend = backend;
              }
              if (tj && res) {
                const reply = res.rawText?.trim() ? res.rawText : res.text;
                // §6: перед записью restart в журнале есть reply — и для не-ответа
                // в режиме записи, где обычные ответы без конверта не пишутся.
                if (reply && (!write || fileEnvelope.isFileToolReply(reply) || nonAnswer(reply))) {
                  recordExchange({ kind: "reply", text: context.settings.mask(reply) });
                }
                tj.turn.delivered = true;
                if (res.convId) {
                  tj.turn.site = SITE;
                  tj.turn.convId = res.convId;
                  tj.turn.backendId = backend.id;
                }
                persistJournal();
                if (res.convId) persistJournal(() => journal.saveSessionRecord(STATE_DIR, tj.entry, { site: SITE, convId: res.convId, backendId: backend.id, geminiTurnCount: s.geminiTurnCount,
                  ...(STUDIO ? { aistudioFiles: s.aistudioFiles ?? DEFAULT_STUDIO_FILES } : {}) }));
              }
              if (!task) emitGenerated(res);
              const driverGenerationMs = Number.isFinite(res?.generationMs) && res.generationMs >= 0
                ? res.generationMs
                : res?.nonAnswerEvidence?.record?.nonAnswer?.generationMs;
              const generationMs = Number.isFinite(driverGenerationMs) && driverGenerationMs >= 0
                ? driverGenerationMs
                : Math.max(0, Date.now() - (submittedAt ?? sendStartedAt));
              const firstTextMs = STUDIO
                ? null
                : (Number.isFinite(res?.firstTextMs) && res.firstTextMs >= 0 ? res.firstTextMs : null);
              const maxQuietMs = STUDIO
                ? null
                : (Number.isFinite(res?.maxQuietMs) && res.maxQuietMs >= 0 ? res.maxQuietMs : null);
              slog("driver:done", {
                sessionId,
                convId: s.convId || null,
                streamedAny,
                generationMs,
                firstTextMs,
                maxQuietMs,
                ...(!STUDIO && mappedThinking === "high"
                  ? { maxStopGapMs: Number.isFinite(res?.maxStopGapMs) && res.maxStopGapMs >= 0 ? res.maxStopGapMs : null }
                  : {}),
              });
              lastSendGenerationMs = generationMs;
              // inner-agent §6 r22/r24, §7.6.3 п. 1: не-ответ модели по фразе ловится
              // общей функцией до разбора вызовов инструментов, файлового конверта и checkedAnswer.
              if (task && res && !(s.cancelled || abortCtrl.signal.aborted || task.signal.aborted)) {
                const hit = classifyTaskNonAnswer(res, { context, write });
                if (hit && hit.match === "phrase") {
                  throw new NonAnswerError(hit.kind, {
                    match: hit.match,
                    chars: hit.chars,
                    generationMs,
                    rounds: budgets?.toolRounds ?? 0,
                    sendNo: currentSendNo,
                    selection: !STUDIO ? (res.selection ?? null) : null,
                  });
                }
              }
              return res;
            };
            let loop;
            if (task && context.research && !write) {
              const firstMessage = resumedConv ? [task.resume.instruction, write ? contract : ""].filter(Boolean).join("\n\n") : packed.message;
              const res = await sendOnce(firstMessage);
              const raw = typeof res?.rawText === "string" && res.rawText.trim() ? res.rawText : null;
              loop = { cancelled: false, forcedFinal: false, finalText: String(raw ?? res?.text ?? res ?? ""), rounds: 1, executed: [], lastRes: res };
            } else {
              let toolSeq = 0;
              loop = await webTools.runToolLoop({
                firstMessage: task ? (resumedConv ? [task.resume.instruction, write ? contract : ""].filter(Boolean).join("\n\n") : packed.message)
                  : s.convId ? text : packed.message,
                send: sendOnce,
                execute: (call) => task ? taskTool(context, collected, call, toolLimit, task.signal) : webTools.executeTool(call, { cwd: s.cwd }),
                onToolRound: task ? (_round, forcedFinal) => {
                  if (!forcedFinal) {
                    budgets.toolRounds = (budgets.toolRounds ?? 0) + 1;
                    persistJournal();
                  }
                  task.ping("request_more");
                } : null,
                ...(task ? {
                  formatResult: (call, result) => {
                    const formatted = formatTaskToolResult(context, call, result);
                    recordExchange({ kind: "tool-result", name: call.name, ok: result.ok !== false, text: formatted });
                    return formatted;
                  },
                } : {}),
                ...(write ? { toolText: (text) => fileEnvelope.isFileToolReply(text) ? text : "" } : {}),
                onToolStart: (call) => {
                  const toolCallId = task ? "gemini-read-" + randomUUID() : "argtool-" + (++toolSeq);
                  upd({
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title: task ? context.settings.mask(webTools.toolTitle(call)) : webTools.toolTitle(call),
                    kind: webTools.toolKind(call.name),
                    status: "in_progress",
                    ...(task ? {} : { rawInput: { name: call.name, args: call.args } }),
                  });
                  return toolCallId;
                },
                onToolEnd: (toolCallId, call, r) => {
                  upd({
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    status: r.ok ? "completed" : "failed",
                    content: [
                      {
                        type: "content",
                        content: { type: "text", text: String(r.output ?? "").slice(0, 2000) },
                      },
                    ],
                  });
                },
                maxRounds: Math.max(0, maxToolRounds - (budgets?.toolRounds ?? 0)),
                // A task moves an oversized round into a file (sendOnce); a chat shortens it.
                ...(task ? {
                  // Keep room for the final request and the corrections after it.
                  remainingBytes: () => maxContextBytes - budgets.contextBytes -
                    Math.min(FINAL_RESERVE_BYTES, Math.floor(maxContextBytes / 16)),
                } : { maxMessageBytes: webGeminiMaxPromptBytes() }),
                isCancelled: () => s.cancelled || abortCtrl.signal.aborted || task?.signal.aborted,
              });
            }
            if (loop.cancelled) {
              const e = new Error("prompt cancelled by user");
              e.code = "ARGON_CANCELLED";
              throw e;
            }
            if (task) {
              let candidate = loop.lastRes;
              for (;;) {
                task.ping("verify");
                let final;
                if (write) {
                  const capture = candidate?.fileResponse;
                  const checked = fileEnvelope.verifyFileResponse(capture, write.nonce);
                  if (checked.plan) {
                    try {
                      const { files, commitMessage } = checked.plan;
                      if ([commitMessage, ...files.flatMap(({ path, content }) => [path, content ?? ""])]
                        .some((value) => context.settings.maskResponse(value) !== value)) {
                        const denied = new Error("file response contains material prohibited for publication");
                        denied.prohibited = true;
                        throw denied;
                      }
                      await writer.plan(context.writeHead, checked.plan, write.allowedPaths, new Map(write.bases));
                    } catch (error) {
                      if (error.writeEnv) {
                        // Эксплуатационный сбой среды записи: ответ модели ни при
                        // чём и запрос исправления его не исправит — ход
                        // завершается ошибкой, в счётчик идёт отдельный код.
                        slog("task:write-env", { sessionId, error: String(error.message ?? error).slice(0, 300) });
                        recordFirstResponse({ outcome: "rejected", code: "write-env" });
                        throw new TaskTurnError("write environment failed: " + context.settings.mask(error.message));
                      }
                      checked.repair = error.code ? "file plan could not be verified" : context.settings.mask(error.message);
                      checked.code = error.prohibited ? "prohibited-content" : error.code ? "plan-error" : "plan-verify";
                    }
                    if (!checked.repair) {
                      recordFirstResponse({ outcome: "accepted" });
                      task.signal.throwIfAborted();
                      persistJournal(() => journal.stageFileResponse(STATE_DIR, tj.sessKey, tj.turn, capture, checked.plan));
                      return { envelope: checked.plan };
                    }
                  }
                  final = { repair: checked.repair ?? checked.recapture, plan: checked.plan };
                  recordFirstResponse({ outcome: "rejected", code: checked.code ?? "unknown" });
                } else final = checkedAnswer(context, candidate);
                if (final.text !== undefined) {
                  let text = final.text;
                  if (context.research && !write && !context.verdict && candidate?.search?.sources?.length) {
                    const list = candidate.search.sources
                      .map((s) => `* [${sanitizeThoughtString(s.title)}](${sanitizeUrl(s.url)})`)
                      .join("\n");
                    text = text.trimEnd() + "\n\n### Источники поиска\n" + list;
                  }
                  if (context.settings?.maskResponse) {
                    text = context.settings.maskResponse(text);
                  }
                  return { text };
                }
                if (final.denied) throw new TaskTurnError(final.denied);
                // inner-agent §6 r24, §7.6.3 п. 1: в задаче с обязательным вердиктом короткий ответ
                // без строки вердикта распознаётся той же общей функцией с match=shape.
                if (final.verdictMissing && !(s.cancelled || abortCtrl.signal.aborted || task.signal.aborted)) {
                  const hit = classifyTaskNonAnswer(candidate, { context, write });
                  if (hit) {
                    throw new NonAnswerError(hit.kind, {
                      match: hit.match,
                      chars: hit.chars,
                      generationMs: lastSendGenerationMs,
                      rounds: budgets?.toolRounds ?? 0,
                      sendNo: lastSendNo,
                      selection: !STUDIO ? (candidate?.selection ?? lastSendSelection ?? null) : null,
                    });
                  }
                }
                if ((budgets.repairRounds ?? 0) >= maxRepairRounds) throw new TaskTurnError(final.repair);
                task.ping("request_more");
                const isLightResearch = context.research && !write;
                const isProhibited = Boolean(final.prohibited || final.repair === "response contains material prohibited for publication" || final.code === "prohibited-content");
                const repairMessage = isLightResearch
                  ? (isProhibited
                      ? "Удали запрещённый к публикации материал и дай полный ответ с источниками и датами."
                      : "Дай полный ответ с источниками и датами.")
                  : "Correct the previous reply. " + final.repair + ". " +
                    (write ? fileRepairInstruction(context, candidate, final.plan)
                      : "Return the complete publishable final answer without tool calls or file envelopes.\n") + contract;
                budgets.repairRounds = (budgets.repairRounds ?? 0) + 1;
                persistJournal();
                recordExchange({ kind: "repair", text: repairMessage });
                candidate = await sendOnce(repairMessage);
              }
            }
            // PLUG-291: текстовая строка-указатель на скачанные файлы —
            // resource_link-чанки уже отправлены выше, здесь видимая
            // человеку сводка со ссылками file://.
            if (turnFiles.length) {
              const links = turnFiles
                .map((f) => `[${f.name || basename(f.path)}](${pathToFileURL(f.path).href})`)
                .join(" · ");
              upd({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `\n\nФайлы Gemini: ${links}` },
              });
            }
            return loop.lastRes ?? { text: loop.finalText };
          } finally {
            clearInterval(renew);
          }
        })();
        activeAttempt = attempt;

        // PLUG-371: дедлайн попытки следует за task.deadline — при переходе в
        // generation он растёт до потолка сессии, при выходе обратно сжимается
        // до фазового окна (task.onDeadlineChange из createTaskTurn).
        let attemptDeadlineIsCap = false;
        let resolveDeadline;
        const deadlineP = new Promise((res) => { resolveDeadline = res; });
        let deadlineTimer;
        const armAttemptDeadline = () => {
          clearTimeout(deadlineTimer);
          const limit = task ? task.deadline : initialTurnDeadline;
          attemptDeadlineIsCap = limit >= sessionCapAt;
          const rem = limit - nowMs();
          if (rem <= 0) {
            resolveDeadline("deadline");
            return;
          }
          deadlineTimer = setTimeout(() => resolveDeadline("deadline"), rem);
          deadlineTimer.unref?.();
        };
        if (task) task.onDeadlineChange = armAttemptDeadline;
        armAttemptDeadline();

        const outcome = await Promise.race([
          attempt.then(() => "done", () => "failed"),
          new Promise((res) => {
            s._cancelRes = () => {
              s._cancelRequested = true;
              res("cancelled");
            };
          }),
          deadlineP,
        ]);
        clearTimeout(deadlineTimer);
        if (task) task.onDeadlineChange = null;
        s._cancelRes = null;

        if (outcome === "cancelled") {
          abortCtrl.abort("cancelled");
          if (s.activeGen === gen) s.cancelled = true;
          if (STUDIO) {
            const stopped = await stopStudioAttempt(attempt, STUDIO_STOP_WAIT_MS);
            if (stopped.timedOut) clearStudioConversation(s, tj);
          } else {
            await Promise.race([attempt.catch(() => {}), sleep(15_000)]);
          }
          await releaseLease(backend.id);
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          return { cancelled: true };
        }
        if (outcome === "deadline") {
          abortCtrl.abort("deadline");
          const stopped = STUDIO ? await stopStudioAttempt(attempt, STUDIO_STOP_WAIT_MS) : null;
          if (stopped?.timedOut) clearStudioConversation(s, tj);
          const attemptErr = stopped ? stopped.error : await Promise.race([attempt.then(() => null, (e) => e), sleep(15_000)]);
          if (attemptErr && (attemptErr.cancelReason === "deadline" || attemptErr.code === "ARGON_CANCELLED") && attemptErr.stallEvidence) {
            recordStallEvidence(attemptErr.stallEvidence, activeSendNo);
          }
          const error = new Error(`turn exceeded ${attemptDeadlineIsCap ? `${SESSION_CAP_MS / 3600000}h session cap` : `${SEND_DEADLINE_MS / 60000}min deadline`}`);
          if (STUDIO) {
            error.code = "WEB_GEMINI_STREAM_TIMEOUT";
            error.stallEvidence = attemptErr?.stallEvidence;
            await settleBackend(backend.id, sessionId, 0, error.message, null);
          } else {
            await releaseLease(backend.id);
          }
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          throw error;
        }

        try {
          const r = await attempt;
          await releaseLease(backend.id);
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          return r;
        } catch (err) {
          if (err?.stallEvidence && err.stallEvidence.record?.branch !== "empty-answer") {
            recordStallEvidence(err.stallEvidence, activeSendNo);
          }
          const hadConversation = Boolean(s.convId);
          if (STUDIO && err?.code === "WEB_GEMINI_CONVERSATION_LOST") clearStudioConversation(s, tj);
          if (!task && hadConversation && err?.code === "WEB_GEMINI_CONVERSATION_LOST" && !chatRestarted && !s.cancelled) {
            // The tab is gone, usually because the idle browser was closed: carry the chat on in a new one.
            // The driver reports this before it submits anything, so no answer is cut in half.
            chatRestarted = true;
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            usedStudioBackends.delete(backend.id);
            restartChat("conversation-lost", backend.id);
            continue;
          }
          if (err instanceof NonAnswerError) {
            // inner-agent §6 r22/r28 «Реакция»: без запроса исправления, без
            // кулдауна и парковки; один повтор хода в новом чате с первым
            // сохранённым пакетом, повторный не-ответ — failed.
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            activeSendNo = null;
            if (write) recordFirstResponse({ outcome: "rejected", code: "refused" });
            const isStrictAuto = Boolean(orderRule?.strict && (!profile.account || profile.account === "auto"));
            const retried = (budgets?.refusalRetries ?? 0) >= 1;
            const pkg = !retried && tj ? journal.loadTurnPackage(STATE_DIR, tj.sessKey, tj.turn) : null;
            const restartNow = nowMs();
            const restartTurnDeadline = task.stage === "generation"
              ? Math.min(restartNow + SEND_DEADLINE_MS, sessionCapAt)
              : currentTurnDeadline();
            let canRestart = Boolean(pkg?.ok) && !s.cancelled && !task.signal.aborted && restartNow < restartTurnDeadline;
            let accountsLeftFalse = false;
            if (canRestart && isStrictAuto) {
              const nextExclude = STUDIO
                ? new Set([...usedStudioBackends, backend.id])
                : new Set([...excludedAccounts, backend.id]);
              const restartDeadline = busyWaitSetting !== null
                ? Math.min(restartNow + busyWaitSetting, restartTurnDeadline)
                : Math.min(restartNow + DEFAULT_WAIT_BUSY_MS, restartTurnDeadline);
              let hasSuitable = false;
              try {
                const nextPick = pickBackendFromState(
                  loadState(),
                  nextExclude,
                  `${process.pid}:${sessionId}`,
                  restartNow,
                  profile.model,
                  BACKENDS,
                  STATE_DIR,
                  SITE,
                  {
                    poolSettings: POOL_SETTINGS,
                    applyBusyWait: busyWaitSetting !== null,
                    waitDeadline: restartDeadline,
                    turnDeadline: restartTurnDeadline,
                    triedAny: true,
                  },
                );
                hasSuitable = Boolean(nextPick.backend || nextPick.busyUntil);
              } catch {}
              if (!hasSuitable) {
                canRestart = false;
                accountsLeftFalse = true;
              }
            }
            const nonAnswerRec = STUDIO ? null : findTurnEvidenceRecord(["non-answer"], currentAttempt, err.sendNo);
            const evidencePath = nonAnswerRec?.evidence ?? null;
            const selectionObj = STUDIO ? null : (err.selection ?? nonAnswerRec?.selection ?? null);
            slog("task:refused", {
              sessionId, kind: err.kind, match: err.match, chars: err.chars, generationMs: err.generationMs,
              rounds: err.rounds, retried: retried ? "yes" : "no", account: backend.id,
              evidence: evidencePath, selection: selectionObj,
              ...(accountsLeftFalse ? { accountsLeft: false } : {}),
            });
            if (!canRestart) {
              throw new TaskTurnError(formatNonAnswerReason(err.kind, {
                ...err,
                retried,
                evidence: evidencePath,
                accountsNoneLeft: accountsLeftFalse,
              }));
            }
            budgets.refusalRetries = (budgets.refusalRetries ?? 0) + 1;
            budgets.toolRounds = 0;
            budgets.repairRounds = 0;
            // §6 r23: повтор не списывает байты первой доставки второй раз. Если
            // пакет доставлен в прежнем процессе (восстановление), берётся размер
            // сохранённого пакета с обёрткой файлового ответа.
            const refund = packageCharge ?? (pkg.totalBytes + (write ? DELIVERY_PREFIX_BYTES : 0));
            budgets.contextBytes = Math.max(0, (budgets.contextBytes ?? 0) - refund);
            packageCharge = null;
            recordExchange({ kind: "restart", reason: err.kind, match: err.match });
            s.convId = null;
            s.backend = null;
            tj.turn.convId = null;
            tj.turn.backendId = null;
            persistJournal();
            resumedConv = false;
            convVerify = false;
            resumeFallbackDone = true;
            packed = { message: pkg.message, files: pkg.files, packageSha256: pkg.packageSha256, totalBytes: pkg.totalBytes };
            task.packageSha256 = pkg.packageSha256;
            if (isStrictAuto) {
              addExcludedAccount(backend.id);
              softExcludeId = null;
              sameAccountHint = null;
              refusalRestarted = true;
              slog("task:restart", { sessionId, reason: err.kind, match: err.match, excludedAccount: backend.id });
            } else {
              // Аккаунт не-ответа исключается, если в пуле есть другой свободный.
              let otherFree = false;
              try {
                const exclude = STUDIO ? new Set([...usedStudioBackends]) : backend.id;
                otherFree = Boolean(pickBackendFromState(
                  loadState(),
                  exclude,
                  `${process.pid}:${sessionId}`,
                  nowMs(),
                  profile.model,
                  BACKENDS,
                  STATE_DIR,
                  SITE,
                  { poolSettings: POOL_SETTINGS, triedAny: true },
                ).backend);
              } catch {}
              if (STUDIO) {
                if (!otherFree) {
                  usedStudioBackends.delete(backend.id);
                  sameAccountHint = backend.id;
                } else {
                  sameAccountHint = null;
                }
              } else {
                softExcludeId = otherFree ? backend.id : null;
                sameAccountHint = otherFree ? null : backend.id;
              }
              refusalRestarted = true;
              slog("task:restart", { sessionId, reason: err.kind, match: err.match, excludedAccount: otherFree ? backend.id : null });
            }
            task.ping("delivery");
            defaultWaitDeadline = Math.min(nowMs() + DEFAULT_WAIT_BUSY_MS, currentTurnDeadline());
            waitState = null;
            continue;
          }
          lastErr = err;
          lastErrAttempt = currentAttempt;
          lastErrSendNo = activeSendNo;
          const studioErrorText = STUDIO
            ? (context?.settings.maskResponse ?? webTools.maskForWeb)(err?.message ?? String(err))
            : null;
          slog("driver:error", {
            sessionId,
            account: backend.id,
            error: STUDIO ? studioErrorText.slice(0, 500)
              : task ? "task request failed" : (err?.message ? String(err.message).slice(0, 300) : String(err)),
            code: err && err.code,
            ...(err?.deliveryStep ? { deliveryStep: err.deliveryStep, deliveryError: webTools.maskForWeb(err.deliveryError ?? "") } : {}),
          });
          if (err && (err.code === "WEB_GEMINI_CANCELLED" || err.code === "ARGON_CANCELLED")) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            return { cancelled: true };
          }
          // inner-agent §7.5.3 / r28: the first message was not submitted, so the
          // same package may go to another free account, once per turn.
          const isStrictAutoDelivery = Boolean(orderRule?.strict && (!profile.account || profile.account === "auto"));
          const deliveryEligible = err?.code === "WEB_GEMINI_DELIVERY_FAILED" && !s.convId && !write &&
            (!profile.account || profile.account === "auto") && !deliveryRetried && !(budgets?.deliveryRetries ?? 0) &&
            !s.cancelled && !task?.signal.aborted;
          if (deliveryEligible) {
            const nextExclude = new Set([...excludedAccounts, backend.id]);
            const altFree = pickBackendFromState(
              loadState(),
              nextExclude,
              `${process.pid}:${sessionId}`,
              nowMs(),
              profile.model,
              BACKENDS,
              STATE_DIR,
              SITE,
              { poolSettings: POOL_SETTINGS, triedAny: true },
            ).backend;
            if (altFree) {
              await releaseLease(backend.id);
              activeBackendId = null;
              activeAbort = null;
              activeAttempt = null;
              activePromptSessionId = null;
              deliveryRetried = true;
              s.backend = null;
              if (isStrictAutoDelivery) {
                addExcludedAccount(backend.id);
                softExcludeId = null;
              } else {
                softExcludeId = backend.id;
              }
              if (task) {
                budgets.deliveryRetries = 1;
                budgets.contextBytes = Math.max(0, (budgets.contextBytes ?? 0) - (packageCharge ?? 0));
                packageCharge = null;
                persistJournal();
                task.ping("delivery");
              }
              slog(task ? "task:delivery-retry" : "chat:delivery-retry", {
                sessionId,
                account: backend.id,
                ...(err.deliveryStep ? { step: err.deliveryStep } : {}),
              });
              continue;
            }
          }
          // PLUG-281 / §7.6.2 / §7.5.3 r28: oversized prompt, delivery failure, or opt-in
          // model-not-selected check — release the lease, never probe/rotate/cool down.
          if (err instanceof TaskTurnError || (err && ["WEB_GEMINI_PROMPT_TOO_LARGE", "ARGON_PROMPT_TOO_LARGE", "WEB_GEMINI_DELIVERY_FAILED", "WEB_GEMINI_MODEL_NOT_SELECTED"].includes(err.code))) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            if (err?.code === "WEB_GEMINI_MODEL_NOT_SELECTED") throw err;
            if (task && !(err instanceof TaskTurnError)) {
              const accountsLeftFalse = Boolean(deliveryEligible && isStrictAutoDelivery);
              if (err?.code === "WEB_GEMINI_DELIVERY_FAILED") {
                slog("task:delivery-failed", {
                  sessionId,
                  account: backend.id,
                  step: err.deliveryStep ?? null,
                  retried: Boolean(deliveryRetried || (budgets?.deliveryRetries ?? 0)),
                  ...(accountsLeftFalse ? { accountsLeft: false } : {}),
                });
              }
              throw new TaskTurnError(
                accountsLeftFalse
                  ? "mandatory task context could not be delivered to the web model: accounts=none-left"
                  : "mandatory task context could not be delivered to the web model",
              );
            }
            throw err;
          }
          const hint = await (task ? Promise.race([probeAuthHint(backend), task.aborted.then(() => null)]) : probeAuthHint(backend));
          const cls = classifyFailure(err, hint);
          if (cls.category === "unknown-dialog") {
            const isPinned = Boolean(s.convId || streamedAny);
            const dialogText = STUDIO ? studioErrorText : err.dialogText || err.message || "";
            const isWave = checkDialogWave(dialogText, backend.id);
            if (isWave) {
              cls.untilMs = 0;
              cls.parkedReason = null;
            }
            if (isPinned) {
              cls.untilMs = 0;
              cls.parkedReason = null;
              cls.rotatable = false;
              const text120 = String(dialogText).slice(0, 120);
              const next = new Error("unknown dialog: " + text120);
              next.code = "WEB_GEMINI_UNKNOWN_DIALOG";
              next.stallEvidence = err.stallEvidence;
              next.dialogText = err.dialogText || text120;
              err = next;
            }
          }
          const studioError = STUDIO && err?.name === "AiStudioError";
          const lockedModel = cls.lockedModel ?? (studioError && cls.category === "model-locked" ? profile.model : null);
          // r38: модели нет в выборе — кулдаун модели на аккаунте, не парковка.
          const modelCooldown = cls.category === "model-missing"
            ? { model: cls.cooledModel ?? profile.model, untilMs: nowMs() + (cls.modelCooldownMs ?? MODEL_COOLDOWN_MS) }
            : null;
          let cooled;
          if (studioError && cls.category === "request-unsupported") {
            await releaseLease(backend.id);
          } else {
            cooled = await settleBackend(backend.id, sessionId, cls.untilMs,
              STUDIO ? studioErrorText : task ? "task request failed" : hint || err.message,
              cls.parkedReason, lockedModel, LEDGER_FILE, LOCK_FILE, SITE, modelCooldown);
          }
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          attempts += 1;
          if (STUDIO && cls.category === "model-missing") {
            modelMisses += 1;
            // The wait for a busy account starts after the accounts without the model, not before them.
            defaultWaitDeadline = Math.min(nowMs() + DEFAULT_WAIT_BUSY_MS, currentTurnDeadline());
            waitState = null;
          }

          if (!task && s.convId && !chatRestarted && !streamedAny && cls.rotatable &&
              cls.category !== "site-unavailable" && // an overloaded site refuses every account
              profile.account === "auto" && attempts < maxAttempts && cooled !== "breaker") {
            softExcludeId = backend.id;
            restartChat(cls.category, backend.id);
            continue;
          }

          if (STUDIO) {
            const canRotate = cls.rotatable && !studioAlternate && !studioEmptyNewChatStarted && !s.convId && !streamedAny &&
              err?.code !== "WEB_GEMINI_CONVERSATION_LOST" && profile.account === "auto" &&
              attempts - modelMisses < maxAttempts && cooled !== "breaker";
            if (!canRotate) throw err;
            studioAlternate = cls.category === "site-unavailable";
            s.backend = null;
            continue;
          }

          const isStalled = Boolean(
            err && (err.code === "WEB_GEMINI_STALLED" || err.code === "ARGON_STALLED" || /generation stalled|stalled generation/i.test(err.message || ""))
          );

          // PLUG-371: один авторетрай в рамках хода при stalled, если остаётся >25% бюджета SEND_DEADLINE.
          // При s.convId ретрай запрещён — рестарт tool-loop ушёл бы в чужой начатый разговор.
          const remainingPhaseBudget = (turnStarted + SEND_DEADLINE_MS) - nowMs();
          const hasStallBudget = remainingPhaseBudget > 0.25 * SEND_DEADLINE_MS;
          const canStallRetry = isStalled && stallRetries < 1 && hasStallBudget && !streamedAny && !s.convId && cooled !== "breaker";

          const canRotate =
            (canStallRetry || (
              !isStalled &&
              profile.account === "auto" &&
              attempts < maxAttempts &&
              cls.rotatable &&
              !s.convId
            )) &&
            !streamedAny &&
            cooled !== "breaker";

          if (isStalled) {
            if (canStallRetry) {
              stallRetries += 1;
              softExcludeId = backend.id;
              slog("task:stall-retry", { sessionId, attempt: attempts, remainingBudget: remainingPhaseBudget });
            } else {
              if (hint) err.authHint = hint;
              throw err;
            }
          } else if (!canRotate) {
            if (hint) err.authHint = hint;
            throw err;
          }
          s.backend = null;
        }
      }
      throw lastErr;
    });
    let result = task
      ? await Promise.race([queued, task.aborted.then((value) => inQueue ? value : queued)])
      : await queued;

    if (!isExiting) {
      const isCancelled = Boolean(result && (result.cancelled || result.stopReason === "cancelled"));
      if (task) {
        if (task.signal.reason === "deadline exceeded") throw new TaskTurnError("deadline exceeded");
        if (isCancelled || task.signal.aborted) await task.finish("failed", "cancelled");
        else {
          if (result.envelope) {
            try {
              task.applying = writer.apply({
                head: context.writeHead, envelope: result.envelope, allowedPaths: write.allowedPaths,
                issuedBases: new Map(write.bases), owner: { sessKey: tj.sessKey, turnNo: tj.turn.turnNo },
                signal: task.signal, progress: (stage) => task.ping(stage),
                checkpoint: (owner, receipt) => {
                  journal.checkpointWrite(STATE_DIR, owner, receipt);
                  if (receipt) tj.turn.commit = receipt;
                  else delete tj.turn.commit;
                },
              });
              const sha = await task.applying;
              result = { text: writeResult(context.writeHead.branch, sha) };
            } catch (error) {
              if (task.signal.reason === "cancelled" && !error.message?.startsWith("recovery_required:")) {
                await task.finish("failed", "cancelled");
                out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
                return;
              }
              throw new TaskTurnError(context.settings.mask(error.code ? "file transaction failed" : error.message ?? String(error)));
            } finally {
              task.applying = null;
            }
          }
          await task.finish("passed", "", result.text);
          upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.text } });
        }
      }
      if (!task && !isCancelled) rememberMessage(s, { role: "assistant", text: String(result?.text ?? result ?? "") });
      out({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: isCancelled || (task?.signal.aborted && !tj?.turn.commit) ? "cancelled" : "end_turn",
          ...(turnFiles.length
            ? {
                attachments: turnFiles.map((f) => ({
                  type: "resource_link",
                  uri: pathToFileURL(f.path).href,
                  name: f.name || basename(f.path),
                  ...(f.mimeType ? { mimeType: f.mimeType } : {}),
                })),
              }
            : {}),
        },
      });
    }
    if (s.activeGen === gen) s.activeGen = null;
  } catch (err) {
    if (s.activeGen === gen) s.activeGen = null;
    if (!isExiting) {
      // PLUG-281: caller-side refusal — report verbatim, no driver framing.
      if (task) {
        const isModelNotSelected = err?.code === "WEB_GEMINI_MODEL_NOT_SELECTED";
        const isStalled = Boolean(
          err && (err.code === "WEB_GEMINI_STALLED" || err.code === "ARGON_STALLED" || /generation stalled|stalled generation/i.test(err.message || ""))
        );
        const isDialogError = Boolean(
          err && (err.code === "WEB_GEMINI_UNKNOWN_DIALOG" || err.code === "ARGON_UNKNOWN_DIALOG" || err.code === "WEB_GEMINI_DIALOG_UNCLOSED" || /unknown dialog/i.test(err.message || ""))
        );
        const isStreamTimeout = Boolean(
          err && (err.code === "WEB_GEMINI_STREAM_TIMEOUT" || err.code === "ARGON_STREAM_TIMEOUT" || /stream timeout|stream_timeout/i.test(err.message || ""))
        );
        const isNoStart = Boolean(
          err && /generation did not start within 120s/i.test(err.message || "")
        );
        const isSiteError = err?.code === "WEB_GEMINI_SITE_ERROR";
        const isDeadline = task.signal.reason === "deadline exceeded" || err?.cancelReason === "deadline" || /turn exceeded.*deadline|turn exceeded.*cap/i.test(err?.message || "");

        let stallRecord = null;
        if (STUDIO) {
          if (err?.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER") {
            const lastEmpty = Array.isArray(tj?.turn?.emptyAnswers) ? tj.turn.emptyAnswers.at(-1) : null;
            stallRecord = lastEmpty?.evidence ? { evidence: lastEmpty.evidence } : null;
          } else {
            stallRecord = findTurnEvidenceRecord(null, currentAttempt, activeSendNo);
          }
        } else {
          let expectedBranches = null;
          if (isModelNotSelected) {
            expectedBranches = ["selection"];
          } else if (isStalled) {
            expectedBranches = ["target-found", "target-lost"];
          } else if (isStreamTimeout) {
            expectedBranches = ["cap"];
          } else if (isNoStart) {
            expectedBranches = ["no-start"];
          } else if (isSiteError) {
            expectedBranches = ["site-error"];
          } else if (isDialogError) {
            expectedBranches = ["dialog"];
          } else if (isDeadline) {
            expectedBranches = ["deadline"];
          }
          if (expectedBranches) {
            stallRecord = findTurnEvidenceRecord(expectedBranches, currentAttempt, activeSendNo);
          }
        }

        const maskFn = (task && context?.settings?.maskResponse) ? context.settings.maskResponse : webTools.maskForWeb;
        let reason;
        let driverCode;
        if (STUDIO) {
          driverCode = task.signal.reason === "deadline exceeded" || err?.cancelReason === "deadline"
            ? "WEB_GEMINI_STREAM_TIMEOUT" : err?.serverRefusal ? undefined : err?.code;
          reason = (!driverCode && studioRefusalReason(err)) || (err instanceof TaskTurnError && !driverCode ? err.message
            : studioOutcomeReason(driverCode === err?.code ? err : { code: driverCode }, stallRecord, studioStats));
        } else if (err?.message?.startsWith("recovery_required:")) {
          reason = err.message;
        } else if (isModelNotSelected) {
          reason = formatModelNotSelectedReason(profile?.model ?? s.model, stallRecord, err?.selection ?? null, maskFn);
        } else if (isStalled) {
          const branch = stallRecord?.branch ?? "target-lost";
          reason = formatStallOutcomeReason(branch, stallRecord, maskFn);
        } else if (isStreamTimeout) {
          reason = formatStallOutcomeReason("cap", stallRecord, maskFn);
        } else if (isNoStart) {
          reason = formatStallOutcomeReason("no-start", stallRecord, maskFn);
        } else if (isSiteError) {
          reason = formatStallOutcomeReason("site-error", stallRecord, maskFn);
        } else if (isDialogError) {
          reason = formatStallOutcomeReason("dialog", stallRecord, maskFn);
        } else if (isDeadline) {
          if (stallRecord || task.stage === "generation") {
            reason = formatStallOutcomeReason("deadline", stallRecord, maskFn);
          } else {
            reason = "deadline exceeded";
          }
        } else if (err?.serverRefusal && formatAccountUnavailableReason(err)) {
          reason = formatAccountUnavailableReason(err);
        } else {
          reason = err instanceof TaskTurnError ? err.message : "web model request failed at " + task.stage;
        }
        if (tj && reason.startsWith("recovery_required:")) tj.turn.recoveryRequired = true;
        await task.finish("failed", reason);
        turnError(id, "failed", reason, task.stage, driverCode);
      } else if (STUDIO) {
        const studioEv = err?.code === "WEB_GEMINI_AISTUDIO_EMPTY_ANSWER"
          ? (err.emptyEvidence || err.stallEvidence)
          : err.stallEvidence;
        const reason = studioRefusalReason(err) ||
          studioOutcomeReason(err, studioEv && { ...studioEv.record, evidence: studioEv.path }, studioStats);
        const detail = webTools.maskForWeb(err.message ?? "");
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: detail ? reason + "\n" + detail : reason,
          data: { outcome: "failed", reason, stage: "generation", ...(err.code && !err.serverRefusal ? { driverCode: err.code } : {}) } } });
      } else if (err?.serverRefusal && (err.accountUnavailable?.accounts === "none-allowed" || err.accountUnavailable?.accounts === "pool-unreadable")) {
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: formatAccountUnavailableReason(err) } });
      } else if (err && (err.code === "WEB_GEMINI_PROMPT_TOO_LARGE" || err.code === "ARGON_PROMPT_TOO_LARGE" || err.code === "WEB_GEMINI_MODEL_NOT_SELECTED")) {
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: err.message } });
      } else {
        const hint = FAKE ? null : (err.authHint ?? (s.backend ? await probeAuthHint(s.backend) : null));
        const msg = hint ? `${hint}\n\n(driver error: ${err.message})` : `Gemini web driver error: ${err.message}`;
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: msg } });
      }
    }
  } finally {
    if (task && s.activeTask === task) s.activeTask = null;
  }
}

// AI Studio §8 / provider-argon §3.5.4: отказ сервера до драйвера (закреплённый
// или явно выбранный аккаунт недоступен, занятые кандидаты, none-allowed /
// pool-unreadable, прочий отказ выбора аккаунта) — свои строки исхода, без
// driverCode. Для остальных ошибок — null.
export function studioRefusalReason(err) {
  if (!err?.serverRefusal) return null;
  return formatAccountUnavailableReason(err) || "provider error: evidence=none";
}

/* ---------- shutdown handlers ---------- */
let isExiting = false;
async function cleanShutdown() {
  if (isExiting) return;
  isExiting = true;
  clearInterval(ppidWatch);
  // Reserve time for the CDP close and lease release within the shutdown cap.
  const exitTimer = STUDIO ? setTimeout(() => process.exit(0), 30_000) : null;
  try {
    const tasks = [...new Set([...sessions.values()].map((session) => session.activeTask).filter(Boolean))];
    for (const task of tasks) task.stop("cancelled");
    if (activeAbort) {
      activeAbort.abort("cancelled");
    }
    const pending = [activeAttempt, ...tasks.map((task) => task.applying)].filter(Boolean);
    if (STUDIO && activeAttempt) {
      const session = sessions.get(activePromptSessionId);
      const stopped = await stopStudioAttempt(activeAttempt, Math.min(STUDIO_STOP_WAIT_MS, 27_000));
      if (stopped.timedOut && session) clearStudioConversation(session, session.activeTask?.journal);
    } else if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        sleep(12_000),
      ]);
    }
    if (activeBackendId) {
      await releaseLease(activeBackendId);
      activeBackendId = null;
    }
    await cleanupOwnBrowserGroups();
  } catch {}
  clearTimeout(exitTimer);
  process.exit(0);
}

/* ---------- JSON-RPC request dispatcher ---------- */
async function sendSession(id, sessionId, session) {
  if (BB_THREAD_ARG) {
    session.thread ??= await taskThread(BB_THREAD_ID).catch(() => null);
  }
  out({
    jsonrpc: "2.0",
    id,
    result: {
      sessionId,
      models: {
        availableModels: MODELS.map((m) => ({ modelId: m.value, name: m.name })),
        currentModelId: session.model,
      },
      configOptions: configOptionsFor(session, BACKENDS, loadState()),
      modes: {
        availableModes: [
          { id: "read-only", name: "Read only" },
          ...(canWrite(session) ? [{ id: "write", name: "Write files and commit" }] : []),
        ],
        currentModeId: sessionMode(session),
      },
    },
  });
}

/* ---------- §7.2/§7.3: постоянный журнал хода и продолжение ---------- */

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function normalizeInput(value) {
  if (Array.isArray(value)) return value.map(normalizeInput);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeInput(value[key])]));
  }
  return value;
}

const taskInputSha256 = (inputBlocksSha256, materials, mask = (t) => t) => {
  const mandatory = [];
  const includedOptional = [];
  for (const m of materials || []) {
    const textHash = m.maskedSha256 ?? sha256(mask(m.text));
    if (m.required !== false) {
      mandatory.push({
        source: m.source,
        idOrPath: m.source === "orchestrator-data" ? (m.resolvedPath ?? m.at ?? m.name) : (m.id ?? m.name ?? m.at),
        sha256: textHash,
      });
    } else {
      includedOptional.push({
        id: m.id,
        sha256: textHash,
      });
    }
  }
  const omittedOptional = (materials?.omittedOptional || []).map((o) => ({
    id: o.id,
    reason: o.reason,
  }));
  return sha256(JSON.stringify([
    inputBlocksSha256,
    mandatory,
    includedOptional,
    omittedOptional,
  ]));
};

const taskMandatorySha256 = (inputBlocksSha256, materials, mask = (t) => t) => {
  const mandatory = [];
  for (const m of materials || []) {
    const textHash = m.maskedSha256 ?? sha256(mask(m.text));
    if (m.required !== false) {
      mandatory.push({
        source: m.source,
        idOrPath: m.source === "orchestrator-data" ? (m.resolvedPath ?? m.at ?? m.name) : (m.id ?? m.name ?? m.at),
        sha256: textHash,
      });
    }
  }
  return sha256(JSON.stringify([
    inputBlocksSha256,
    mandatory,
  ]));
};

function taskAttachmentOptions(session, task) {
  return {
    studio: STUDIO,
    signal: task.signal,
    maxUploadBytes: argonMaxUploadBytes(),
    maxUploadCount: argonMaxUploadCount(),
    validateUploads: (blocks, opts) => collectUploadFiles(blocks, session, { limitCount: false, ...opts }),
    spillDir: UPLOADS_DIR,
    ownedFiles: task.ownedFiles,
  };
}

// Запись сессии просрочена по state.retentionMs её проекта (§9): продолжать
// по ней нельзя — молчаливая выдача новой пустой сессии запрещена.
function sessionRecordExpired(record) {
  return Date.now() - (record?.updatedAt || 0) > loadSettingsRetention(record?.projectId) &&
    !journal.unfinishedTurns(STATE_DIR, journal.sessionKey(record.sessionId)).some((turn) => turn.record?.write);
}

// inner-agent §7.3 r23: запись старше state.retentionMs, которую держит только
// state.failedRetentionMs (в сессии есть ход failed, §7.4.7), хранится лишь для
// разбора — она не ищется для session/new и пути записи, не блокирует и не
// продолжается; новая задача в том же треде и каталоге начинается с чистой сессии.
function sessionForensicOnly(entry) {
  if (!entry?.record || entry.corrupt || !sessionRecordExpired(entry.record)) return false;
  try {
    return journal.listTurns(STATE_DIR, entry.key).some((turn) => turn.record?.outcome === "failed");
  } catch {
    return false;
  }
}

function taskSessionsForWorktree(fingerprint) {
  if (!fingerprint) return [];
  return journal.listSessionRecords(STATE_DIR).filter((entry) =>
    entry.record?.version === journal.JOURNAL_VERSION &&
    entry.record.threadId === BB_THREAD_ID && journal.fingerprintEqual(entry.record.fingerprint, fingerprint) &&
    !sessionForensicOnly(entry));
}

function loadSettingsRetention(projectId, field = "stateRetentionMs") {
  try {
    return loadSettings(STATE_DIR, projectId)[field];
  } catch {
    return field === "failedRetentionMs" ? 604_800_000 : 86_400_000;
  }
}

// Разговор можно восстановить только на прежнем backend: запись должна
// указывать живой аккаунт пула вне cooldown. Смена backend — повторная
// доставка пакета в новый чат (§7.3), а не продолжение convId.
function convBackendUsable(backendId, site = SITE) {
  const b = BACKENDS.find((x) => x.id === backendId);
  if (!b) return false;
  try {
    const state = loadState();
    return (siteHealth(accEntry(state, b.id), site)?.cooldownUntilMs ?? 0) <= nowMs();
  } catch {
    return false;
  }
}

// План хода до внешней работы: запись сессии, монотонный номер хода, точный
// повтор/«продолжай» незавершённого хода либо новая запись. Возвращает
// { kind: "fresh"|"resume" } либо { errorOutcome, reason }.
const writeResult = (branch, sha) => "Branch: " + branch + "\nCommit: " + sha;

function fileRepairInstruction(context, candidate, plan) {
  const capture = candidate?.fileResponse;
  const channels = [capture?.rpc, capture?.dom].map((channel) =>
    typeof channel?.text === "string" ? Buffer.byteLength(channel.text) + " bytes" : "unavailable");
  const files = plan?.files.map(({ path, operation, baseSha256 }) => ({ path, operation, baseSha256 }));
  const summary = context.settings.mask(JSON.stringify({ history: channels[0], dom: channels[1], ...(files ? { files } : {}) }));
  return "Return the entire file envelope: the BBG-<nonce>-ENVELOPE line, the one-line META JSON, raw file content " +
    "between the FILE-NN-BEGIN and FILE-NN-END marker lines without escaping, and BBG-<nonce>-CLOSE, all inside a " +
    "single Markdown fence. Previous response summary " + summary + "\n";
}

async function planTaskTurn({ session, sessionId, blocks, text, prepare, task, stateDir = STATE_DIR }) {
  const inputSha256 = sha256(JSON.stringify(normalizeInput(blocks)));
  const isContinue = blocks.every((block) => block.type === "text") && journal.isContinueText(text);
  const saved = session.journal ?? journal.findSessionRecord(stateDir, sessionId);
  // PLUG-384: флаг research живёт в записи сессии — следующий ход видит
  // его в prepareTask и после рестарта провайдера, без маркера в тексте.
  if (saved) session.journal = saved;
  const last = saved ? journal.listTurns(stateDir, saved.key).at(-1) : null;
  if (last?.corrupt || (last && last.record.version !== journal.JOURNAL_VERSION)) {
    return { errorOutcome: "failed", reason: "recovery: saved turn journal is corrupt or has an unsupported version" };
  }
  const committed = last?.record.commit ? last.record : null;
  const unfinished = last && !last.record.outcome && !committed ? last.record : null;
  const retryable = unfinished ?? (last?.record.outcome === "failed" && last.record.packageSha256 ? last.record : null);
  if (isContinue && !retryable && !committed) {
    return { errorOutcome: "not_started", reason: "a bare continue has no saved task package to resume" };
  }
  const exactCandidate = retryable?.mode === "write" ? retryable : unfinished;
  const sameBlocks = exactCandidate?.inputBlocksSha256 === inputSha256;
  const replay = committed && (isContinue || committed.inputBlocksSha256 === inputSha256) ? committed : null;
  const candidate = replay ?? (isContinue ? retryable : sameBlocks ? exactCandidate : null);
  if (STUDIO && candidate?.mode === "write") {
    return { errorOutcome: "not_started", reason: WRITE_REFUSED };
  }
  let context = await prepare(candidate);
  if (context && !Array.isArray(context.attachmentOmissions)) {
    context.attachmentOmissions = [];
  }
  let materials;
  if (candidate) {
    let fingerprint = inputSha256;
    let exact = false;
    if (!isContinue && candidate.taskSha256) {
      materials = await collectTaskAttachments(context, blocks, taskAttachmentOptions(session, task));
      fingerprint = taskInputSha256(inputSha256, materials, context.settings.mask);
      if (candidate.commit) {
        const currentMandatory = taskMandatorySha256(inputSha256, materials, context.settings.mask);
        const candidateMandatory = candidate.mandatorySha256 ?? candidate.taskSha256;
        exact = fingerprint === candidate.taskSha256 || currentMandatory === candidateMandatory;
      } else {
        exact = fingerprint === candidate.taskSha256;
      }
    }
    if (isContinue || exact || !candidate.taskSha256) {
      if (replay) return { kind: "committed", sessKey: saved.key, turn: replay, context };
      if (candidate.mode === "write" && task.mode !== "write") {
        return { errorOutcome: "not_started", reason: "accept-edits is required to resume the saved file task" };
      }
      const pkg = journal.loadTurnPackage(stateDir, saved.key, candidate);
      if (!pkg.ok) {
        journal.completeTurn(stateDir, saved.key, candidate, { outcome: "failed", reason: "recovery: " + pkg.reason });
        return { errorOutcome: "failed", reason: "recovery: " + pkg.reason };
      }
      journal.addAttempt(stateDir, saved.key, candidate, fingerprint);
      session.journal = saved;
      return { kind: "resume", sessKey: saved.key, turn: candidate, pkg, exact, context };
    }
    context = await prepare();
    if (context && !Array.isArray(context.attachmentOmissions)) {
      context.attachmentOmissions = [];
    }
    if (context.pin?.sha !== candidate.pin?.sha) materials = undefined;
  }
  if (unfinished && !unfinished.inputBlocksSha256 && unfinished.taskSha256 === sha256(text)) {
    return { errorOutcome: "not_started", reason: "recovery: legacy task input fingerprint is incomplete; send a bare continue to resume" };
  }
  if (unfinished) {
    journal.completeTurn(stateDir, saved.key, unfinished, { outcome: "failed", reason: "superseded by a new task input" });
    session.convId = null;
    session.backend = null;
  }
  let entry = saved;
  if (!entry) {
    entry = journal.createSessionRecord(stateDir, {
      sessionId,
      threadId: session.thread.thread.id,
      projectId: session.thread.thread.projectId,
      fingerprint: await journal.worktreeFingerprint(context.cwd),
      accessCeiling: canWrite(session) ? "write" : "read-only",
      accessMode: task.mode,
      roots: session.roots,
      model: session.model,
      thinking: session.thinking,
      account: session.account,
      site: SITE,
      ...(STUDIO ? { aistudioFiles: session.aistudioFiles ?? DEFAULT_STUDIO_FILES } : {}),
      research: context.research,
    });
  }
  session.journal = entry;
  const head = context.writeHead ?? await journal.headOf(context.root ?? context.cwd, task.signal);
  task.signal.throwIfAborted();
  const turn = journal.createTurn(stateDir, entry, {
    inputSha256,
    previousTurnNo: last?.turnNo,
    mode: task.mode,
    site: SITE,
    profile: { model: session.model, thinking: session.thinking, account: session.account },
    deadlineAt: task.deadline,
    budgetLimits: {
      maxTotalBytes: context.settings.maxTotalBytes,
      maxToolRounds: webTools.MAX_TOOL_ROUNDS,
      maxRepairRounds: context.settings.maxRepairRounds,
    },
    head,
    pin: context.pin,
    expected: context.write ? "files" : context.verdict ? "verdict" : "text",
    verdict: journal.serializeVerdict(context.verdict),
    write: context.write,
  });
  return { kind: "fresh", sessKey: entry.key, turn, context, materials };
}

async function runBoundPrompt(msg, session) {
  if (session.activeTask) {
    turnError(msg.id, "not_started", "session already has an active task turn");
    return;
  }
  const { sessionId, prompt } = msg.params;
  const task = createTaskTurn(sessionId);
  session.activeTask = task;
  let writer;
  try {
    task.signal.throwIfAborted();
    let thread = session.thread;
    if (!thread && BB_THREAD_ARG) {
      thread = session.thread = await taskThread(BB_THREAD_ID, task.signal).catch(() => null);
    }
    if (!thread) throw new TaskTurnError("could not verify trusted BB thread metadata");
    if (WRITE_LAUNCH && !canWrite(session)) throw new TaskTurnError(WRITE_REFUSED);
    task.mode = sessionMode(session);
    if (!Array.isArray(prompt)) throw new TaskTurnError("prompt must be an array of blocks");
    const system = isBbSystemInstructionsBlock(prompt[0]) ? prompt[0].text : null;
    const blocks = prompt.filter((block) => block && !isBbSystemInstructionsBlock(block));
    const text = blocks.filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("\n");
    if (STUDIO) {
      let writeRequested = SESSION_ACCESS === "write";
      if (!writeRequested) {
        try { writeRequested = Boolean(resultPaths(text)); }
        catch { writeRequested = true; }
      }
      if (writeRequested) throw new TaskTurnError(WRITE_REFUSED);
      if ((session.aistudioFiles ?? DEFAULT_STUDIO_FILES) === "upload") {
        throw new TaskTurnError("AI Studio task turns do not upload files");
      }
    }
    if (!STUDIO && (task.mode === "write" || session.journal?.record.accessCeiling === "write")) {
      writer = new WorktreeWriter(realpathSync(session.cwd), STATE_DIR, thread.environment);
      await writer.lock(task.signal);
      // A transport may have opened before the previous writer created its
      // session record. Resolve the same owner again while holding the lock.
      const matches = taskSessionsForWorktree(writer.fingerprint);
      if (matches.length > 1) throw new TaskTurnError("ambiguous saved session records for this thread and directory");
      if (matches.length === 1) {
        const [entry] = matches;
        if (entry.record.projectId !== thread.thread.projectId || sessionRecordExpired(entry.record)) {
          throw new TaskTurnError("saved worktree session is expired or belongs to a different project");
        }
        journal.addSessionAlias(STATE_DIR, entry, sessionId);
        if (!session.journal && !session.mode && entry.record.accessMode !== "write") {
          task.mode = session.mode = "read-only";
        }
        session.journal = entry;
      }
      task.ping("restore");
      try {
        await writer.recover((owner, receipt) => journal.checkpointWrite(STATE_DIR, owner, receipt));
      } catch (cause) {
        const error = new TaskTurnError(cause.message);
        error.outcome = "failed";
        throw error;
      }
      task.ping("preflight");
    }
    const prepare = async (savedTurn) => {
      const context = await prepareTask({
        text, system, session, thread, stateDir: STATE_DIR, signal: task.signal,
        onSettings: (settings) => task.heartbeat(settings.progressIntervalMs), savedTurn,
        onRangeFallback: (reason) => slog("task:review-range-fallback", { sessionId, reason }),
        ...(STUDIO ? { maxTotalBytes: studioTaskBudget() } : {}),
      });
      if (STUDIO && context.research) throw new TaskTurnError("AI Studio provider does not support research tasks");
      if (context && !Array.isArray(context.attachmentOmissions)) {
        context.attachmentOmissions = [];
      }
      if ((savedTurn?.mode ?? task.mode) !== "write" || savedTurn?.commit || task.mode !== "write") return context;
      const writeHead = await writer.prepare();
      if (savedTurn && (savedTurn.head?.sha !== writeHead.sha || savedTurn.head?.branch !== writeHead.branch)) {
        throw new TaskTurnError("saved file task has a different base commit");
      }
      const write = savedTurn?.write ?? { nonce: randomBytes(16).toString("hex"), allowedPaths: resultPaths(text), bases: [] };
      if (write.allowedPaths?.some((path) => context.settings.mask(path) !== path)) {
        throw new TaskTurnError("result files section contains a protected path");
      }
      return { ...context, verdict: null, write, writeHead, writer };
    };
    // §7.2: номер хода и запись журнала выделяются до внешней работы;
    // точный повтор/«продолжай» незавершённого хода продолжает его по §7.3.
    const plan = await planTaskTurn({ session, sessionId, blocks, text, prepare, task });
    if (plan.errorOutcome) {
      const planError = new TaskTurnError(plan.reason);
      planError.outcome = plan.errorOutcome;
      throw planError;
    }
    task.journal = { sessKey: plan.sessKey, turn: plan.turn, entry: session.journal };
    const { context, turn } = plan;
    task.mode = context.write ? "write" : "read-only";
    if (plan.kind === "committed") {
      task.ping("verify");
      try {
        if (!writer) throw new Error("saved worktree identity is unavailable");
        await writer.verifyCommit(turn.commit, turn.commit.sha);
      } catch (error) {
        task.journal = null;
        const failure = new TaskTurnError("recovery_required: " + error.message);
        failure.outcome = "failed";
        throw failure;
      }
      const answer = writeResult(turn.commit.head.branch, turn.commit.sha);
      await task.finish("passed", "", answer);
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer },
      } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (!context.write) writer?.close();
    task.pinnedSha = context.pin?.sha ?? null;
    if (context.pin) slog("task:pinned-sha", { sessionId, sha: context.pin.sha, base: context.pin.base });
    if (plan.kind === "resume") {
      // Earlier journal records have the starting timestamp and bytes spent,
      // before deadline and limit snapshots were added.
      task.setDeadline(turn.deadlineAt ?? turn.createdAt + SEND_DEADLINE_MS);
      // convId восстанавливается только на прежнем backend вне cooldown;
      // иначе ход получает повторную доставку сохранённого пакета в новый чат.
      const useConv = Boolean(journal.conversationForSite(turn, SITE)) && convBackendUsable(turn.backendId, SITE);
      const isLightResearch = context.research && !context.write;
      task.resume = {
        convId: useConv ? turn.convId : null, pkg: plan.pkg, exact: plan.exact,
        instruction: plan.exact
          ? (isLightResearch ? "Продолжай выполнение задачи." : "Continue the original task from the saved package.")
          : (isLightResearch ? context.settings.maskResearch(filterServiceLines(text), context.key) : context.settings.mask(text)),
      };
      session.convId = task.resume.convId;
      session.backend = useConv ? BACKENDS.find((b) => b.id === turn.backendId) : null;
      slog("task:resume", { sessionId, turnNo: plan.turn.turnNo, attempt: plan.turn.attempts?.at(-1)?.n, convId: useConv ? plan.turn.convId : null });
    }
    if (nowMs() >= task.deadline) task.stop("deadline exceeded");
    task.signal.throwIfAborted();
    await runPrompt(msg.id, sessionId, text, { task, context, blocks, materials: plan.materials });
  } catch (error) {
    const outcome = error.outcome ?? (task.journal ? "failed" : "not_started");
    if (STUDIO && error.name === "TaskBudgetError" && !task.signal.aborted) {
      slog("task:collect-error", { sessionId, reason: webTools.maskForWeb(error.message), bytes: error.bytes, limit: error.limit });
      const code = "WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE";
      const reason = studioOutcomeReason({ code, bytes: error.bytes, limit: error.limit });
      await task.finish("failed", reason);
      turnError(msg.id, "failed", reason, "collect", code);
    } else {
      const reason = task.signal.reason ?? (error.code ? "invalid task input or working directory" : error.message);
      await task.finish(outcome, reason);
      turnError(msg.id, outcome, reason);
    }
  } finally {
    writer?.close();
    if (session.activeTask === task) session.activeTask = null;
  }
}

// Восстановление сессии из записи журнала в живую сессию (§7.2/§7.3).
// Проверки: версия записи, владелец (BB thread), отпечаток каталога
// (session cwd или roots), потолок прав, срок хранения. При отказе —
// not_started с причиной; пустой чат никогда не создаётся.
function restoreSessionFromRecord(requestedId, entry, cwd) {
  const s = sessions.get(entry.record.sessionId) ?? {
    id: requestedId,
    cwd: cwd || null,
    roots: Array.isArray(entry.record.roots) ? entry.record.roots : [],
    model: resolveModelId(entry.record.model) ?? "neon",
    thinking: entry.record.thinking ?? "medium",
    convId: journal.conversationForSite(entry.record, SITE),
    account: entry.record.account ?? "auto",
    ...(STUDIO ? { aistudioFiles: entry.record.aistudioFiles ?? DEFAULT_STUDIO_FILES } : {}),
    backend: (entry.record.site ?? "gemini") === SITE ? BACKENDS.find((b) => b.id === entry.record.backendId) ?? null : null,
    geminiTurnCount: entry.record.geminiTurnCount ?? (entry.record.lastTurnNo ?? 0),
    journal: entry,
    mode: WRITE_LAUNCH && entry.record.accessMode === "write" ? "write" : "read-only",
  };
  journal.addSessionAlias(STATE_DIR, s.journal ?? entry, requestedId);
  sessions.set(requestedId, s);
  sessions.set(entry.record.sessionId, s);
  for (const alias of entry.record.aliases ?? []) sessions.set(alias, s);
  return s;
}

// Проверка записи сессии против запроса session/load (§9): владелец, каталог,
// потолок прав, срок хранения. null — запись пригодна; строка — причина отказа.
async function validateSessionRecord(entry, cwd) {
  const record = entry.record;
  if (!record || record.version !== journal.JOURNAL_VERSION) {
    return "saved session record is corrupt or has an unsupported version";
  }
  if (!BB_THREAD_ID || !record.threadId) {
    return "saved session owner thread could not be verified";
  }
  if (record.threadId !== BB_THREAD_ID) {
    return "saved session belongs to a different owner thread";
  }
  const thread = await taskThread(BB_THREAD_ID).catch(() => null);
  if (!thread || (record.projectId && thread.thread.projectId !== record.projectId)) {
    return "saved session owner thread could not be verified";
  }
  const fp = cwd ? await journal.worktreeFingerprint(cwd).catch(() => null) : null;
  if (!journal.fingerprintEqual(fp, record.fingerprint)) {
    return "saved session belongs to a different working directory";
  }
  if (!["read-only", "write"].includes(record.accessCeiling)) return "invalid saved session access for the read-only ceiling or accept-edits launch";
  if (sessionRecordExpired(record)) {
    return "saved session record is expired";
  }
  return null;
}

// §7.2: профиль записи сессии (модель/thinking/аккаунт) персистится —
// восстановление после рестарта продолжает с теми же параметрами.
function persistSessionProfile(s) {
  if (!s?.journal) {
    if (s?.messages) persistChat(s);
    return;
  }
  try {
    journal.saveSessionRecord(STATE_DIR, s.journal, { model: s.model, thinking: s.thinking, account: s.account, ...(STUDIO ? { aistudioFiles: s.aistudioFiles } : {}) });
  } catch {}
}

// Ordinary chat (provider-argon §2.2): messages and settings survive a provider restart.
const chatOwner = (cwd) => ({ site: SITE, threadId: BB_THREAD_ID ?? null, cwd: cwd || null });

function persistChat(s) {
  try {
    s.messages = chats.trimHistory(s.messages);
    chats.saveChat(STATE_DIR, s.id, {
      ...chatOwner(s.cwd), roots: s.roots, model: s.model, thinking: s.thinking, account: s.account,
      messages: s.messages,
      // An AI Studio conversation lives in a tab and never outlives the process.
      ...(STUDIO ? { aistudioFiles: s.aistudioFiles } : { convId: s.convId, backendId: s.backend?.id ?? null }),
    });
  } catch (error) {
    slog("chat:save-error", { sessionId: s.id, error: String(error?.message ?? error) });
  }
}

function rememberMessage(s, message) {
  if (!message.text.trim()) return;
  (s.messages ??= []).push(message);
  persistChat(s);
}

function restoreChat(sessionId, cwd) {
  const record = chats.loadChat(STATE_DIR, sessionId, chatOwner(cwd));
  if (!record) return null;
  const backend = STUDIO ? null : BACKENDS.find((b) => b.id === record.backendId) ?? null;
  const s = {
    id: sessionId,
    cwd: cwd || null,
    roots: Array.isArray(record.roots) ? record.roots : [],
    model: resolveModelId(record.model) ?? "neon",
    thinking: record.thinking ?? "medium",
    convId: backend ? record.convId ?? null : null,
    account: BACKENDS.some((b) => b.id === record.account) ? record.account : "auto",
    backend,
    messages: record.messages,
    ...(STUDIO ? { aistudioFiles: record.aistudioFiles ?? DEFAULT_STUDIO_FILES } : {}),
  };
  sessions.set(sessionId, s);
  slog("chat:restore", { sessionId, messages: s.messages.length, account: s.account });
  return s;
}

// §7.2: session/new — резервный путь восстановления. Если для этого
// BB-треда и каталога уже есть ровно одна запись журнала, новая сессия
// становится алиасом к ней, а не пустым чатом.
async function handleSessionNew(msg, p) {
  const uniq = `${process.pid}-${Date.now().toString(36)}-${++sessionCounter}`;
  const sessionId = `web-gemini-${uniq}`;
  if (BB_THREAD_ID) {
    const fp = p.cwd ? await journal.worktreeFingerprint(p.cwd).catch(() => null) : null;
    const candidates = taskSessionsForWorktree(fp);
    if (candidates.length > 1) {
      turnError(msg.id, "not_started", "ambiguous saved session records for this thread and directory");
      return;
    }
    if (candidates.length === 1) {
      const entry = candidates[0];
      const rejection = await validateSessionRecord(entry, p.cwd);
      if (rejection) {
        turnError(msg.id, "not_started", rejection);
        return;
      }
      const s = restoreSessionFromRecord(sessionId, entry, p.cwd);
      sessions.set(`argon-${uniq}`, s);
      slog("session:new-alias", { sessionId, restored: entry.record.sessionId });
      void sendSession(msg.id, sessionId, s);
      return;
    }
  }
  const s = {
    id: sessionId,
    cwd: p.cwd || null,
    roots: dirRootsFrom(p),
    model: "neon",
    thinking: "medium",
    convId: null,
    account: "auto",
    backend: null,
  };
  sessions.set(sessionId, s);
  sessions.set(`argon-${uniq}`, s);
  void sendSession(msg.id, sessionId, s);
}

// §7.2/§9: session/load — восстановление по идентификатору сессии или алиасу.
async function handleSessionLoad(msg, p) {
  const sessionId = p.sessionId;
  const live = sessions.get(sessionId);
  if (live && !live.journal) {
    void sendSession(msg.id, sessionId, live);
    return;
  }
  if (sessionId) {
    const entry = journal.findSessionRecord(STATE_DIR, sessionId);
    const chat = entry ? null : restoreChat(sessionId, p.cwd);
    if (chat) {
      void sendSession(msg.id, sessionId, chat);
      return;
    }
    if (!entry) {
      turnError(msg.id, "not_started", `unknown saved session "${sessionId}"`);
      return;
    }
    const rejection = await validateSessionRecord(entry, p.cwd);
    if (rejection) {
      turnError(msg.id, "not_started", rejection);
      return;
    }
    const s = live ?? restoreSessionFromRecord(sessionId, entry, p.cwd);
    slog("session:load", { sessionId, restored: entry.record.sessionId, convId: s.convId });
    void sendSession(msg.id, sessionId, s);
    return;
  }
  // Без sessionId — как раньше: новая чат-сессия.
  const newId = `web-gemini-${process.pid}-${Date.now().toString(36)}-${++sessionCounter}`;
  const s = {
    id: newId,
    cwd: p.cwd || null,
    roots: dirRootsFrom(p),
    model: "neon",
    thinking: "medium",
    convId: null,
    account: "auto",
    backend: null,
  };
  sessions.set(newId, s);
  sessions.set(`argon-${newId.slice("web-gemini-".length)}`, s);
  void sendSession(msg.id, newId, s);
}

export function dispatch(msg) {
  const p = msg.params ?? {};
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === "session/cancel") {
      cancelSession(p.sessionId);
    }
    return;
  }

  switch (msg.method) {
    case "initialize":
      out({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: p.protocolVersion ?? 1,
          agentInfo: { name: "web-gemini", version: "0.2.0" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            sessionCapabilities: {},
          },
          authMethods: [],
        },
      });
      return;

    case "session/new": {
      void handleSessionNew(msg, p);
      return;
    }

    case "session/load": {
      void handleSessionLoad(msg, p);
      return;
    }

    case "session/set_mode": {
      const s = sessions.get(p.sessionId);
      if (!s) turnError(msg.id, "not_started", "unknown session");
      else if (p.modeId !== "read-only" && (p.modeId !== "write" || !canWrite(s))) {
        turnError(msg.id, "not_started", WRITE_REFUSED);
      } else {
        if (p.modeId === "read-only" && s.activeTask?.mode === "write") cancelSession(p.sessionId);
        s.mode = p.modeId;
        if (s.journal) journal.saveSessionRecord(STATE_DIR, s.journal, {
          accessMode: s.mode,
          ...(s.mode === "write" ? { accessCeiling: "write" } : {}),
        });
        out({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
      return;
    }

    case "session/set_config_option": {
      const s = sessions.get(p.sessionId);
      if (!s) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown session "${p.sessionId}"` } });
        return;
      }
      const cid = p.configId ?? p.id ?? p.optionId;
      const val = p.value;
      if (cid === "thought_level" || cid === "thinking") {
        if (val === "low" || val === "fast") {
          s.thinking = "low";
        } else if (val === "medium" || val === "thinking") {
          s.thinking = "medium";
        } else if (val === "high" || val === "pro") {
          s.thinking = "high";
        } else {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown thought_level "${val}"` } });
          return;
        }
      } else if (cid === "model") {
        const targetModel = resolveModelId(val);
        if (!targetModel) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown model "${val}"` } });
          return;
        }
        s.model = targetModel;
        if (!s.thinking) s.thinking = "medium";
        resetAccountForModel(s);
      } else if (cid === "account") {
        if (val !== "auto" && !BACKENDS.some((b) => b.id === val)) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown account "${val}"` } });
          return;
        }
        if (val !== s.account) {
          s.account = val;
          s.backend = null;
          s.convId = null;
          resetModelForAccount(s);
        }
      } else if (STUDIO && cid === "aistudio_files") {
        if (!["inline", "upload"].includes(val)) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown AI Studio file mode "${val}"` } });
          return;
        }
        s.aistudioFiles = val;
      } else {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown config option "${cid}"` } });
        return;
      }
      persistSessionProfile(s);
      out({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptionsFor(s, BACKENDS, loadState()) } });
      return;
    }

    case "session/set_model": {
      const s = sessions.get(p.sessionId);
      if (!s) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown session "${p.sessionId}"` } });
        return;
      }
      const rawVal = p.modelId ?? p.value;
      const val = resolveModelId(rawVal);
      if (!val) {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `unknown model "${typeof rawVal === "string" ? rawVal : JSON.stringify(rawVal)}"` },
        });
        return;
      }
      s.model = val;
      if (!s.thinking) s.thinking = "medium";
      resetAccountForModel(s);
      persistSessionProfile(s);
      out({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptionsFor(s, BACKENDS, loadState()) } });
      return;
    }

    case "session/prompt": {
      const sess = sessions.get(p.sessionId);
      if (!sess) {
        if (BB_THREAD_ARG) turnError(msg.id, "not_started", "unknown session");
        else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown session "${p.sessionId}"` } });
        return;
      }
      if (BB_THREAD_ARG && (WRITE_LAUNCH || sess.journal || !sess.thread || sess.thread.thread.originPluginId)) void runBoundPrompt(msg, sess);
      else if (SESSION_ACCESS === "write") turnError(msg.id, "not_started", WRITE_REFUSED);
      else dispatchPrompt(msg, sess);
      return;
    }

    case "session/cancel":
      cancelSession(p.sessionId);
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      return;

    case "authenticate":
      out({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;

    default:
      out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown " + msg.method } });
  }
}

function dispatchPrompt(msg, sess) {
  const p = msg.params;
  if (!Array.isArray(p.prompt)) {
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "prompt must be an array of blocks" } });
    return;
  }
  // PLUG-285: блоки с агентским контекстом bb (<system_instructions>…)
  // отбрасываются целиком, до склейки — до драйвера доходит только
  // текст пользователя. Ресурсы и не-text блоки не затрагиваются.
  let text = p.prompt
    .filter((b) => b && b.type === "text" && !isBbSystemInstructionsBlock(b))
    .map((b) => String(b.text ?? ""))
    .join("\n");
  if (!text.trim()) {
    out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  const userText = text;
  // PLUG-281 / PLUG-303 (r22, §2.2 п.2): гард размера промпта и перелив текста в файл.
  // При превышении лимита исходный текст атомарно переливается в uploads/pkg-<sessionId>-prompt-<ts>.md
  // и уходит веб-вложением сверх лимитов пользовательских файлов, а текст заменяется на указатель.
  // При ошибке записи файла возвращается прежний JSON-RPC -32000.
  const extraUploadFiles = [];
  const tooLarge = promptTooLargeError(text);
  if (tooLarge && !STUDIO) {
    try {
      const { pkgName, pkgPath } = webTools.writeSpillPackage(
        UPLOADS_DIR,
        `${p.sessionId}-prompt`,
        text,
      );
      extraUploadFiles.push(pkgPath);
      text = `[Задача передана файлом-вложением «${pkgName}» — изучи его целиком и выполни.]`;
      slog("prompt:spill-prompt", { sessionId: p.sessionId, pkgName, bytes: Buffer.byteLength(text, "utf8") });
    } catch (err) {
      slog("prompt:spill-error", { sessionId: p.sessionId, error: err?.message });
      out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: tooLarge.message } });
      return;
    }
  }
  // §5 + PLUG-291: приложенные ресурсы ACP (embeddedContext) —
  // встроенные текстовые ресурсы идут во вложения первого сообщения.
  // resource_link обрабатывается только как file:// (collectUploadFiles
  // ниже) — URL и не-файловые ссылки в материалы не вкладываются.
  const embeddedResources = p.prompt.filter(
    (b) => b && b.type === "resource" && b.resource && typeof b.resource.text === "string",
  );
  // PLUG-291: локальные файлы-вложения (file://, image/localFile path)
  // валидируются синхронно по корням сессии и лимитам — ошибка идёт
  // JSON-RPC error, валидные пути уходят драйверу веб-вложениями.
  const upload = collectUploadFiles(p.prompt, sess);
  if (upload.error) {
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: upload.error } });
    return;
  }
  const history = sess.messages?.slice() ?? [];
  rememberMessage(sess, { role: "user", text: userText, ...(upload.files.length ? { files: upload.files } : {}) });
  void runPrompt(msg.id, p.sessionId, text, {
    history,
    embeddedResources,
    uploadFiles: [...upload.files, ...extraUploadFiles],
  });
}

/* ---------- CLI entrypoint ---------- */
export function startServer({ webDriver } = {}) {
  if (STUDIO) {
    if (!existsSync(join(HERE, "src", "aistudio-driver.js"))) throw new Error("AI Studio driver missing from the bundled server");
    require("./src/aistudio-driver.js").baseUrl();
  }
  if (webDriver) driver = webDriver;
  logPoolSettingsIssues(POOL_SETTINGS);
  process.on("SIGTERM", () => { void cleanShutdown(); });
  process.on("SIGINT", () => { void cleanShutdown(); });
  reapOrphanAcpServers();
  void reapOrphanBrowserGroups().catch((e) => slog("reaper:browser-groups-error", { error: String(e) }));
  // §7.2/§9: чистка журнала (TTL/лимит записей) до чистки вложений — файлы,
  // нужные восстановлению активных ходов, защищены от pruneDir.
  try {
    journal.pruneJournal(STATE_DIR, {
      retentionFor: (entry) => loadSettingsRetention(entry.record?.projectId),
      failedRetentionFor: (entry) => loadSettingsRetention(entry.record?.projectId, "failedRetentionMs"),
    });
  } catch (error) {
    slog("journal:prune-error", { error: String(error?.message || error) });
  }
  // PLUG-291: чистка каталогов веб-вложений при старте (TTL 24ч, ≤20 файлов).
  chats.pruneChats(STATE_DIR);
  pruneDir(UPLOADS_DIR, { protectedPaths: journal.collectProtectedPaths(STATE_DIR) });
  pruneDir(DOWNLOADS_DIR);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg.method === undefined) return;
    if (typeof msg.method !== "string") {
      if (msg.id !== undefined && msg.id !== null) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "invalid request: method must be a string" } });
      }
      return;
    }
    try {
      dispatch(msg);
    } catch (e) {
      if (msg.id !== undefined && msg.id !== null) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `internal error: ${e.message}` } });
      }
      console.error(`[argon] dispatch error: ${e.stack || e}`);
    }
  });

  rl.on("close", () => {
    void cleanShutdown();
  });
}

// Ops commands default to the legacy site, independently of the process site.
const opsArgs = process.argv.slice(3);
let opsSite = "gemini";
if (["unpark", "unlock"].includes(process.argv[2])) {
  const flag = opsArgs.indexOf("--site");
  if (flag !== -1) {
    [, opsSite] = opsArgs.splice(flag, 2);
    if (!["gemini", "aistudio"].includes(opsSite)) {
      console.error("--site must be gemini or aistudio");
      process.exit(2);
    }
  }
}

// Ops unpark subcommand
if (process.argv[2] === "unpark") {
  const target = opsArgs[0] || "all";
  withStateLock((state) => {
    const ids = target === "all" ? Object.keys(state.accounts) : [target];
    for (const id of ids) {
      const e = siteHealth(accEntry(state, id), opsSite);
      if (e) {
        e.parkedReason = null;
        e.cooldownUntilMs = 0;
      }
    }
    if (opsSite === "gemini") delete state.breaker;
    else if (state.breakers) delete state.breakers[opsSite];
    console.error(`unparked: ${ids.join(", ") || "(none)"}`);
  });
  process.exit(0);
}

// Ops unlock subcommand: `node acp-server.mjs unlock <id|all> [model]`.
// Clears lockedModels entries recorded by the lock detector and model
// cooldowns (modelCooldowns, r38) — PLUG-282:
// false-positive locks previously had no CLI undo, only manual state edits.
// Removing "carbon" also drops the persisted tier downgrade so
// getAccountTier falls back to the pool-configured tier again.
if (process.argv[2] === "unlock") {
  const target = opsArgs[0] || "all";
  const model = opsArgs[1]
    ? resolveModelId(opsArgs[1]) || opsArgs[1].toLowerCase()
    : null;
  withStateLock((state) => {
    const ids = target === "all" ? Object.keys(state.accounts) : [target];
    for (const id of ids) {
      const e = siteHealth(accEntry(state, id), opsSite);
      // r38: unlock снимает и кулдаун модели (modelCooldowns).
      if (e?.modelCooldowns && typeof e.modelCooldowns === "object") {
        if (model) delete e.modelCooldowns[model];
        else e.modelCooldowns = {};
      }
      if (!e || !Array.isArray(e.lockedModels) || e.lockedModels.length === 0) continue;
      const hadCarbon = e.lockedModels.includes("carbon");
      e.lockedModels = model ? e.lockedModels.filter((x) => x !== model) : [];
      if (opsSite === "gemini" && hadCarbon && !e.lockedModels.includes("carbon")) delete e.tier;
    }
    console.error(`unlocked: ${ids.join(", ") || "(none)"}${model ? ` model=${model}` : ""}`);
  });
  process.exit(0);
}

export { normalizeInput, planTaskTurn, sessionForensicOnly, sessionRecordExpired, taskInputSha256, taskMandatorySha256 };

const isMain =
  process.argv[1] &&
  (process.argv[1] === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith("/acp-server.mjs"));

if (isMain) {
  startServer();
}

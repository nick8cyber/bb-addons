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
import { checkedAnswer, collectTask, collectTaskAttachments, filterServiceLines, formatTaskToolResult, isLeanReview, loadSettings, packTask, prepareTask, SEARCH_DIRECTIVE, taskInstruction, taskThread, taskTool, taskToolLimits } from "./src/inner-context.mjs";
import { gatherAgentContext } from "./src/fast-agent.mjs";
import { collectDiff } from "./src/review-git.mjs";
import { extractSummary, summarizeExchanges, summaryRequest } from "./src/review-continuation.mjs";
import * as journal from "./src/turn-journal.mjs";
import { appendRequest, DEFAULT_METRICS_MAX_BYTES, DEFAULT_METRICS_RETENTION_MS, pruneRequests } from "./src/request-log.mjs";
import fileEnvelope from "./src/file-envelope.cjs";
import modelRefusal from "./src/model-refusal.cjs";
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

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "package.json"));
const browserGroups = require("./src/browser-groups.cjs");
const { MODEL_REFUSAL_CODE, isModelRefusal, modelRefusalError } = modelRefusal;
const MODEL_REFUSAL_RETRY_MS = 2_000;
// AI Studio показал «Enable URL Context» (или ответ из одних мыслей): одно поручение в том же разговоре.
const URL_CONTEXT_CODE = "WEB_GEMINI_AISTUDIO_URL_CONTEXT";
export const URL_CONTEXT_NOTICE = "URL Context недоступен. Ссылки и имена вида *.md — это пути в репозитории; " +
  "читай их только командами <tool .../> из описания инструментов. Продолжай задачу.";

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
const STUDIO = process.env.WEB_GEMINI_SITE?.toLowerCase() === "aistudio";
const PRIMARY_SITE = STUDIO ? "aistudio" : "gemini";
const SITE_MODES = ["aistudio", "gemini", "auto"];
const SITE_NAMES = { aistudio: "AI Studio", gemini: "Gemini Web" };
const SITE_FAILURE_LABELS = {
  "cooldown": "пауза для аккаунта",
  "rate-limit": "лимит аккаунта",
  "model-unavailable": "модель недоступна на аккаунте",
  "model-locked": "модель недоступна на аккаунте",
  "auth-dead": "требуется вход в аккаунт",
  "upload-consent": "требуется согласие на загрузку файлов аккаунта",
  "permission": "отказ в доступе для аккаунта",
  "model-refusal": "шаблонный отказ модели на аккаунте",
  "url-context": "нет ответа (запрос URL Context) на аккаунте",
  "unknown-dialog": "требуется подтверждение для аккаунта",
  "transient": "сбой запроса на аккаунте",
};
// WEB_GEMINI_FALLBACK_ORDER: accounts (по умолчанию) — сначала основной сайт на следующих аккаунтах,
// затем другой сайт; site — прежний порядок: тот же аккаунт на другом сайте, затем следующий аккаунт.
function fallbackOrder() {
  return process.env.WEB_GEMINI_FALLBACK_ORDER?.toLowerCase() === "site" ? "site" : "accounts";
}
function defaultSiteMode() {
  const mode = process.env.WEB_GEMINI_SITE_MODE?.toLowerCase();
  return SITE_MODES.includes(mode) ? mode : STUDIO ? "auto" : "gemini";
}
// Запись проверяет файловый ответ по истории разговора. AI Studio и защищённый Web-маршрут
// (временный чат, переход с AI Studio) историю не читают, поэтому такие разговоры только для чтения.
function readOnlyConversation(s) {
  if (!s.convId) return null;
  if (s.site === "aistudio") return "AI Studio conversations are read-only";
  if (s.guardAccountGate || s.temporaryChat || s.convId.startsWith("web-temp-")) {
    return "guarded Gemini Web conversations are read-only";
  }
  return null;
}
function sitesForSession(s) {
  if (s.convId) return [s.site ?? "gemini"];
  return sitesForNewChat(s);
}
function sitesForNewChat(s) {
  if (sessionMode(s) === "write") return ["gemini"];
  const mode = s.siteMode ?? defaultSiteMode();
  return mode === "auto" ? [PRIMARY_SITE, PRIMARY_SITE === "aistudio" ? "gemini" : "aistudio"] : [mode];
}
const WRITE_LAUNCH = !STUDIO && SESSION_ACCESS === "write" && Boolean(BB_THREAD_ID);
// Upper bound for waiting on an AI Studio attempt after cancel/deadline before the turn is closed anyway.
const STUDIO_STOP_WAIT_MS = Number(process.env.WEB_GEMINI_AISTUDIO_STOP_WAIT_MS) > 0 ? Number(process.env.WEB_GEMINI_AISTUDIO_STOP_WAIT_MS) : 120_000;
const FILE_CAPTURE_MARKER_BYTES = 64;
const WRITE_REFUSED = STUDIO ? "AI Studio provider is read-only" : "full grants read-only access; use accept-edits and a dedicated managed BB worktree for file output";
const HEADLESS = process.env.WEB_GEMINI_HEADLESS || process.env.ARGON_HEADLESS || process.env.GEMINI_HEADLESS || null;

export function resolveDefaultStateDir() {
  const geminiDir = join(homedir(), ".bb", "plugins", "provider-web-gemini");
  const argonDir = join(homedir(), ".bb", "plugins", "provider-argon");
  if (existsSync(geminiDir)) return geminiDir;
  if (existsSync(argonDir)) return argonDir;
  return geminiDir;
}

const STATE_DIR = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || resolveDefaultStateDir();
const POOL_FILE = process.env.WEB_GEMINI_POOL_FILE || process.env.ARGON_POOL_FILE || join(STATE_DIR, "pool.json");
const LEDGER_FILE = join(STATE_DIR, "accounts-state.json");
const LOCK_FILE = join(STATE_DIR, "accounts-state.json.lock");
const LOCK_STALE_MS = 5000;
const LEASE_TTL_MS = 10 * 60_000;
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

/* ---------- account pool loading (§3.1) ---------- */
export function loadBackends(stateDir = STATE_DIR, poolFile = POOL_FILE) {
  const byId = new Map();

  // 1. Primary: pool.json
  try {
    if (existsSync(poolFile)) {
      const data = JSON.parse(readFileSync(poolFile, "utf8"));
      if (Array.isArray(data.accounts)) {
        for (const acc of data.accounts) {
          if (!acc.id) continue;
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
    }
  } catch {}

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

  return [...byId.values()];
}

export let BACKENDS = loadBackends();
export function refreshBackends() {
  BACKENDS = loadBackends();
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
      for (const acc of Object.values(state.accounts)) {
        if (acc && Array.isArray(acc.lockedModels)) {
          acc.lockedModels = [...new Set(acc.lockedModels.map((m) => resolveModelId(m) || m))];
        }
      }
      state.leases = Object.assign(Object.create(null), raw.leases || {});
      if (raw.breaker) state.breaker = raw.breaker;
    }
  } catch (e) {
    if (e.code !== "ENOENT" && existsSync(ledgerPath)) {
      try { renameSync(ledgerPath, `${ledgerPath}.corrupt-${Date.now()}`); } catch {}
    }
  }

  // Prune expired or dead leases
  const now = Date.now();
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
const accEnsure = (state, id) => {
  if (!Object.hasOwn(state.accounts, id) || typeof state.accounts[id] !== "object" || state.accounts[id] === null) {
    state.accounts[id] = { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null };
  }
  return state.accounts[id];
};

export function getAccountTier(b, state, site = "gemini") {
  if (!b) return "pro";
  const e = accEntry(state, b.id);
  if (site === "gemini" && e?.lockedModels?.includes("carbon")) {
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

// Legacy account-level cooldowns and model locks came from Gemini Web.
function siteEntry(account, site, create = false) {
  if (site === "gemini") return account;
  if (create) return (account.aistudio ??= {});
  return account?.aistudio;
}

function supportsModelOnSite(b, state, model, site) {
  if (model && siteEntry(accEntry(state, b.id), site)?.lockedModels?.includes(model)) return false;
  return model !== "carbon" || getAccountTier(b, state, site) === "ultra";
}

function siteReadyAt(account, site) {
  return siteEntry(account, site)?.cooldownUntilMs ?? 0;
}

function notifySiteSwitch(upd, sessionId, backend, from, to, category, temporary) {
  const storage = temporary ? "Временный чат, без записи в историю аккаунта." : "Переписка сохраняется в истории аккаунта.";
  const title = `${SITE_NAMES[from]}: ${SITE_FAILURE_LABELS[category]} ${backend.id}, переключаюсь на ${SITE_NAMES[to]}. ${storage}`;
  upd({ sessionUpdate: "tool_call", toolCallId: "gemini-site-" + randomUUID(), kind: "other", title, status: "completed" });
  slog("driver:site-fallback", { sessionId, account: backend.id, from, to, reason: category, temporary });
}

function leasedUntil(state, b, owner, now) {
  const l = state.leases && state.leases[b.id];
  if (l && l.pid !== process.pid && now - (l.acquiredMs || 0) < LEASE_TTL_MS && isPidAlive(l.pid)) {
    return l.acquiredMs + LEASE_TTL_MS;
  }
  const e = accEntry(state, b.id);
  return e && (e.inUseUntilMs ?? 0) > now && e.owner !== owner ? e.inUseUntilMs : 0;
}

// A port whose browser-group marker is flagged `reaping` is off-limits for
// new leases while the mark is fresh — the teardown owner frees it shortly.
function reapingBusyUntil(stateDir, port, now) {
  const meta = browserGroups.readMarker(stateDir, port);
  return browserGroups.isReaping(meta, now) ? meta.reaping.sinceMs + browserGroups.REAPING_TTL_MS : 0;
}

export function pickBackendFromState(state, excludeId, owner, now, requestedModel = null, backends = BACKENDS, stateDir = STATE_DIR, sites = ["gemini"]) {
  const isLeased = (b) => Math.max(leasedUntil(state, b, owner, now), reapingBusyUntil(stateDir, b.cdp, now));

  const req = requestedModel ? (resolveModelId(requestedModel) || requestedModel.toLowerCase()) : null;
  const readyAt = (b) => Math.min(...sites.filter((site) => supportsModelOnSite(b, state, req, site))
    .map((site) => siteReadyAt(accEntry(state, b.id), site)));
  const candidates = backends.filter((b) => {
    const prio = getAccountPriority(b, state);
    if ((excludeId instanceof Set ? excludeId.has(b.id) : b.id === excludeId) || prio <= 0) return false;
    return readyAt(b) < Infinity;
  });
  if (candidates.length === 0) return { none: true };

  const free = candidates.filter(
    (b) => readyAt(b) <= now && isLeased(b) === 0
  );
  if (free.length === 0) {
    const maxCandidatePrio = Math.max(...candidates.map((b) => getAccountPriority(b, state)));
    const topCandidates = candidates.filter((b) => getAccountPriority(b, state) === maxCandidatePrio);
    const soonest = Math.min(
      ...topCandidates.map((b) => {
        const freeAt = Math.max(isLeased(b), readyAt(b));
        return freeAt > now ? freeAt : Infinity;
      })
    );
    if (!Number.isFinite(soonest)) return { none: true };
    return soonest <= now + LEASE_TTL_MS + 10_000
      ? { busyUntil: soonest }
      : { cooledUntil: soonest };
  }

  // Pick highest priority tier first
  const maxP = Math.max(...free.map((b) => getAccountPriority(b, state)));
  const topTier = free.filter((b) => getAccountPriority(b, state) === maxP);

  // When not requesting carbon, "all other things being equal" (equal priorities):
  // prefer Pro accounts first to reserve Ultra accounts for Carbon
  let eligibleTier = topTier;
  if (req !== "carbon") {
    const proAccounts = topTier.filter((b) => getAccountTier(b, state) === "pro");
    if (proAccounts.length > 0) {
      eligibleTier = proAccounts;
    }
  }

  // Within the eligible tier: LRU by lastUsedMs, tie-break by ID
  eligibleTier.sort(
    (a, b) =>
      (accEntry(state, a.id)?.lastUsedMs ?? 0) - (accEntry(state, b.id)?.lastUsedMs ?? 0) ||
      a.id.localeCompare(b.id)
  );
  return { backend: eligibleTier[0] };
}

export function acquireInState(state, b, owner, now) {
  const e = accEnsure(state, b.id);
  e.lastUsedMs = now;
  e.inUseUntilMs = now + LEASE_TTL_MS;
  e.owner = owner;
  for (const entry of [e, e.aistudio]) {
    if (entry?.parkedReason && (entry.cooldownUntilMs ?? 0) <= now) entry.parkedReason = null;
  }
  // `cdp` lets non-ACP readers (the driver's stopChrome teardown) map the
  // lease to a browser-group port without loading the backend pool.
  state.leases[b.id] = { pid: process.pid, acquiredMs: now, cdp: b.cdp };
  // PLUG-374: the lease holder owns the browser group on this port — under
  // the same lock, so reapers always see a live verifiable owner. A refusal
  // (marker lock unavailable) must be recorded, not swallowed (заход 7).
  try {
    browserGroups.adoptGroup(STATE_DIR, b.cdp);
  } catch (e) {
    slog("lease:adopt-group-error", { cdp: b.cdp, error: String(e) });
  }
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
// Unset → 100000 (below the observed ~120KB insertText hang);
// WEB_GEMINI_MAX_PROMPT_BYTES or ARGON_MAX_PROMPT_BYTES=N overrides; non-positive → no limit.
export function webGeminiMaxPromptBytes() {
  const raw = process.env.WEB_GEMINI_MAX_PROMPT_BYTES ?? process.env.ARGON_MAX_PROMPT_BYTES;
  if (raw == null || raw === "") return 100_000;
  const v = Number(raw);
  // NaN/garbage → default; non-positive → explicit "no limit".
  return Number.isFinite(v) ? (v > 0 ? v : Number.POSITIVE_INFINITY) : 100_000;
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
  // Files the user attaches to a message in BB are copied into the thread's own
  // storage (`$BB_THREAD_STORAGE/Attachments/attach-…`), outside the workspace.
  // Only this thread's attachment folder is added; sensitive-file checks still apply.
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
    const names = [block.name, block.title, block.filename, block.fileName, block.resource?.name];
    const storedName = basename(raw);
    // A copied attachment can lack ACP name metadata. Keep the protected
    // basename prefixes effective after BB prepends its attachment ID.
    const protectedCopy = /^attach-.*-(?:\.env|id_(?:rsa|ed25519|dsa|ecdsa))/i.test(storedName);
    if (protectedCopy || [...names, storedName].some((name) => typeof name === "string" && webTools.isSensitivePath(name))) {
      return { error: "upload denied to sensitive file" };
    }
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
    if (webTools.isSensitivePath(rel)) {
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

function withWaveLock(stateDir, fn) {
  const lockPath = join(stateDir, "dialog-wave.lock");
  acquireLock(lockPath);
  try {
    return fn();
  } finally {
    releaseLock(lockPath);
  }
}

const maskLogText = (text, mask = webTools.maskForWeb) =>
  webTools.maskForWeb(mask(String(text ?? ""))).replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, "[скрыто: email]");

function dialogDiagnostic(dialogText, site, mask) {
  const raw = String(dialogText ?? "");
  const normalize = (text) => text.replace(/\s+/g, " ").trim();
  return {
    site,
    hash: sha256(normalize(raw)),
    excerpt: normalize(maskLogText(raw, mask)).slice(0, 120),
  };
}

export function checkDialogWave(dialogText, accountId, now = Date.now(), stateDir = STATE_DIR, site = "gemini", mask) {
  const diagnostic = dialogDiagnostic(dialogText, site, mask);
  const windowMs = 30 * 60_000;
  return withWaveLock(stateDir, () => {
    const waveFile = join(stateDir, "dialog-wave.json");
    let previous;
    try { previous = JSON.parse(readFileSync(waveFile, "utf8")); } catch {}
    const recent = (items) => (Array.isArray(items) ? items : []).filter((item) =>
      item && typeof item.hash === "string" && now - item.ts <= windowMs);
    const entries = recent(previous?.entries);
    const warned = recent(previous?.warned);
    entries.push({ ...diagnostic, accountId, ts: now });

    const matches = (entry) => entry.site === site && entry.hash === diagnostic.hash;
    const accounts = new Set(entries.filter((entry) => matches(entry) && entry.accountId).map((entry) => entry.accountId));
    const isWave = accounts.size >= 3;
    if (isWave && !warned.some(matches)) {
      warned.push({ ...diagnostic, ts: now });
      slog("driver:dialog-wave", { ...diagnostic, accountCount: accounts.size });
    }
    try {
      const tmp = `${waveFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ entries, warned }, null, 2), { mode: 0o600 });
      renameSync(tmp, waveFile);
    } catch {}
    return isWave;
  });
}
export function _resetDialogWaveHistory(stateDir = STATE_DIR) {
  try {
    const lockPath = join(stateDir, "dialog-wave.lock");
    try { unlinkSync(lockPath); } catch {}
    const waveFile = join(stateDir, "dialog-wave.json");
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

const HUMAN_ACTION_COOLDOWN_MS = 900_000;

function isStudioSizeError(err) {
  return err?.code === "WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW" || err?.code === "WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE";
}

export function classifyFailure(err, authHint = null, site = "gemini") {
  const message = (err?.message || String(err || "")).trim();
  const dialogText = err?.dialogText ?? message;

  if (err?.code === MODEL_REFUSAL_CODE) {
    return { category: "model-refusal", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }
  if (["EACCES", "EPERM", "EIO", "ENOENT", "EISDIR", "ENOTDIR", "EBADF", "EROFS"].includes(err?.code) ||
      err?.code === "WEB_GEMINI_TEMP_CHAT_UNAVAILABLE") {
    return { category: "caller", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }
  if (err?.code === "WEB_GEMINI_AISTUDIO_RATE_LIMIT" || (site === "aistudio" && /reached your rate limit/i.test(message))) {
    const configured = Number(process.env.WEB_GEMINI_AISTUDIO_RATE_LIMIT_COOLDOWN_MS);
    const cooldownMs = Number.isFinite(configured) && configured > 0 ? configured : 3600_000;
    return { category: "rate-limit", cooldownMs, untilMs: Date.now() + cooldownMs, rotatable: true, parkedReason: null };
  }

  if (isStudioSizeError(err)) {
    return { category: "request-size", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }
  if (err?.code === "WEB_GEMINI_CONVERSATION_LOST") {
    return { category: "conversation-lost", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }
  if (err?.code === URL_CONTEXT_CODE) {
    // Сбой сайта, а не аккаунта: без паузы и ротации; в auto новый чат переходит на другой сайт.
    return { category: "url-context", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }

  if (err?.code === "WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT" || /согласие AI Studio на загрузку|copyright acknowledgement|media upload consent/i.test(message)) {
    const cooldownMs = 900_000;
    return { category: "upload-consent", cooldownMs, untilMs: Date.now() + cooldownMs, rotatable: false, parkedReason: null };
  }
  if (["WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED", "WEB_GEMINI_SAFETY_BLOCKED"].includes(err?.code) ||
      /safety block|blocked (?:by|for|due to) safety|заблокировал ответ по безопасности/i.test(message)) {
    return { category: "safety-blocked", cooldownMs: 0, untilMs: 0, rotatable: false, parkedReason: null };
  }
  // Проверка личности без ротации — только по кодам защищённого пути и на AI Studio.
  // Обычный Gemini Web классифицирует такой диалог как раньше (unknown-dialog: парковка и ротация).
  if (["WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED", "WEB_GEMINI_ACCOUNT_GATE"].includes(err?.code) ||
      (site === "aistudio" &&
        /captcha|unusual (?:traffic|(?:account )?activity)|verify (?:your account|it'?s you|you'?re human)|account suspended/i.test(dialogText))) {
    // Пауза ставится только паре «аккаунт × AI Studio». На защищённом Web-маршруте отдельной записи
    // нет: пауза в общей записи Gemini Web закрыла бы аккаунт и для обычных сессий, поэтому её нет.
    const cooldownMs = site === "aistudio" ? HUMAN_ACTION_COOLDOWN_MS : 0;
    return { category: "human-action", cooldownMs, untilMs: cooldownMs ? Date.now() + cooldownMs : 0, rotatable: false, parkedReason: null };
  }


  if (["WEB_GEMINI_AISTUDIO_PERMISSION", "WEB_GEMINI_PERMISSION"].includes(err?.code)) {
    const cooldownMs = 900_000;
    return { category: "permission", cooldownMs, untilMs: Date.now() + cooldownMs, rotatable: false, parkedReason: null };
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
    (err && (err.code === "WEB_GEMINI_STREAM_TIMEOUT" || err.code === "ARGON_STREAM_TIMEOUT" || err.code === "WEB_GEMINI_STALLED" || err.code === "ARGON_STALLED" || err.code === "WEB_GEMINI_AISTUDIO_UNAVAILABLE" || err.name === "TimeoutError")) ||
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
  if (err?.code === "WEB_GEMINI_AISTUDIO_QUOTA" || /AI Studio quota exceeded.*(?:tomorrow|resets in)/i.test(message)) {
    const now = Date.now();
    const reset = message.match(/resets? in\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*)+)/i);
    let duration = 0;
    for (const [, value, unit] of reset?.[1]?.matchAll(/(\d+(?:\.\d+)?)\s*([hms])\w*/gi) ?? []) {
      duration += Number(value) * ({ h: 3600, m: 60, s: 1 }[unit.toLowerCase()]) * 1000;
    }
    const untilMs = now + Math.min(duration || (/daily|tomorrow/i.test(message) ? 86_400_000 : 60_000), 86_400_000);
    return { category: "rate-limit", cooldownMs: untilMs - now, untilMs, rotatable: true, parkedReason: "quota" };
  }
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

export async function settleBackend(backendId, sessionId, untilMs, message, parkedReason, lockedModel = null, ledgerPath = LEDGER_FILE, lockPath = LOCK_FILE, { site = "gemini", alternateSite, model, category } = {}) {
  const owner = `${process.pid}:${sessionId}`;
  return withStateLock((state) => {
    const account = accEnsure(state, backendId);
    const e = siteEntry(account, site, true);
    const backend = BACKENDS.find((b) => b.id === backendId);
    const keepLease = alternateSite && backend && account.owner === owner &&
      supportsModelOnSite(backend, state, model, alternateSite) &&
      siteReadyAt(account, alternateSite) <= Date.now();
    if (!keepLease) {
      if (state.leases[backendId]?.pid === process.pid) delete state.leases[backendId];
      if (account.owner === owner) {
        account.inUseUntilMs = 0;
        account.owner = null;
      }
    }
    e.lastError = String(message).slice(0, 500);
    if (lockedModel) {
      const canonical = resolveModelId(lockedModel) || String(lockedModel).toLowerCase();
      if (!Array.isArray(e.lockedModels)) e.lockedModels = [];
      if (!e.lockedModels.includes(canonical)) {
        e.lockedModels.push(canonical);
      }
    }
    if (parkedReason && site === "gemini") {
      const enabled = BACKENDS.filter((b) => getAccountPriority(b, state) > 0).length;
      const parked = Object.entries(state.accounts).filter(
        ([k, v]) =>
          k !== backendId &&
          v.parkedReason &&
          (v.cooldownUntilMs ?? 0) > Date.now() &&
          BACKENDS.some((b) => b.id === k && getAccountPriority(b, state) > 0)
      ).length;
      if (enabled > 1 && parked >= enabled - 1) {
        state.breaker = { at: Date.now(), reason: parkedReason, account: backendId };
        return keepLease ? "retained" : "breaker";
      }
    }
    if (parkedReason) e.parkedReason = parkedReason;
    if (untilMs > 0) {
      e.cooldownUntilMs = Math.max(e.cooldownUntilMs ?? 0, untilMs);
      if (category) e.failureCategory = category;
    }
    return keepLease ? "retained" : "cooled";
  }, ledgerPath, lockPath);
}

let injectedDriver = null;
export function getDriver(site) {
  if (injectedDriver) return injectedDriver;
  // Site-specific fixtures let ACP tests exercise both transports in one server.
  const override = (site === "aistudio" ? process.env.WEB_GEMINI_AISTUDIO_DRIVER_MODULE : process.env.WEB_GEMINI_GEMINI_DRIVER_MODULE)
    || process.env.WEB_GEMINI_DRIVER_MODULE || process.env.ARGON_DRIVER_MODULE;
  return require(override || (site === "aistudio" ? "./src/aistudio-driver.js" : "./src/gemini-driver.js"));
}

async function fakeTaskReply({ onSubmitted, convId, signal }) {
  onSubmitted?.();
  const wait = Number(process.env.WEB_GEMINI_FAKE_DELAY_MS || process.env.ARGON_FAKE_DELAY_MS) || 0;
  if (wait > 0) await delay(wait, null, { signal });
  return { convId: convId ?? "fake-task", text: 'FAKE_WEB_GEMINI_TASK\n{"verdict":"OK","blockers":0}' };
}

export const BUILTIN_QUOTA_PATTERNS = [
  "429",
  "rate limit",
  "quota",
  "usage limit",
  "free usage limit reached",
  "insufficient credits",
];

export const BUILTIN_UNAVAILABLE_PATTERNS = [
  "model not found",
  "model_not_found",
  "unknown model",
];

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

  const allFilterPatterns = [...BUILTIN_QUOTA_PATTERNS, ...BUILTIN_UNAVAILABLE_PATTERNS];
  function applyStep2Filter(text) {
    let res = text;
    for (const pat of allFilterPatterns) {
      const re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      res = res.replace(re, "-");
    }
    return res;
  }

  let statusVal = statusFragment === "-" ? "-" : `"${statusFragment}"`;
  if (!hasStatusLimit && statusVal !== "-") {
    statusVal = `"${applyStep2Filter(statusFragment)}"`;
  }
  const filteredEvidence = applyStep2Filter(shortEvidence);

  const assemble = (curStatus, curDialog, incEvidence = true) => {
    let sPart = `status=${curStatus}`;
    let dPart = curDialog !== null ? `dialog="${curDialog}" ` : "";
    let evPart = incEvidence ? ` evidence=${filteredEvidence}` : "";
    return `${prefix} stop=${stop} target=${target} generating=${generating} answer=${answer} ${sPart} ${dPart}domIdle=${domIdle} noProgress=${noProgress} dialogs=${dialogsCount} shot=${shot}${evPart}`;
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

let out = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);
export function _setOutputHook(fn) {
  out = fn || ((v) => process.stdout.write(`${JSON.stringify(v)}\n`));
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

// PLUG-280 §2.1: model↔account compatibility predicate — mirrors the
// runtime checks in pickBackendFromState and bindBackend (lockedModels in
// accounts-state.json + carbon requires the ultra tier).
export function modelSupportedOnAccount(model, b, state, sites = ["gemini"]) {
  const req = model ? (resolveModelId(model) || String(model).toLowerCase()) : null;
  if (!req || !b) return true;
  const st = state || { accounts: Object.create(null) };
  return sites.some((site) => supportsModelOnSite(b, st, req, site));
}

// The user's intent is the value just picked; the other axis falls back to
// its default when the combination became incompatible.
function resetAccountForModel(s, backends = BACKENDS) {
  if (!s.account || s.account === "auto") return;
  const b = backends.find((x) => x.id === s.account);
  if (b && !modelSupportedOnAccount(s.model, b, loadState(), sitesForSession(s))) {
    s.account = "auto";
    s.backend = null;
    s.convId = null;
  }
}

function resetModelForAccount(s, backends = BACKENDS) {
  if (!s.account || s.account === "auto") return;
  const b = backends.find((x) => x.id === s.account);
  if (b && !modelSupportedOnAccount(s.model, b, loadState(), sitesForSession(s))) {
    s.model = "neon";
  }
}

export function configOptionsFor(s, backends = BACKENDS, state = null) {
  const normalizedLevel = normalizeThinking(s.thinking);
  const st = state || { accounts: Object.create(null) };
  const sites = sitesForSession(s);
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
          ? modelSupportedOnAccount(m.value, explicit, st, sites)
          : backends.length === 0 ||
            backends.some((b) => modelSupportedOnAccount(m.value, b, st, sites))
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
  const writeSession = sessionMode(s) === "write";
  const siteMode = writeSession ? "gemini" : s.siteMode ?? defaultSiteMode();
  opts.push({
    id: "site",
    name: "Сайт Gemini",
    type: "select",
    currentValue: siteMode,
    options: [
      ...(writeSession ? [] : [{ value: "aistudio", name: "Только AI Studio" }]),
      { value: "gemini", name: "Только Gemini Web" },
      ...(writeSession ? [] : [{ value: "auto", name: "Авто · второй сайт при сбое" }]),
    ],
  });
  if (siteMode !== "gemini" || (s.convId && s.site === "aistudio")) {
    opts.push({
      id: "aistudio_files",
      category: "files",
      type: "select",
      currentValue: s.aistudioFiles || (process.env.WEB_GEMINI_AISTUDIO_FILES || "inline"),
      options: [
        { value: "inline", name: "Вставлять текст в сообщение" },
        { value: "upload", name: "Загружать в AI Studio (сохранится в Google Drive)" },
      ],
    });
  }
  if (backends.length > 1) {
    const capable = backends.filter((b) => modelSupportedOnAccount(s.model, b, st, sites));
    let currentAccount = "auto";
    if (explicit && modelSupportedOnAccount(s.model, explicit, st, sites)) {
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
  const started = Date.now();
  let sessionCapAt = started + SESSION_CAP_MS;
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
    const remaining = deadline - Date.now();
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
      lastUpdateAt = Date.now();
      sentOutsideOpenWindow ||= lastUpdateAt - started >= BB_PROGRESS_WINDOW_MS;
    }
    update({
      sessionUpdate: "tool_call_update", status, content: [{ type: "content", content: {
        type: "text", text: message ?? (stage + " · " + Math.floor((Date.now() - started) / 1000) + "s"),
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
    restoreDeadline(turn) {
      turn.sessionCapAt ??= turn.createdAt + SESSION_CAP_MS;
      turn.activeDeadlineAt ??= turn.stage === "generation" ? turn.sessionCapAt : turn.deadlineAt ?? turn.createdAt + SEND_DEADLINE_MS;
      sessionCapAt = turn.sessionCapAt;
      setDeadline(Math.min(turn.activeDeadlineAt, sessionCapAt));
    },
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
          setDeadline(Math.min(Date.now() + SEND_DEADLINE_MS, sessionCapAt));
        }
      }
      const saved = turn.journal?.turn;
      if (saved && (saved.stage !== stage || saved.activeDeadlineAt !== deadline || saved.sessionCapAt !== sessionCapAt)) {
        Object.assign(saved, { stage, activeDeadlineAt: deadline, sessionCapAt });
        try {
          journal.saveTurn(STATE_DIR, turn.journal.sessKey, saved, stage === "generation");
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
        await sleep(Math.max(0, Math.min(lastUpdateAt + BB_PROGRESS_WINDOW_MS, deadline) - Date.now()));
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
async function probeAuthHint(backend, site) {
  if (site !== "gemini") return null;
  try {
    const pw = getDriver(site).getPlaywright();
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
async function bindBackend(s, sessionId, profile = s, { allowSameBackend = false, excludeId = null, sites = sitesForSession(s) } = {}) {
  const owner = `${process.pid}:${sessionId}`;
  const reqModel = profile.model
    ? (resolveModelId(profile.model) || profile.model.toLowerCase())
    : null;

  const explicit = s.convId ? s.backend?.id : profile.account;
  if (s.convId && !explicit) return { error: "the conversation's account is missing from the pool" };
  const readyAt = (state, b, site) => supportsModelOnSite(b, state, reqModel, site)
    ? siteReadyAt(accEntry(state, b.id), site)
    : Infinity;
  const firstReadyAt = (state, b) => Math.min(...sites.map((site) => readyAt(state, b, site)));
  const leased = (state, b, now) => {
    const site = sites.find((candidate) => readyAt(state, b, candidate) <= now);
    acquireInState(state, b, owner, now);
    if (site === sites[0]) return { backend: b, site };
    const primary = siteEntry(accEntry(state, b.id), sites[0]);
    const failureCategory = readyAt(state, b, sites[0]) === Infinity ? "model-locked" : primary?.failureCategory ?? "cooldown";
    return { backend: b, site, switchedFrom: sites[0], failureCategory };
  };

  if (explicit && explicit !== "auto") {
    const b = BACKENDS.find((x) => x.id === explicit);
    if (!b) {
      return { error: `unknown account "${profile.account}" — pool has: ${BACKENDS.map((x) => x.id).join(", ")}` };
    }
    const st = withStateLock((state) => {
      const now = Date.now();
      const tier = getAccountTier(b, state, sites[0]);
      if (reqModel === "carbon" && sites.every((site) => getAccountTier(b, state, site) !== "ultra")) {
        return { error: `account "${b.id}" has ${tier} tier and does not support Carbon (Ultra tier required)` };
      }
      const cool = firstReadyAt(state, b);
      if (cool === Infinity) {
        return { error: `account "${b.id}" does not support model "${reqModel}" (locked: paid upgrade required)` };
      }
      if (cool > now) {
        return { error: `account "${b.id}" is in cooldown until ${new Date(cool).toISOString()}` };
      }
      const activeLease = state.leases && state.leases[b.id];
      if (activeLease && activeLease.pid !== process.pid && now - (activeLease.acquiredMs || 0) < LEASE_TTL_MS && isPidAlive(activeLease.pid)) {
        return { busyUntil: activeLease.acquiredMs + LEASE_TTL_MS, account: b.id };
      }
      const reapUntil = reapingBusyUntil(STATE_DIR, b.cdp, now);
      if (reapUntil > now) return { busyUntil: reapUntil, account: b.id };
      return leased(state, b, now);
    });
    if (st.backend) s.backend = st.backend;
    return st;
  }

  const st = withStateLock((state) => {
    const now = Date.now();
    if (s.backend) {
      const cool = firstReadyAt(state, s.backend);
      const l = state.leases && state.leases[s.backend.id];
      const busy = l && l.pid !== process.pid && now - (l.acquiredMs || 0) < LEASE_TTL_MS && isPidAlive(l.pid);
      const reapUntil = reapingBusyUntil(STATE_DIR, s.backend.cdp, now);
      const reaping = reapUntil > now;

      if (cool <= now && !busy && !reaping) {
        return leased(state, s.backend, now);
      }
      const prev = s.backend.id;
      const r = pickBackendFromState(state, prev, owner, now, reqModel, BACKENDS, STATE_DIR, sites);
      if (r.backend) {
        return leased(state, r.backend, now);
      }
      if (r.busyUntil) return { busyUntil: r.busyUntil };
      if (busy) return { busyUntil: l.acquiredMs + LEASE_TTL_MS, account: prev };
      if (reaping) return { busyUntil: reapUntil, account: prev };
      if (r.none) {
        if (allowSameBackend) {
          const same = BACKENDS.find((b) => b.id === prev);
          if (same && firstReadyAt(state, same) <= now && leasedUntil(state, same, owner, now) === 0) {
            return leased(state, same, now);
          }
        }
        return { error: reqModel === "carbon" ? "no accounts in pool with Carbon available" : "all accounts are in cooldown or busy and no sibling is free" };
      }
      return { error: `no eligible account is free; nearest reopen ${new Date(r.cooledUntil).toISOString()}` };
    }

    const r = pickBackendFromState(state, excludeId, owner, now, reqModel, BACKENDS, STATE_DIR, sites);
    if (r.backend) {
      return leased(state, r.backend, now);
    }
    if (r.busyUntil) return { busyUntil: r.busyUntil };
    if (r.none) {
      // PLUG-371: ретрай стола — исключённый аккаунт возвращаем только когда
      // свободных соседей в пуле совсем нет.
      if (allowSameBackend && excludeId) {
        const same = BACKENDS.find((b) => b.id === excludeId);
        if (same && firstReadyAt(state, same) <= now && leasedUntil(state, same, owner, now) === 0) {
          return leased(state, same, now);
        }
      }
      return { error: reqModel === "carbon" ? "no accounts in pool with Carbon available" : "account pool is empty (no enabled backends)" };
    }
    if (r.cooledUntil) {
      const brk = state.breaker ? ` (breaker: ${state.breaker.reason} on ${state.breaker.account})` : "";
      return { error: `all accounts are in cooldown; nearest reopen ${new Date(r.cooledUntil).toISOString()}${brk}` };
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
let activePromptSessionId = null;
let activeSite = null;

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
  // После отменённого обычного хода следующий prompt — новая генерация.
  // Старый AbortController уже остановит прежнюю попытку, поэтому флаг
  // сессии можно сбросить до входа в общую очередь.
  if (!task && s.cancelled) {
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
  const maxContextBytes = budgets?.maxTotalBytes ?? context?.settings.maxTotalBytes;
  const maxToolRounds = budgets?.maxToolRounds ?? webTools.MAX_TOOL_ROUNDS;
  const maxRepairRounds = budgets?.maxRepairRounds ?? context?.settings.maxRepairRounds;
  const write = context?.write;
  const newChatSites = sitesForNewChat(s);
  const autoSite = newChatSites.length === 2;
  const studioTemporary = !/^(?:0|false|no|off)$/i.test(process.env.WEB_GEMINI_AISTUDIO_TEMPORARY ?? "");
  const savedPolicy = tj?.turn.deliveryPolicy;
  // A saved summary keeps its private mode through deliveryPolicy.
  const pinnedTemporary = Boolean(s.convId && (s.temporaryChat || s.convId.startsWith("web-temp-")));
  const deliveryPolicy = {
    temporary: Boolean(savedPolicy?.temporary || pinnedTemporary),
    stopOnAccountGate: Boolean(savedPolicy?.stopOnAccountGate || pinnedTemporary ||
      newChatSites.includes("aistudio") || s.site === "aistudio" || (s.convId && s.guardAccountGate)),
  };
  const maskText = context?.settings?.maskResponse ?? webTools.maskForWeb;
  const writer = context?.writer;
  const leanReview = isLeanReview(context);
  const maxTransitions = budgets?.maxChatTransitions ?? context?.settings.maxChatTransitions ?? 0;
  const metrics = { requests: tj?.turn.sendCount ?? 0, sentChars: 0, receivedChars: 0, firstMessageChars: 0,
    ...tj?.turn.metrics };
  if (tj) tj.turn.metrics = metrics;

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
  s.cancelled = false;
  s._cancelRequested = false;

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
      const turnStarted = task?.started ?? Date.now();
      const turnDeadline = task?.deadline ?? (turnStarted + SEND_DEADLINE_MS);
      const sessionCapAt = task?.sessionCapAt ?? (turnStarted + SESSION_CAP_MS);
      let waitDeadline = Math.min(Date.now() + 130_000, turnDeadline);
      let attempts = 0;
      let stallRetries = 0;
      let refusalRetried = false;
      let pinnedRefusalRetry = false;
      let urlContextNotice = null; // { fresh, previous } после отправленного поручения про URL Context
      // Журнал размера запросов: повтор того же текста и запрос сводки отмечаются в строке.
      let lastSentMessage = null;
      let sendingSummary = false;
      const requestKind = !task ? "chat" : write ? "write" : context?.research ? "research" : context?.pin ? "review" : "task";
      let refusalReplay = null;
      const refusalRetryFits = () => !refusalRetried &&
        Date.now() + MODEL_REFUSAL_RETRY_MS < (task?.deadline ?? turnDeadline);
      const noteRefusalRetry = (site) => {
        refusalRetried = true;
        slog("driver:refusal-retry", { sessionId, site, attempt: currentAttempt });
      };
      let excludeBackendId = null;
      let lastErr = null;
      let streamedAny = false;
      let streamedAnswer = false;
      let retained = null;
      const triedAccounts = new Set();
      // Порядок перехода в auto для нового чата. accounts (по умолчанию): основной сайт на всех аккаунтах,
      // затем другой сайт. site (прежний): тот же аккаунт на другом сайте, затем следующий аккаунт.
      const accountsFirst = autoSite && profile.account === "auto" && fallbackOrder() === "accounts";
      let sitePhase = 0;
      const triedBySite = new Map(newChatSites.map((x) => [x, new Set()]));
      let phaseSwitch = null;
      let lastFailureCategory = null;

      const loggedStallEvidence = new Set();
      const recordStallEvidence = (stallEvidence) => {
        if (!stallEvidence || !stallEvidence.record) return;
        const rec = stallEvidence.record;
        const relPath = stallEvidence.path;
        const key = relPath || `${rec.attempt}-${rec.branch}`;
        if (loggedStallEvidence.has(key)) return;
        loggedStallEvidence.add(key);
        if (tj && tj.turn) {
          if (!Array.isArray(tj.turn.stallEvidence)) tj.turn.stallEvidence = [];
          if (!tj.turn.stallEvidence.some((e) => e.evidence === relPath)) {
            tj.turn.stallEvidence.push({
              attempt: rec.attempt,
              code: rec.code,
              branch: rec.branch,
              at: rec.at,
              evidence: relPath,
              snapshot: rec.snapshot,
            });
            if (!Array.isArray(tj.stallRecords)) tj.stallRecords = [];
            tj.stallRecords.push({ ...rec, evidence: relPath });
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
          statusText: page.statusText == null ? null : maskLogText(page.statusText, maskText).slice(0, 120),
          targetTextLength: page.targetTextLength,
          lastDomChangeAt: page.lastDomChangeAt,
          domIdleMs: page.domIdleMs,
          visibleTextTailChars: page.visibleTextTail ? page.visibleTextTail.length : 0,
          dialogs: (page.dialogs || []).map((d) => ({
            role: d.role,
            ariaLabel: d.ariaLabel == null ? null : maskLogText(d.ariaLabel, maskText).slice(0, 120),
          })),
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
      let initialPackage;
      let messageLimit = webTools.effectiveMessageBytes() - (write ? FILE_CAPTURE_MARKER_BYTES : 0);
      let packageOptions;

      // §7.3: состояние продолжения хода. resumedConv — ход продолжается в
      // прежнем разговоре (первая отправка — напоминание, не пакет);
      // конвертация в повторную доставку одноразовая (resumeFallbackDone).
      let resumedConv = Boolean(task?.resume?.convId);
      let convVerify = resumedConv;
      let resumeFallbackDone = false;
      let continuingReview = false;
      let recoveringReview = false;
      const readExchanges = () => journal.readExchanges(STATE_DIR, tj.sessKey, tj.turn.turnNo);
      const reviewContinuation = (checkpoint) => {
        const stored = task.resume?.pkg ?? initialPackage;
        const instruction = [
          "=== Сводка прерванного ревью ===",
          checkpoint.summary,
          "Продолжай исходную задачу с места остановки. Сверяй выводы с закреплённым деревом и сохрани договор вердикта.",
          `Осталось раундов инструментов: ${Math.max(0, maxToolRounds - budgets.toolRounds)}.`,
          task.resume && !task.resume.exact ? task.resume.instruction : "",
        ].filter(Boolean).join("\n\n");
        let message = stored.message + "\n\n" + instruction;
        let files = [...stored.files];
        if (Buffer.byteLength(message) > messageLimit) {
          if (Buffer.byteLength(instruction) > messageLimit) {
            throw new TaskTurnError("saved review summary exceeds the web textbox limit");
          }
          const spill = webTools.writeSpillPackage(UPLOADS_DIR, randomUUID(), stored.message);
          task.ownedFiles.push(spill.pkgPath);
          files = [...files, spill.pkgPath];
          message = `Прочитай исходный пакет ревью во вложении ${spill.pkgName}.\n\n` + instruction;
          if (Buffer.byteLength(message) > messageLimit) {
            throw new TaskTurnError("saved review summary exceeds the web textbox limit");
          }
        }
        const totalBytes = Buffer.byteLength(message) + files.reduce((total, file) => total + statSync(file).size, 0);
        return { ...stored, message, files, totalBytes };
      };
      const checkpointReview = (summary, reason, fromModel) => {
        const checkpoint = {
          number: (tj.turn.compaction?.number ?? 0) + 1,
          summary, reason, fromModel, toolRounds: budgets.toolRounds,
          chars: metrics.sentChars + metrics.receivedChars,
        };
        if (checkpoint.number > maxTransitions || task.signal.aborted) return false;
        const next = reviewContinuation(checkpoint);
        if (next.totalBytes > maxContextBytes - budgets.contextBytes) return false;
        tj.turn.compaction = checkpoint;
        tj.turn.deliveryPolicy = deliveryPolicy;
        tj.turn.convId = null;
        tj.turn.backendId = null;
        tj.turn.delivered = false;
        persistJournal(() => journal.saveTurn(STATE_DIR, tj.sessKey, tj.turn, true));
        resumedConv = false;
        convVerify = false;
        s.convId = null;
        packed = next;
        continuingReview = true;
        // The replacement chat may get its own URL Context notice.
        urlContextNotice = null;
        waitDeadline = Math.min(Date.now() + 130_000, task.deadline);
        const title = `Контекст сжат, продолжаю в новом чате (переход ${checkpoint.number} из ${maxTransitions})`;
        upd({ sessionUpdate: "tool_call", toolCallId: "gemini-compact-" + randomUUID(), kind: "other", title, status: "completed" });
        slog("task:context-transition", { sessionId, number: checkpoint.number, reason, fromModel, summaryChars: summary.length });
        return true;
      };
      const recoverReview = (reason) => {
        if (!leanReview || (!s.convId && !tj.turn.convId) || task.signal.aborted ||
            (tj.turn.compaction?.number ?? 0) >= maxTransitions) return false;
        const previous = tj.turn.compaction;
        const summary = previous?.fromModel ? previous.summary : summarizeExchanges(readExchanges(), context.settings.mask);
        return checkpointReview(summary, reason, previous?.fromModel ?? false);
      };
      const resumeLostReview = (reason) => {
        if (!recoverReview(reason)) throw new TaskTurnError("saved review chat could not be restored within the transition or context budget");
      };
      // Повторная доставка «продолжай»: сохранённый пакет целиком + обмены
      // хода + поручение. При переполнении лимита пакет+обмены уходят
      // spill-файлом, поручение обязано поместиться (§5.2).
      const buildRedelivery = (instruction, stored, reuseStored) => {
        const isLight = context.research && !write;
        let prior;
        try {
          prior = readExchanges()
            .map((entry) => isLight ? context.settings.maskResearch(entry.text, context.key) : context.settings.mask(entry.text))
            .filter(Boolean).join("\n");
        } catch {
          throw new TaskTurnError("recovery: saved exchange log is missing or corrupt");
        }
        if (reuseStored && !prior && Buffer.byteLength(stored.message) <= messageLimit) return stored;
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
      const redeliveryPackage = () => buildRedelivery(task.resume.instruction, task.resume.pkg, task.resume.exact);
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

      if (task) {
        task.ping("collect");
        try {
          if (task.resume) {
            // §7.3: продолжение хода — пакет берётся из записи журнала
            // (целостность проверена loadTurnPackage); diff для инструментов
            // перечитывается по записанному в ходе закреплённому SHA.
            collected = { reviewDiff: null };
            if (context.pin && !leanReview) {
              const diffs = await collectDiff(context.root, context.pin, context.settings.maxTotalBytes, task.signal);
              collected.reviewDiff = diffs.length ? Object.freeze({ stat: diffs[0].stat, patch: diffs[0].patch }) : null;
            }
            if (!resumedConv) {
              if (leanReview && tj.turn.convId) {
                resumeLostReview("resume-backend-unavailable");
              } else if (leanReview && tj.turn.compaction) {
                // This replacement was charged before sending, but never confirmed.
                packed = reviewContinuation(tj.turn.compaction);
                continuingReview = true;
              } else {
                packed = redeliveryPackage();
              }
            }
            task.packageSha256 = task.resume.pkg.packageSha256;
            slog("task:package-resume", { sessionId, packageSha256: task.packageSha256, turnNo: tj.turn.turnNo });
          } else {
            packageOptions = { ...taskAttachmentOptions(s, task), limit: messageLimit, reserveBytes: write ? FILE_CAPTURE_MARKER_BYTES : 0, isFirstTurn: !s.convId,
              studio: sitesForSession(s).includes("aistudio") };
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
                maxExtraBytes: Math.min(context.settings.maxTotalBytes - packed.totalBytes - packageOptions.reserveBytes,
                  leanReview ? context.settings.reviewAgentBytes : Infinity),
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
            initialPackage = packed;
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
          const reason = error.code ? "could not read or stage mandatory task materials" : error.message;
          throw new TaskTurnError(context.settings.mask(reason));
        }
      } else {
        packed = s.convId
          ? { message: text }
          : webTools.packFirstMessage({
            text,
            cwd: s.cwd,
            embeddedResources: attachments.embeddedResources ?? [],
            spillDir: UPLOADS_DIR,
            spillId: sessionId,
            repo: Boolean(s.cwd),
            studio: sitesForSession(s).includes("aistudio"),
          });
      }
      // Spill-пакет идёт сверх WEB_GEMINI_MAX_UPLOAD_COUNT и без проверки
      // WEB_GEMINI_MAX_UPLOAD_BYTES: это наш сгенерированный .md с материалами
      // задачи, его доставка обязательна; лимиты выше — про пользовательские
      // пути на валидации collectUploadFiles.
      if (packed?.spilledFile) uploadFiles.push(packed.spilledFile);

      while (true) {
        if (s.cancelled || task?.signal.aborted) {
          if (retained) {
            await releaseLease(retained.backend.id);
            activeBackendId = null;
          }
          return { cancelled: true };
        }
        let bound = retained ?? await bindBackend(s, sessionId, profile, accountsFirst ? {
          excludeId: triedBySite.get(newChatSites[sitePhase]),
          sites: [newChatSites[sitePhase]],
        } : {
          allowSameBackend: stallRetries > 0 || recoveringReview,
          excludeId: autoSite ? triedAccounts : excludeBackendId,
          sites: sitesForSession(s),
        });
        retained = null;
        if (accountsFirst && bound.error && sitePhase === 0 && !task?.resume?.convId) {
          // На основном сайте свободных и непробованных аккаунтов нет: дальше — другой сайт.
          sitePhase = 1;
          phaseSwitch = { switchedFrom: newChatSites[0], failureCategory: lastFailureCategory ?? "cooldown" };
          continue;
        }
        if (accountsFirst && phaseSwitch && bound.backend) {
          bound = { ...bound, ...phaseSwitch };
          phaseSwitch = null;
        }
        if (bound.error) {
          if (task?.resume?.convId && s.convId && !resumeFallbackDone) {
            // Прежний backend недоступен — повторная доставка в новый чат.
            if (leanReview) {
              resumeLostReview("backend-unavailable");
              s.backend = null;
              recoveringReview = true;
            } else switchToRedelivery("backend-unavailable");
            continue;
          }
          slog("bind:error", { sessionId, error: bound.error });
          throw lastErr ?? new Error(bound.error);
        }
        if (bound.busyUntil) {
          task?.ping("queue");
          if (s.cancelled || task?.signal.aborted) return { cancelled: true };
          if (Date.now() >= waitDeadline) {
            throw new Error(`account "${bound.account || "picked"}" is busy until ${new Date(bound.busyUntil).toISOString()}`);
          }
          slog("bind:busy", { sessionId, account: bound.account, busyUntil: new Date(bound.busyUntil).toISOString() });
          const wakeAt = Math.min(Date.now() + Math.max(bound.busyUntil - Date.now() + 500, 3000), Date.now() + 15_000);
          while (!s.cancelled && !task?.signal.aborted && Date.now() < wakeAt) await sleep(500);
          continue;
        }
        if (s.cancelled || task?.signal.aborted || Date.now() >= (task?.deadline ?? turnDeadline)) {
          if (bound.backend) await releaseLease(bound.backend.id);
          activeBackendId = null;
          if (s.cancelled || task?.signal.aborted) return { cancelled: true };
          throw new TaskTurnError("deadline exceeded");
        }

        const { backend, site } = bound;
        activeBackendId = backend.id;
        activeSite = site;
        const viaStudio = site === "aistudio" || bound.switchedFrom === "aistudio";
        deliveryPolicy.temporary ||= viaStudio && studioTemporary;
        deliveryPolicy.stopOnAccountGate ||= viaStudio || deliveryPolicy.temporary;
        const { temporary, stopOnAccountGate } = deliveryPolicy;
        const windowed = newChatSites.includes("aistudio") || site === "aistudio" || temporary;
        if (bound.switchedFrom) {
          notifySiteSwitch(upd, sessionId, backend, bound.switchedFrom, site, bound.failureCategory, temporary);
        }
        activePromptSessionId = sessionId;
        const abortCtrl = new AbortController();
        activeAbort = { abort: (reason = "deadline") => abortCtrl.abort(reason || "deadline") };

        const renew = setInterval(() => {
          try {
            withStateLock((state) => {
              if (state.leases && state.leases[backend.id] && state.leases[backend.id].pid === process.pid) {
                state.leases[backend.id].acquiredMs = Date.now();
              }
            });
          } catch {}
        }, 60_000);
        renew.unref?.();

        const mappedThinking = normalizeThinking(profile.thinking);
        // Драйвер AI Studio закрыл вкладку, где генерацию не удалось остановить: разговор забывается сразу.
        const forgetClosedConversation = (e) => {
          if (!task && e?.conversationClosed && (!e.convId || s.convId === e.convId)) {
            s.convId = null;
            s.backend = null;
          }
        };
        currentAttempt = attempts + 1;
        if (tj) tj.currentAttempt = currentAttempt;
        const attempt = (async () => {
          try {
            const sendWebPrompt = task && FAKE ? fakeTaskReply : getDriver(site).sendPrompt;
            // PLUG-291: пользовательские файлы идут веб-вложениями первой
            // отправкой попытки (перед вставкой текста, без insertText);
            // при ротации на новый чат файлы прикладываются заново.
            let filesPending = task ? (resumedConv ? null : [...packed.files]) : uploadFiles.length ? uploadFiles.slice() : null;
            let delivered = resumedConv;
            const toolLimit = Math.min(taskToolLimits(context).resultBytes, webTools.effectiveMessageBytes());
            const contract = task ? taskInstruction(context) : "";
            // §3 Tool Loop: все раунды — в том же convId на том же бэкенде,
            // лиз удерживается до конца хода.
            const sendOnce = async (message, canRepack = true, verifyPin = false) => {
              const originalMessage = message;
              const payloadChars = message.length;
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
              const countDelivery = () => {
                // Attachment size from the file system: metrics must not read
                // or fail on files before the driver reports their delivery.
                const attachedChars = task ? (filesPending ?? []).reduce((total, file) => {
                  try { return total + statSync(file).size; } catch { return total; }
                }, 0) : 0;
                if (!metrics.requests) metrics.firstMessageChars = payloadChars + (delivered ? 0 : attachedChars);
                metrics.requests++;
                metrics.sentChars += message.length + attachedChars;
              };
              const reserveDelivery = () => {
                if (outboundBytes > maxContextBytes - budgets.contextBytes) {
                  throw new TaskTurnError(task.resume
                    ? "recovery: saved task context exceeds remaining byte budget"
                    : "outgoing task context exceeds byte budget");
                }
                countDelivery();
                // Persist before the driver can upload files or submit text.
                budgets.contextBytes += outboundBytes;
                tj.turn.deliveryPolicy = deliveryPolicy;
                tj.turn.sendCount = (tj.turn.sendCount ?? 0) + 1;
                persistJournal();
                task.ping("delivery");
              };
              if (task) reserveDelivery();
              // Строка журнала размера на каждую фактическую отправку (§ журнал размера запросов).
              const convBefore = s.convId && s.requestStats?.convId === s.convId ? s.requestStats : null;
              const attachedSize = (filesPending ?? []).reduce((total, file) => {
                try { return total + statSync(file).size; } catch { return total; }
              }, 0);
              const requestBase = {
                sessionId, kind: requestKind, task: Boolean(task), site, account: backend.id, model: profile.model,
                thinking: mappedThinking, attempt: currentAttempt, convRequest: (convBefore?.requests ?? 0) + 1,
                transition: tj?.turn.compaction?.number ?? 0, chars: message.length, attachedChars: attachedSize,
                convSentChars: convBefore?.sentChars ?? 0, convReceivedChars: convBefore?.receivedChars ?? 0,
                convHistoryKnown: !s.convId || Boolean(convBefore),
                retry: message === lastSentMessage || pinnedRefusalRetry || verifyPin,
                summaryRequest: sendingSummary, afterTransition: Boolean(continuingReview && !s.convId),
              };
              lastSentMessage = message;
              let requestStarted = Date.now();
              let requestLogged = false;
              const logRequest = ({ error = null, res = null, driverRetryFollows = false } = {}) => {
                const meta = res?.meta ?? error?.aistudioMeta ?? null;
                const tokens = meta?.tokens ?? null;
                try {
                  appendRequest(STATE_DIR, {
                    ...requestBase,
                    tokensBefore: tokens?.before, tokensAfter: tokens?.after, tokensSaturated: tokens?.saturated,
                    durationMs: Date.now() - requestStarted, generationSeconds: meta?.generationSeconds,
                    receivedChars: res ? String(res.rawText || res.text || "").length : undefined,
                    outcome: error ? (error.code || "error") : "ok",
                    category: error ? classifyFailure(error, null, site).category : undefined,
                    driverRetryFollows,
                  }, { maxBytes: metricsLimits().maxBytes });
                } catch (logError) {
                  slog("metrics:request-log-error", { error: String(logError?.message || logError).slice(0, 120) });
                }
              };
              slog("driver:send", {
                sessionId,
                account: backend.id,
                site,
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
                  streamedAny = true;
                  upd({
                    sessionUpdate: "agent_thought_chunk",
                    content: { type: "text", text: delta },
                  });
                }
              };
              const expectedConvId = s.convId;
              const studioChunks = [];
              let emittedAnswer = false;
              const publishAnswer = (chunk) => {
                if (!chunk || s.cancelled || s.activeGen !== gen) return;
                emittedAnswer = true;
                streamedAnswer = true;
                streamedAny = true;
                upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
              };
              const request = {
                prompt: message,
                model: profile.model,
                thinking: mappedThinking,
                convId: s.convId,
                isNewChat: !s.convId,
                headless: windowed ? "xvfb" : HEADLESS,
                stopOnAccountGate,
                temporary: Boolean(temporary),
                profile: backend.profileDir || backend.profile || backend.id,
                cdpPort: backend.cdp,
                strict: true,
                strictModel: true,
                signal: abortCtrl.signal,
                files: filesPending,
                ...(site === "aistudio" ? { fileMode: s.aistudioFiles || process.env.WEB_GEMINI_AISTUDIO_FILES || "inline" } : {}),
                sessionId,
                downloadsDir: task ? null : DOWNLOADS_DIR,
                requireFullDelivery: Boolean(task),
                onSubmitted: task ? () => task.ping("generation") : null,
                ...(site === "aistudio" ? {
                  beforeRetry: (failed) => {
                    // Неудачная попытка внутри драйвера — отдельная строка; следующая отправка — повтор.
                    logRequest({ error: failed ?? { code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" }, driverRetryFollows: true });
                    requestBase.retry = true;
                    requestStarted = Date.now();
                    if (task) reserveDelivery();
                  },
                } : {}),
                shouldCancel: () => {
                  if (s.cancelled || s._cancelRequested) return "cancelled";
                  if (abortCtrl.signal.aborted && abortCtrl.signal.reason === "deadline") return "deadline";
                  if (task?.signal?.aborted && task?.signal?.reason === "deadline exceeded") return "deadline";
                  if (abortCtrl.signal.aborted || task?.signal?.aborted || s.activeGen !== gen) return "cancelled";
                  return false;
                },
                onEvent: (event) => {
                  const message = typeof event?.msg === "string" ? event.msg : "";
                  if (event?.kind !== "capacity-retry" && !message.startsWith("AI Studio: файлы ")) return;
                  const toolCallId = `aistudio-${gen}-${randomUUID()}`;
                  upd({
                    sessionUpdate: "tool_call",
                    toolCallId,
                    kind: "other",
                    title: message.split(". Они")[0],
                    status: "in_progress",
                  });
                  upd({
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    status: "completed",
                    content: [{ type: "content", content: { type: "text", text: message } }],
                  });
                  slog(event?.kind === "capacity-retry" ? "aistudio:retry" : "aistudio:drive-warning", { sessionId, account: backend.id });
                },
                attempt: attempts + 1,
                maskText,
                backend: backend,
                accountId: backend.id,
                tier: backend.tier,
                stateDir: STATE_DIR,
                screenshotDir: (tj && tj.sessKey && tj.turn)
                  ? journal.turnDir(STATE_DIR, tj.sessKey, tj.turn.turnNo)
                  : join(STATE_DIR, "screenshots"),
                // §7.3: проверяемое восстановление — драйвер подтверждает,
                // что страница осталась тем же разговором.
                verifyConversation: convVerify || verifyPin,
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
                    streamedAny = true;
                    upd({
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: delta },
                    });
                  }
                },
                onChunk: task ? null : site === "aistudio" ? (chunk) => studioChunks.push(chunk) : publishAnswer,
              };
              const openSearchToolCalls = [];
              let res;
              try {
                s.geminiTurnCount = (s.geminiTurnCount ?? 0) + 1;
                if (!task) countDelivery();
                res = await sendWebPrompt(request);
                metrics.receivedChars += String(res?.rawText || res?.text || "").length;
                s.requestStats = {
                  convId: res?.convId || s.convId || null,
                  requests: requestBase.convRequest,
                  sentChars: requestBase.convSentChars + requestBase.chars + requestBase.attachedChars,
                  receivedChars: requestBase.convReceivedChars + String(res?.rawText || res?.text || "").length,
                };
                flushThoughts();

                const isCancelled = s.cancelled || abortCtrl.signal.aborted || task?.signal.aborted;
                const rawAnswer = typeof res?.rawText === "string" ? res.rawText.trim() : "";
                if (!isCancelled) {
                  if (verifyPin && res?.convId && res.convId !== expectedConvId) {
                    const lost = new Error("could not retry in the existing web conversation");
                    lost.code = "WEB_GEMINI_CONVERSATION_LOST";
                    throw lost;
                  }
                  const studioText = studioChunks.join("");
                  if (isModelRefusal(rawAnswer || res?.text || studioText || res) || isModelRefusal(studioText)) {
                    throw modelRefusalError();
                  }
                  publishAnswer(studioText);
                }
                requestLogged = true;
                logRequest({ res });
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
                if (!requestLogged) {
                  requestLogged = true;
                  logRequest({ error, res });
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
                if (site === "aistudio" && error.code === URL_CONTEXT_CODE && error.convId && !urlContextNotice &&
                    !emittedAnswer && !s.cancelled && !abortCtrl.signal.aborted && !task?.signal.aborted) {
                  // Разговор цел: одно короткое поручение в той же вкладке (Rerun повторил бы тот же запрос).
                  urlContextNotice = {
                    fresh: !expectedConvId,
                    previous: { convId: s.convId, backend: s.backend, delivered, turnConvId: tj?.turn.convId, turnDelivered: tj?.turn.delivered },
                  };
                  slog("aistudio:url-context", { sessionId, account: backend.id, fresh: urlContextNotice.fresh });
                  s.convId = error.convId;
                  s.site = site;
                  s.backend = backend;
                  s.guardAccountGate = stopOnAccountGate;
                  s.temporaryChat = temporary;
                  filesPending = null;
                  if (task) {
                    delivered = true;
                    Object.assign(tj.turn, { delivered: true, site, convId: error.convId, backendId: backend.id, guardAccountGate: stopOnAccountGate });
                    persistJournal();
                  }
                  return sendOnce(URL_CONTEXT_NOTICE, false);
                }
                if (error.code === URL_CONTEXT_CODE && urlContextNotice?.fresh) {
                  // Повтор не помог в чате, который открыла эта же попытка: это сбой сайта. Разговор не
                  // продолжаем, чтобы в auto сработал переход на другой сайт по обычным правилам.
                  const { previous } = urlContextNotice;
                  s.convId = previous.convId;
                  s.backend = previous.backend;
                  delivered = previous.delivered;
                  if (task) {
                    tj.turn.convId = previous.turnConvId ?? null;
                    tj.turn.delivered = previous.turnDelivered;
                    persistJournal();
                  }
                }
                if (!task && expectedConvId && error.code === MODEL_REFUSAL_CODE && !emittedAnswer && refusalRetryFits()) {
                  pinnedRefusalRetry = true;
                  noteRefusalRetry(site);
                  await delay(MODEL_REFUSAL_RETRY_MS, undefined, { signal: abortCtrl.signal });
                  if (s.convId !== expectedConvId) throw error;
                  return sendOnce(originalMessage, false, true);
                }
                // §7.3: сохранённый разговор недоступен (редирект на новый
                // чат) — одноразовая конвертация в повторную доставку
                // сохранённого пакета с обменами хода.
                if (task && !leanReview && resumedConv && error.code === "WEB_GEMINI_CONVERSATION_LOST" && !resumeFallbackDone) {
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
                    if (continuingReview) {
                      packed = reviewContinuation(tj.turn.compaction);
                    } else if (task.resume) {
                      // Повторная доставка собирается из сохранённого пакета —
                      // перепаковывается под новый лимит только её обёртка.
                      packed = redeliveryPackage();
                    } else if (refusalReplay) {
                      packed = buildRedelivery("", refusalReplay, true);
                    } else {
                      packed = packTask(context, collected, { ...packageOptions, limit: messageLimit });
                      if (packed.agentDeliveryLimited) task.ping("fast_agent_delivery_limit");
                      if (task.journal) {
                        journal.stageTurnPackage(STATE_DIR, task.journal.sessKey, task.journal.turn, packed);
                      }
                      initialPackage = packed;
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
              filesPending = null;
              if (task) delivered = true;
              convVerify = false;
              if (res && res.convId) {
                s.convId = res.convId;
                s.site = site;
                s.guardAccountGate = stopOnAccountGate;
                s.temporaryChat = temporary;
                s.backend = backend;
              }
              if (tj && res) {
                const reply = res.rawText?.trim() ? res.rawText : res.text;
                if (reply && (!write || fileEnvelope.isFileToolReply(reply))) {
                  recordExchange({ kind: "reply", text: context.settings.mask(reply) });
                }
                tj.turn.delivered = true;
                if (res.convId) {
                  tj.turn.site = site;
                  tj.turn.guardAccountGate = stopOnAccountGate;
                  tj.turn.convId = res.convId;
                  tj.turn.backendId = backend.id;
                }
                persistJournal();
                if (res.convId) persistJournal(() => journal.saveSessionRecord(STATE_DIR, tj.entry, { site, guardAccountGate: stopOnAccountGate, temporaryChat: temporary, convId: res.convId, backendId: backend.id, geminiTurnCount: s.geminiTurnCount }));
              }
              if (!task) emitGenerated(res);
              // Признаки драйвера AI Studio без текста: повторы, дубль сообщения, расхождение копии.
              const studioMeta = site === "aistudio" && res?.meta ? {
                retries: res.meta.retries, duplicatedUserMessage: res.meta.duplicatedUserMessage || undefined,
                copyMismatch: res.meta.copyMismatch || undefined, textSource: res.textSource,
                generationSeconds: res.meta.generationSeconds,
              } : undefined;
              slog("driver:done", { sessionId, convId: s.convId || null, streamedAny, ...(studioMeta ? { aistudio: studioMeta } : {}) });
              return res;
            };
            const compactBeforeFollowUp = async (toolResults) => {
              const previous = tj.turn.compaction;
              if (!s.convId || (previous?.number ?? 0) >= maxTransitions) return toolResults;
              const { compactAfterChars, compactAfterRounds } = context.settings;
              const chars = metrics.sentChars + metrics.receivedChars - (previous?.chars ?? 0);
              const rounds = budgets.toolRounds - (previous?.toolRounds ?? 0);
              if (!(compactAfterChars && chars >= compactAfterChars) && !(compactAfterRounds && rounds >= compactAfterRounds)) return toolResults;
              const request = summaryRequest(toolResults);
              const original = task.resume?.pkg ?? initialPackage;
              if (Buffer.byteLength(request) + original.totalBytes + 12_000 > maxContextBytes - budgets.contextBytes) return toolResults;
              sendingSummary = true;
              let response;
              try {
                response = await sendOnce(request);
              } finally {
                sendingSummary = false;
              }
              const summary = extractSummary(response, context.settings.mask);
              const fallback = () => summarizeExchanges(readExchanges(), context.settings.mask);
              if (!checkpointReview(summary ?? (previous?.fromModel ? previous.summary : fallback()),
                "threshold", Boolean(summary || previous?.fromModel))) return toolResults;
              delivered = false;
              filesPending = [...packed.files];
              return packed.message;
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
                beforeFollowUp: leanReview ? compactBeforeFollowUp : null,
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
          const limit = task ? task.deadline : turnDeadline;
          attemptDeadlineIsCap = limit >= sessionCapAt;
          const rem = limit - Date.now();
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
          // AI Studio keeps the lease until the driver has left the page (upload/cleanup may be in flight),
          // but a hung browser must not keep the turn open forever.
          await Promise.race([attempt.catch(forgetClosedConversation), sleep(site === "aistudio" ? STUDIO_STOP_WAIT_MS : 15_000)]);
          await releaseLease(backend.id);
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          return { cancelled: true };
        }
        if (outcome === "deadline") {
          abortCtrl.abort("deadline");
          const stopped = attempt.then(() => null, (e) => { forgetClosedConversation(e); return e; });
          const attemptErr = await Promise.race([stopped, sleep(site === "aistudio" ? STUDIO_STOP_WAIT_MS : 15_000)]);
          if (attemptErr && (attemptErr.cancelReason === "deadline" || attemptErr.code === "ARGON_CANCELLED") && attemptErr.stallEvidence) {
            recordStallEvidence(attemptErr.stallEvidence);
          }
          await releaseLease(backend.id);
          activeBackendId = null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          throw new Error(`turn exceeded ${attemptDeadlineIsCap ? `${SESSION_CAP_MS / 3600000}h session cap` : `${SEND_DEADLINE_MS / 60000}min deadline`}`);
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
          if (!task && !pinnedRefusalRetry && (err?.code === "WEB_GEMINI_CONVERSATION_LOST" || err?.conversationClosed)) {
            // Синтетический convId привязан к вкладке AI Studio. После её
            // потери следующий ход должен открыть новый временный чат.
            s.convId = null;
            s.backend = null;
          }
          if (err?.stallEvidence) {
            recordStallEvidence(err.stallEvidence);
          }
          lastErr = err;
          const dialogText = err?.dialogText ?? (/unknown dialog/i.test(err?.message ?? "") ? err.message : null);
          const diagnostic = dialogText ? dialogDiagnostic(dialogText, site, maskText) : null;
          const errorMessage = diagnostic?.excerpt ?? maskLogText(err?.message ?? String(err), maskText).slice(0, 300);
          slog("driver:error", {
            sessionId, account: backend.id, site,
            ...(diagnostic ? { dialog: diagnostic } : { error: task ? "task request failed" : errorMessage }),
            code: err?.code,
          });
          if (err && (err.code === "WEB_GEMINI_CANCELLED" || err.code === "ARGON_CANCELLED" || err.code === "ABORT_ERR" || err.name === "AbortError")) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            return { cancelled: true };
          }
          // PLUG-281: oversized prompt is the caller's error, not the
          // account's — release the lease, never probe/rotate/cool down.
          if (err instanceof TaskTurnError || isStudioSizeError(err) || (err && ["WEB_GEMINI_PROMPT_TOO_LARGE", "ARGON_PROMPT_TOO_LARGE", "WEB_GEMINI_DELIVERY_FAILED"].includes(err.code))) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            if (task && !(err instanceof TaskTurnError) && !isStudioSizeError(err)) throw new TaskTurnError("mandatory task context could not be delivered to the web model");
            throw err;
          }
          let cls = classifyFailure(err, null, site);
          const hint = site === "gemini" && cls.category === "transient"
            ? await (task ? Promise.race([probeAuthHint(backend, site), task.aborted.then(() => null)]) : probeAuthHint(backend, site))
            : null;
          if (hint) {
            err.authHint = hint;
            cls = classifyFailure(err, hint, site);
          }
          const deadlineReached = Date.now() >= (task?.deadline ?? turnDeadline);
          if (s.cancelled || task?.signal.aborted || deadlineReached) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            if (task?.signal.reason === "deadline exceeded" || deadlineReached) throw new TaskTurnError("deadline exceeded");
            return { cancelled: true };
          }
          if (cls.category === "unknown-dialog") {
            const isPinned = Boolean(s.convId || streamedAny);
            const isWave = checkDialogWave(dialogText ?? err.message, backend.id, Date.now(), STATE_DIR, site, maskText);
            if (isWave) {
              cls.untilMs = 0;
              cls.parkedReason = null;
            }
            if (isPinned) {
              cls.untilMs = 0;
              cls.parkedReason = null;
              cls.rotatable = false;
              const text120 = diagnostic?.excerpt ?? "account dialog";
              const next = new Error("unknown dialog: " + text120);
              next.code = "WEB_GEMINI_UNKNOWN_DIALOG";
              next.stallEvidence = err.stallEvidence;
              next.dialogText = err.dialogText || text120;
              err = next;
            }
          }
          const deadlineError = /deadline|^AbortError$/i.test(err?.code ?? "") ||
            err?.name === "AbortError" || /deadline exceeded/i.test(err?.message ?? "");
          const refused = cls.category === "model-refusal";
          let retryRefusal = refused && (task || !s.convId) && !streamedAnswer && !deadlineError && refusalRetryFits();
          let recoveredReview = false;
          try {
            if (retryRefusal && task && s.convId) {
              if (leanReview) {
                // A confirmed chat needs a counted replacement. A refusal on the
                // first send of an already counted replacement just retries it.
                retryRefusal = recoverReview("model-refusal");
              } else if (resumedConv) {
                switchToRedelivery("model-refusal");
              } else {
                refusalReplay = packed;
                packed = buildRedelivery("", refusalReplay, true);
                s.convId = null;
                s.backend = null;
                tj.turn.convId = null;
                persistJournal();
              }
            }
            if (!retryRefusal && !deadlineError && ["model-refusal", "transient", "conversation-lost", "rate-limit",
              "model-locked", "model-unavailable", "url-context"].includes(cls.category)) {
              recoveredReview = recoverReview(cls.category);
            }
          } catch (replayError) {
            await releaseLease(backend.id);
            activeBackendId = null;
            activeAbort = null;
            activeAttempt = null;
            activePromptSessionId = null;
            throw replayError;
          }
          if (retryRefusal) {
            noteRefusalRetry(site);
            retained = { backend, site };
            attempts += 1;
            const retryAt = Date.now() + MODEL_REFUSAL_RETRY_MS;
            while (!s.cancelled && !task?.signal.aborted && Date.now() < retryAt) {
              await sleep(Math.min(200, retryAt - Date.now()));
            }
            continue;
          }
          const canFallback = autoSite && !s.convId && !streamedAnswer && !deadlineError &&
            (recoveredReview || cls.rotatable || refused || ["upload-consent", "permission", "url-context"].includes(cls.category));
          // При accountsFirst новый чат (и переход ревью со сводкой) идёт на основной сайт следующего аккаунта.
          const alternateSite = canFallback && !accountsFirst && (recoveredReview || site === newChatSites[0])
            ? newChatSites.find((candidate) => candidate !== site) : undefined;
          const cooled = await settleBackend(backend.id, sessionId, cls.untilMs, task ? "task request failed" : hint || errorMessage,
            cls.parkedReason, cls.lockedModel, LEDGER_FILE, LOCK_FILE, { site, alternateSite, model: profile.model, category: cls.category });
          activeBackendId = cooled === "retained" ? backend.id : null;
          activeAbort = null;
          activeAttempt = null;
          activePromptSessionId = null;
          attempts += 1;
          if (accountsFirst) {
            if (!canFallback) throw err;
            triedBySite.get(site).add(backend.id);
            lastFailureCategory = cls.category;
            s.backend = null;
            continue;
          }
          if (autoSite) {
            if (!canFallback || (cooled !== "retained" && profile.account !== "auto")) throw err;
            if (cooled === "retained") {
              retained = { backend, site: alternateSite, switchedFrom: site, failureCategory: cls.category };
            } else {
              triedAccounts.add(backend.id);
              s.backend = null;
            }
            continue;
          }
          if (deadlineError || cooled === "breaker") throw err;
          if (recoveredReview) {
            recoveringReview = true;
            excludeBackendId = backend.id;
            s.backend = null;
            continue;
          }

          const isStalled = Boolean(
            err && (err.code === "WEB_GEMINI_STALLED" || err.code === "ARGON_STALLED" || /generation stalled|stalled generation/i.test(err.message || ""))
          );

          // PLUG-371: один авторетрай в рамках хода при stalled, если остаётся >25% бюджета SEND_DEADLINE.
          // При s.convId ретрай запрещён — рестарт tool-loop ушёл бы в чужой начатый разговор.
          const remainingPhaseBudget = (turnStarted + SEND_DEADLINE_MS) - Date.now();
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
              excludeBackendId = backend.id;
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
        let stallRecord = tj?.stallRecords?.at(-1) || null;
        if (!stallRecord && tj?.turn?.stallEvidence?.length) {
          const lastEv = tj.turn.stallEvidence.at(-1);
          if (lastEv && (currentAttempt === 0 || lastEv.attempt === currentAttempt)) {
            try {
              const fullEvPath = join(STATE_DIR, lastEv.evidence);
              stallRecord = JSON.parse(readFileSync(fullEvPath, "utf8"));
              stallRecord.evidence = lastEv.evidence;
            } catch {}
          }
        }
        if (stallRecord && (currentAttempt === 0 || stallRecord.attempt !== currentAttempt)) {
          stallRecord = null;
        }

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
        const isDeadline = task.signal.reason === "deadline exceeded" || err?.cancelReason === "deadline" || /turn exceeded.*deadline|turn exceeded.*cap/i.test(err?.message || "");

        const maskFn = (task && context?.settings?.maskResponse) ? context.settings.maskResponse : webTools.maskForWeb;
        let reason;
        if (err?.message?.startsWith("recovery_required:")) {
          reason = err.message;
        } else if (isStalled) {
          const branch = stallRecord?.branch ?? "target-lost";
          reason = formatStallOutcomeReason(branch, stallRecord, maskFn);
        } else if (isStreamTimeout) {
          reason = formatStallOutcomeReason("cap", stallRecord, maskFn);
        } else if (isNoStart) {
          reason = formatStallOutcomeReason("no-start", stallRecord, maskFn);
        } else if (err?.code === MODEL_REFUSAL_CODE) {
          reason = err.message;
        } else if (isDialogError) {
          reason = formatStallOutcomeReason("dialog", stallRecord, maskFn);
        } else if (isDeadline) {
          if (stallRecord || task.stage === "generation") {
            reason = formatStallOutcomeReason("deadline", stallRecord, maskFn);
          } else {
            reason = "deadline exceeded";
          }
        } else {
          reason = err instanceof TaskTurnError || isStudioSizeError(err) ? err.message : "web model request failed at " + task.stage;
        }
        if (tj && reason.startsWith("recovery_required:")) tj.turn.recoveryRequired = true;
        await task.finish("failed", reason);
        turnError(id, "failed", reason, task.stage, isStudioSizeError(err) || err?.code === MODEL_REFUSAL_CODE ? err.code : undefined);
      } else if (isStudioSizeError(err) || err?.code === MODEL_REFUSAL_CODE) {
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: err.message, data: { driverCode: err.code } } });
      } else if (err && (err.code === "WEB_GEMINI_PROMPT_TOO_LARGE" || err.code === "ARGON_PROMPT_TOO_LARGE")) {
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: err.message } });
      } else {
        const hint = err.authHint;
        const msg = hint ? `${hint}\n\n(driver error: ${err.message})` : `Gemini web driver error: ${err.message}`;
        out({ jsonrpc: "2.0", id, error: { code: -32000, message: msg } });
      }
    }
  } finally {
    slog("prompt:metrics", { sessionId, ...metrics, transitions: tj?.turn.compaction?.number ?? 0 });
    if (task && s.activeTask === task) s.activeTask = null;
  }
}

/* ---------- shutdown handlers ---------- */
let isExiting = false;
async function cleanShutdown() {
  if (isExiting) return;
  isExiting = true;
  clearInterval(ppidWatch);
  try {
    const tasks = [...new Set([...sessions.values()].map((session) => session.activeTask).filter(Boolean))];
    for (const task of tasks) task.stop("cancelled");
    if (activeAbort) {
      activeAbort.abort("cancelled");
    }
    const pending = [activeAttempt, ...tasks.map((task) => task.applying)].filter(Boolean);
    if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        sleep(activeSite === "aistudio" ? 60_000 : 12_000),
      ]);
    }
    if (activeBackendId) {
      await releaseLease(activeBackendId);
      activeBackendId = null;
    }
    await cleanupOwnBrowserGroups();
  } catch {}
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

function taskSessionsForWorktree(fingerprint) {
  if (!fingerprint) return [];
  return journal.listSessionRecords(STATE_DIR).filter((entry) =>
    entry.record?.version === journal.JOURNAL_VERSION &&
    entry.record.threadId === BB_THREAD_ID && journal.fingerprintEqual(entry.record.fingerprint, fingerprint));
}

// Журнал размера запросов: срок хранения и предел файла из inner-agent.json
// (state.metricsRetentionMs, state.metricsMaxBytes) или переменных окружения.
let metricsLimitsCache = null;
function metricsLimits() {
  if (metricsLimitsCache) return metricsLimitsCache;
  let settings = null;
  try { settings = loadSettings(STATE_DIR, null); } catch {}
  const env = (name) => Number.isSafeInteger(Number(process.env[name])) && Number(process.env[name]) > 0 ? Number(process.env[name]) : undefined;
  metricsLimitsCache = {
    retentionMs: env("WEB_GEMINI_METRICS_RETENTION_MS") ?? settings?.metricsRetentionMs ?? DEFAULT_METRICS_RETENTION_MS,
    maxBytes: env("WEB_GEMINI_METRICS_MAX_BYTES") ?? settings?.metricsMaxBytes ?? DEFAULT_METRICS_MAX_BYTES,
  };
  return metricsLimitsCache;
}

function loadSettingsRetention(projectId) {
  try {
    return loadSettings(STATE_DIR, projectId).stateRetentionMs;
  } catch {
    return 86_400_000;
  }
}

// Разговор можно восстановить только на прежнем backend: запись должна
// указывать живой аккаунт пула вне cooldown. Смена backend — повторная
// доставка пакета в новый чат (§7.3), а не продолжение convId.
function convBackendUsable(backendId, site) {
  const b = BACKENDS.find((x) => x.id === backendId);
  if (!b) return false;
  try {
    const state = loadState();
    return siteReadyAt(accEntry(state, b.id), site) <= Date.now();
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
        return { errorOutcome: "not_started", reason: STUDIO ? WRITE_REFUSED : "accept-edits is required to resume the saved file task" };
      }
      const pkg = journal.loadTurnPackage(stateDir, saved.key, candidate);
      if (!pkg.ok) {
        journal.completeTurn(stateDir, saved.key, candidate, { outcome: "failed", reason: "recovery: " + pkg.reason });
        return { errorOutcome: "failed", reason: "recovery: " + pkg.reason };
      }
      task.restoreDeadline(candidate);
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
      site: session.site ?? PRIMARY_SITE,
      siteMode: session.siteMode,
      aistudioFiles: session.aistudioFiles,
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
    profile: { model: session.model, thinking: session.thinking, account: session.account },
    deadlineAt: task.deadline,
    sessionCapAt: task.sessionCapAt,
    budgetLimits: {
      maxTotalBytes: context.settings.maxTotalBytes,
      maxToolRounds: webTools.MAX_TOOL_ROUNDS,
      maxChatTransitions: context.settings.maxChatTransitions,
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
    if (STUDIO && (SESSION_ACCESS === "write" || resultPaths(text))) throw new TaskTurnError(WRITE_REFUSED);
    if (task.mode === "write" && readOnlyConversation(session)) {
      throw new TaskTurnError(readOnlyConversation(session));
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
      });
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
      // convId восстанавливается только на прежнем backend вне cooldown;
      // иначе ход получает повторную доставку сохранённого пакета в новый чат.
      const savedSite = turn.site ?? "gemini";
      if (!turn.deliveryPolicy) {
        // Old turns only recorded the site after the first response. Protect
        // delivery for legacy Studio turns even when the policy is unknown.
        const temporary = turn.convId?.startsWith("web-temp-") ||
          (turn.site ?? session.journal.record.site) === "aistudio";
        turn.deliveryPolicy = { temporary, stopOnAccountGate: temporary || Boolean(turn.guardAccountGate) };
      }
      const useConv = Boolean(turn.convId) && (!context.write || savedSite === "gemini") && convBackendUsable(turn.backendId, savedSite);
      const isLightResearch = context.research && !context.write;
      task.resume = {
        convId: useConv ? turn.convId : null, pkg: plan.pkg, exact: plan.exact,
        instruction: plan.exact
          ? (isLightResearch ? "Продолжай выполнение задачи." : "Continue the original task from the saved package.")
          : (isLightResearch ? context.settings.maskResearch(filterServiceLines(text), context.key) : context.settings.mask(text)),
      };
      session.convId = task.resume.convId;
      session.site = useConv ? savedSite : null;
      session.guardAccountGate = useConv && turn.deliveryPolicy.stopOnAccountGate;
      session.temporaryChat = useConv && turn.deliveryPolicy.temporary;
      session.backend = useConv ? BACKENDS.find((b) => b.id === turn.backendId) : null;
      slog("task:resume", { sessionId, turnNo: plan.turn.turnNo, attempt: plan.turn.attempts?.at(-1)?.n, convId: useConv ? plan.turn.convId : null });
    }
    if (Date.now() >= task.deadline) task.stop("deadline exceeded");
    task.signal.throwIfAborted();
    await runPrompt(msg.id, sessionId, text, { task, context, blocks, materials: plan.materials });
  } catch (error) {
    const outcome = error.outcome ?? (task.journal ? "failed" : "not_started");
    const reason = task.signal.reason ?? (error.code ? "invalid task input or working directory" : error.message);
    await task.finish(outcome, reason);
    turnError(msg.id, outcome, reason);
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
    convId: entry.record.convId ?? null,
    site: entry.record.site ?? "gemini",
    guardAccountGate: Boolean(entry.record.guardAccountGate),
    temporaryChat: Boolean(entry.record.temporaryChat),
    siteMode: entry.record.siteMode ?? defaultSiteMode(),
    account: entry.record.account ?? "auto",
    aistudioFiles: entry.record.aistudioFiles ?? (process.env.WEB_GEMINI_AISTUDIO_FILES || "inline"),
    backend: BACKENDS.find((b) => b.id === entry.record.backendId) ?? null,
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
  if (!s?.journal) return;
  try {
    journal.saveSessionRecord(STATE_DIR, s.journal, { model: s.model, thinking: s.thinking, account: s.account, siteMode: s.siteMode, aistudioFiles: s.aistudioFiles,
      convId: s.convId, backendId: s.convId ? s.backend?.id : null });
  } catch {}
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
    siteMode: defaultSiteMode(),
    account: "auto",
    backend: null,
    aistudioFiles: process.env.WEB_GEMINI_AISTUDIO_FILES || "inline",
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
    siteMode: defaultSiteMode(),
    account: "auto",
    backend: null,
    aistudioFiles: process.env.WEB_GEMINI_AISTUDIO_FILES || "inline",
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
      } else if (p.modeId === "write" && readOnlyConversation(s)) {
        turnError(msg.id, "not_started", readOnlyConversation(s));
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
      } else if (cid === "site") {
        if (!SITE_MODES.includes(val) || (sessionMode(s) === "write" && val !== "gemini")) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `site mode "${val}" is unavailable for this session` } });
          return;
        }
        s.siteMode = val;
      } else if (cid === "aistudio_files") {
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
  // PLUG-281 / PLUG-303 (r22, §2.2 п.2): гард размера промпта и перелив текста в файл.
  // При превышении лимита исходный текст атомарно переливается в uploads/pkg-<sessionId>-prompt-<ts>.md
  // и уходит веб-вложением сверх лимитов пользовательских файлов, а текст заменяется на указатель.
  // При ошибке записи файла возвращается прежний JSON-RPC -32000.
  const extraUploadFiles = [];
  const tooLarge = promptTooLargeError(text);
  if (tooLarge) {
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
  void runPrompt(msg.id, p.sessionId, text, {
    embeddedResources,
    uploadFiles: [...upload.files, ...extraUploadFiles],
  });
}

/* ---------- CLI entrypoint ---------- */
export function startServer({ webDriver } = {}) {
  if (STUDIO && !existsSync(join(HERE, "src", "aistudio-driver.js"))) throw new Error("AI Studio driver missing from the bundled server");
  if (webDriver) injectedDriver = webDriver;
  // Сигналы принадлежат только реально запущенному ACP-серверу. Импорт
  // модуля в smoke-тест или утилиту не должен перехватывать SIGTERM.
  process.on("SIGTERM", () => { void cleanShutdown(); });
  process.on("SIGINT", () => { void cleanShutdown(); });
  reapOrphanAcpServers();
  void reapOrphanBrowserGroups().catch((e) => slog("reaper:browser-groups-error", { error: String(e) }));
  // §7.2/§9: чистка журнала (TTL/лимит записей) до чистки вложений — файлы,
  // нужные восстановлению активных ходов, защищены от pruneDir.
  try {
    journal.pruneJournal(STATE_DIR, {
      retentionFor: (entry) => loadSettingsRetention(entry.record?.projectId),
    });
  } catch (error) {
    slog("journal:prune-error", { error: String(error?.message || error) });
  }
  try {
    pruneRequests(STATE_DIR, { retentionMs: metricsLimits().retentionMs });
  } catch (error) {
    slog("metrics:prune-error", { error: String(error?.message || error).slice(0, 120) });
  }
  // PLUG-291: чистка каталогов веб-вложений при старте (TTL 24ч, ≤20 файлов).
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

// Ops unpark subcommand
if (process.argv[2] === "unpark") {
  const target = process.argv[3] || "all";
  withStateLock((state) => {
    const ids = target === "all" ? Object.keys(state.accounts) : [target];
    for (const id of ids) {
      const e = accEntry(state, id);
      if (e) {
        e.parkedReason = null;
        e.cooldownUntilMs = 0;
        if (e.aistudio) {
          e.aistudio.parkedReason = null;
          e.aistudio.cooldownUntilMs = 0;
        }
      }
    }
    delete state.breaker;
    console.error(`unparked: ${ids.join(", ") || "(none)"}`);
  });
  process.exit(0);
}

// Ops unlock subcommand: `node acp-server.mjs unlock <id|all> [model]`.
// Clears lockedModels entries recorded by the lock detector — PLUG-282:
// false-positive locks previously had no CLI undo, only manual state edits.
// Removing "carbon" also drops the persisted tier downgrade so
// getAccountTier falls back to the pool-configured tier again.
if (process.argv[2] === "unlock") {
  const target = process.argv[3] || "all";
  const model = process.argv[4]
    ? resolveModelId(process.argv[4]) || process.argv[4].toLowerCase()
    : null;
  withStateLock((state) => {
    const ids = target === "all" ? Object.keys(state.accounts) : [target];
    for (const id of ids) {
      const account = accEntry(state, id);
      // Блокировки Gemini Web лежат в самом аккаунте, AI Studio — в поле aistudio.
      for (const e of [account, account?.aistudio]) {
        if (!e || !Array.isArray(e.lockedModels) || e.lockedModels.length === 0) continue;
        const hadCarbon = e.lockedModels.includes("carbon");
        e.lockedModels = model ? e.lockedModels.filter((x) => x !== model) : [];
        if (hadCarbon && !e.lockedModels.includes("carbon")) delete e.tier;
      }
    }
    console.error(`unlocked: ${ids.join(", ") || "(none)"}${model ? ` model=${model}` : ""}`);
  });
  process.exit(0);
}

export { normalizeInput, planTaskTurn, taskInputSha256, taskMandatorySha256 };

const isMain =
  process.argv[1] &&
  (process.argv[1] === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith("/acp-server.mjs"));

if (isMain) {
  startServer();
}

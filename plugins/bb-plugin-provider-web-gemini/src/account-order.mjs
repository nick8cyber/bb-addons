// PLUG-600 (provider-argon.md §3.5 r42, ADR-0097): pure functions for
// per-model account ordering (`accountOrder`), busy wait (`busyWaitMs`),
// cross-site already-waited refusal, and refusal formatting.
import { replaceWatchdogPatterns } from "./watchdog-patterns.mjs";

export const DEFAULT_WAIT_BUSY_MS = 130_000;
export const BUSY_WAIT_MAX_MS = 1_200_000;
export const BUSY_WAITED_TTL_MS = 300_000;
export const LEGACY_BUSY_WINDOW_PAD_MS = 10_000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function formatUtcSec(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatWaitDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  return `${Math.floor(totalSec / 60)}m${totalSec % 60}s`;
}

export function sanitizeRefusalLine(line) {
  let out = String(line);
  for (let prev = null; prev !== out;) {
    prev = out;
    out = replaceWatchdogPatterns(out);
  }
  return out;
}

/**
 * Parse `accountOrder` and `busyWaitMs` from `pool.json`.
 *
 * Known `!<id>` bans are preserved whenever an entry is a non-empty array;
 * only an unknown model key, non-array, or empty list (initially or after
 * skipping invalid items) invalidates the whole entry so `default` applies.
 * A valid strict list that leaves zero pool accounts allowed stays valid
 * (never falls back to `default`) and records a `none-allowed` issue.
 */
export function parsePoolSettings(rawPool, accountIds, { models = [], resolveModelId, unreadable = false } = {}) {
  const issues = [];
  const accountOrder = Object.create(null);
  const busyWaitMs = Object.create(null);

  if (unreadable) {
    issues.push({ field: null, key: null, item: null, why: "unreadable" });
    return { unreadable: true, accountOrder, busyWaitMs, issues };
  }

  if (!rawPool) {
    return { unreadable: false, accountOrder, busyWaitMs, issues };
  }

  const ids = Array.isArray(accountIds) ? [...accountIds] : [];
  const idSet = new Set(ids);
  const knownModels = new Set(models.map((m) => (typeof m === "string" ? m : m.value)));
  const normalizeModelKey = (rawKey) => {
    if (rawKey === "default") return "default";
    const resolved = typeof resolveModelId === "function" ? resolveModelId(rawKey) : rawKey;
    if (!resolved || (knownModels.size > 0 && !knownModels.has(resolved))) return null;
    return resolved;
  };

  if (Object.hasOwn(rawPool, "accountOrder") && rawPool.accountOrder !== undefined) {
    const rawOrder = rawPool.accountOrder;
    if (!isPlainObject(rawOrder)) {
      issues.push({ field: "accountOrder", key: null, item: null, why: "not-object" });
    } else {
      for (const [rawKey, rawVal] of Object.entries(rawOrder)) {
        const key = normalizeModelKey(rawKey);
        if (!key) {
          issues.push({ field: "accountOrder", key: rawKey, item: null, why: "unknown-model" });
          continue;
        }
        if (!Array.isArray(rawVal)) {
          issues.push({ field: "accountOrder", key, item: null, why: "not-array" });
          continue;
        }
        if (rawVal.length === 0) {
          issues.push({ field: "accountOrder", key, item: null, why: "empty" });
          continue;
        }

        // Pre-scan known denies so `<id>` is marked `denied` regardless of order.
        const knownDenied = new Set();
        for (const item of rawVal) {
          if (typeof item === "string" && item.startsWith("!")) {
            const targetId = item.slice(1);
            if (targetId && idSet.has(targetId)) knownDenied.add(targetId);
          }
        }

        const seenRaw = new Set();
        const sequence = [];
        const denied = new Set();
        const slots = new Map();
        let hasWildcard = false;
        let wildcardRank = Infinity;

        for (const item of rawVal) {
          if (typeof item !== "string") {
            issues.push({ field: "accountOrder", key, item, why: "not-string" });
            continue;
          }
          if (item === "*") {
            if (seenRaw.has("*")) {
              issues.push({ field: "accountOrder", key, item, why: "duplicate" });
              continue;
            }
            seenRaw.add("*");
            hasWildcard = true;
            wildcardRank = sequence.length;
            sequence.push({ type: "wildcard" });
            continue;
          }
          if (item.startsWith("!")) {
            const targetId = item.slice(1);
            if (!targetId || !idSet.has(targetId)) {
              issues.push({ field: "accountOrder", key, item, why: "unknown-id" });
              continue;
            }
            if (denied.has(targetId)) {
              issues.push({ field: "accountOrder", key, item, why: "duplicate" });
              continue;
            }
            seenRaw.add(item);
            denied.add(targetId);
            continue;
          }
          if (!idSet.has(item)) {
            issues.push({ field: "accountOrder", key, item, why: "unknown-id" });
            continue;
          }
          if (seenRaw.has(item)) {
            issues.push({ field: "accountOrder", key, item, why: "duplicate" });
            continue;
          }
          seenRaw.add(item);
          if (knownDenied.has(item)) {
            issues.push({ field: "accountOrder", key, item, why: "denied" });
            continue;
          }
          slots.set(item, sequence.length);
          sequence.push({ type: "id", id: item });
        }

        if (sequence.length === 0 && denied.size === 0) {
          issues.push({ field: "accountOrder", key, item: null, why: "empty" });
          continue;
        }

        // Only bans left -> implicit wildcard `*`.
        if (sequence.length === 0 && denied.size > 0) {
          hasWildcard = true;
          wildcardRank = 0;
          sequence.push({ type: "wildcard" });
        }

        const strict = !hasWildcard || denied.size > 0;
        const allowed = new Set();
        if (hasWildcard) {
          for (const id of ids) {
            if (!denied.has(id)) allowed.add(id);
          }
        } else {
          for (const step of sequence) {
            if (step.type === "id" && !denied.has(step.id)) allowed.add(step.id);
          }
        }

        const tokens = [
          ...sequence.map((s) => (s.type === "wildcard" ? "*" : s.id)),
          ...[...denied].map((id) => "!" + id),
        ];

        accountOrder[key] = {
          key,
          strict,
          hasWildcard,
          wildcardRank,
          slots,
          sequence,
          denied,
          allowed,
          tokens,
        };

        if (ids.length > 0 && allowed.size === 0) {
          issues.push({ field: "accountOrder", key, item: null, why: "none-allowed" });
        }
      }
    }
  }

  if (Object.hasOwn(rawPool, "busyWaitMs") && rawPool.busyWaitMs !== undefined) {
    const rawWait = rawPool.busyWaitMs;
    if (!isPlainObject(rawWait)) {
      issues.push({ field: "busyWaitMs", key: null, item: null, why: "not-object" });
    } else {
      for (const [rawKey, rawVal] of Object.entries(rawWait)) {
        const key = normalizeModelKey(rawKey);
        if (!key) {
          issues.push({ field: "busyWaitMs", key: rawKey, item: null, why: "unknown-model" });
          continue;
        }
        if (typeof rawVal !== "number" || !Number.isInteger(rawVal) || rawVal < 0 || rawVal > BUSY_WAIT_MAX_MS) {
          issues.push({ field: "busyWaitMs", key, item: null, why: "bad-value" });
          continue;
        }
        busyWaitMs[key] = rawVal;
      }
    }
  }

  return { unreadable: false, accountOrder, busyWaitMs, issues };
}

export function resolveOrderRule(settings, model) {
  if (!settings || settings.unreadable || !settings.accountOrder) {
    return { source: "none", rule: null };
  }
  if (model && Object.hasOwn(settings.accountOrder, model)) {
    return { source: "model", rule: settings.accountOrder[model] };
  }
  if (Object.hasOwn(settings.accountOrder, "default")) {
    return { source: "default", rule: settings.accountOrder.default };
  }
  return { source: "none", rule: null };
}

export function resolveBusyWaitMs(settings, model) {
  if (!settings || settings.unreadable || !settings.busyWaitMs) {
    return { source: "none", value: null };
  }
  if (model && Object.hasOwn(settings.busyWaitMs, model)) {
    return { source: "model", value: settings.busyWaitMs[model] };
  }
  if (Object.hasOwn(settings.busyWaitMs, "default")) {
    return { source: "default", value: settings.busyWaitMs.default };
  }
  return { source: "none", value: null };
}

function isExcluded(excludeId, id) {
  if (!excludeId) return false;
  if (excludeId instanceof Set) return excludeId.has(id);
  if (Array.isArray(excludeId)) return excludeId.includes(id);
  return id === excludeId;
}

/**
 * Evaluate and rank candidate accounts for a model on a site.
 *
 * `inspect(backend)` must return:
 *   { priority, tier, lastUsedMs, locked, modelCooldownUntil, cooldownUntil,
 *     parkedReason, uploadFailedUntil, lease, reapingUntil }
 * where `lease` (when leased by another owner/pid) is:
 *   { until, startedMs, model, site, waitedOut } | null
 */
export function orderCandidates({
  backends,
  orderRule = null,
  excludeId = null,
  site = "gemini",
  model = null,
  now = Date.now(),
  hasFiles = false,
  inspect,
}) {
  const candidates = [];
  const candidatesWithoutOrder = [];
  const free = [];
  const skippedById = new Map();

  for (const b of backends) {
    const info = inspect(b);
    const disallowed = Boolean(orderRule?.strict && !orderRule.allowed.has(b.id));
    const excluded = isExcluded(excludeId, b.id);
    const disabled = !(info.priority > 0);
    const locked = Boolean(info.locked);
    const modelCool = info.modelCooldownUntil > now ? info.modelCooldownUntil : 0;
    const wrongTier = site === "gemini" && model === "carbon" && info.tier !== "ultra";

    const eligibleWithoutOrder = !excluded && !disabled && !locked && !modelCool && !wrongTier;
    const rec = {
      backend: b,
      priority: info.priority,
      tier: info.tier,
      lastUsedMs: info.lastUsedMs ?? 0,
      cooldownUntil: info.cooldownUntil > now ? info.cooldownUntil : 0,
      parkedReason: info.parkedReason ?? null,
      uploadFailedUntil: info.uploadFailedUntil > now ? info.uploadFailedUntil : 0,
      lease: info.lease && info.lease.until > now ? info.lease : null,
      reapingUntil: info.reapingUntil > now ? info.reapingUntil : 0,
    };
    rec.freeAt = Math.max(rec.lease?.until ?? 0, rec.reapingUntil, rec.cooldownUntil);

    if (eligibleWithoutOrder) {
      candidatesWithoutOrder.push(rec);
    }

    // Spec §3.5.5: disallowed by strict order ALWAYS gets `not-in-order`, even if another reason exists.
    if (disallowed) {
      skippedById.set(b.id, { account: b.id, why: "not-in-order" });
      continue;
    }
    if (excluded) {
      skippedById.set(b.id, { account: b.id, why: "excluded" });
      continue;
    }
    if (disabled) {
      skippedById.set(b.id, { account: b.id, why: "disabled" });
      continue;
    }
    if (locked) {
      skippedById.set(b.id, { account: b.id, why: "model-locked" });
      continue;
    }
    if (modelCool) {
      skippedById.set(b.id, { account: b.id, why: "model-cooldown", until: formatUtcSec(modelCool) });
      continue;
    }
    if (wrongTier) {
      skippedById.set(b.id, { account: b.id, why: "tier" });
      continue;
    }

    candidates.push(rec);

    if (rec.cooldownUntil > now) {
      skippedById.set(b.id, {
        account: b.id,
        why: rec.parkedReason ? "parked" : "cooldown",
        until: formatUtcSec(rec.cooldownUntil),
      });
      continue;
    }
    if (rec.lease) {
      skippedById.set(b.id, {
        account: b.id,
        why: "busy",
        until: formatUtcSec(rec.lease.until),
        model: rec.lease.model ?? null,
        ageMs: Number.isFinite(rec.lease.startedMs) ? Math.max(0, now - rec.lease.startedMs) : null,
      });
      continue;
    }
    if (rec.reapingUntil > now) {
      skippedById.set(b.id, {
        account: b.id,
        why: "reaping",
        until: formatUtcSec(rec.reapingUntil),
      });
      continue;
    }

    free.push(rec);
  }

  let winner = null;
  if (free.length > 0) {
    let pool = free;

    // 1. r39 / §3.5.1: prefer accounts without uploadFailedUntilMs when sending files on Gemini Web.
    if (hasFiles && site === "gemini") {
      const clean = pool.filter((r) => !(r.uploadFailedUntil > now));
      if (clean.length > 0) {
        for (const r of pool) {
          if (r.uploadFailedUntil > now) {
            skippedById.set(r.backend.id, {
              account: r.backend.id,
              why: "upload-failed",
              until: formatUtcSec(r.uploadFailedUntil),
            });
          }
        }
        pool = clean;
      }
    }

    // 2. §3.5.1: lowest slot rank in `accountOrder` (all `*` accounts share `wildcardRank`).
    if (orderRule) {
      const rankOf = (r) => (orderRule.slots.has(r.backend.id) ? orderRule.slots.get(r.backend.id) : orderRule.wildcardRank);
      const minRank = Math.min(...pool.map(rankOf));
      pool = pool.filter((r) => rankOf(r) === minRank);
    }

    // 3. Within the same rank (or without order): maxP -> pro preference -> LRU -> id.
    const maxP = Math.max(...pool.map((r) => r.priority));
    pool = pool.filter((r) => r.priority === maxP);

    if (site === "gemini" && model !== "carbon") {
      const proPool = pool.filter((r) => r.tier === "pro");
      if (proPool.length > 0) pool = proPool;
    }

    pool.sort((a, b) => (a.lastUsedMs - b.lastUsedMs) || a.backend.id.localeCompare(b.backend.id));
    winner = pool[0].backend;

    for (const r of free) {
      if (r.backend.id === winner.id) continue;
      if (!skippedById.has(r.backend.id)) {
        skippedById.set(r.backend.id, { account: r.backend.id, why: "later" });
      }
    }
  }

  const skipped = [];
  for (const b of backends) {
    if (winner && b.id === winner.id) continue;
    const entry = skippedById.get(b.id);
    if (entry) skipped.push(entry);
  }

  return {
    winner,
    by: orderRule ? "order" : "priority",
    order: orderRule ? orderRule.tokens : null,
    strict: Boolean(orderRule?.strict),
    candidates,
    candidatesWithoutOrder,
    free,
    skipped,
  };
}

/**
 * Decide whether to wait for busy candidates, refuse immediately, or report all cooled.
 */
export function busyVerdict({
  candidates,
  now = Date.now(),
  site = "gemini",
  model = null,
  hasOrder = false,
  busyWaitSetting = null,
  applyBusyWait = false,
  explicitAccount = false,
  waitDeadline = null,
  turnDeadline = Infinity,
  leaseTtlMs = 10 * 60_000,
}) {
  if (!candidates || candidates.length === 0) {
    return { kind: "none" };
  }

  const useAllCandidates = explicitAccount || hasOrder || applyBusyWait;

  let waitable;
  let allCooledUntil = Infinity;

  if (!useAllCandidates) {
    // Legacy §3.3 / §3.5.2 behavior when neither `accountOrder` nor `busyWaitMs` applies.
    const maxP = Math.max(...candidates.map((c) => c.priority));
    const top = candidates.filter((c) => c.priority === maxP);
    const soonest = Math.min(...top.map((c) => (c.freeAt > now ? c.freeAt : Infinity)));
    if (!Number.isFinite(soonest)) return { kind: "none" };
    if (soonest > now + leaseTtlMs + LEGACY_BUSY_WINDOW_PAD_MS) {
      return { kind: "cooled", cooledUntil: soonest };
    }
    waitable = top.filter((c) => c.freeAt > now && c.freeAt <= now + leaseTtlMs + LEGACY_BUSY_WINDOW_PAD_MS);
  } else {
    // §3.5.2: evaluate all candidates; cooldown ending after effective wait end is excluded.
    let effectiveWaitEnd;
    if (applyBusyWait) {
      if (busyWaitSetting === 0) {
        effectiveWaitEnd = now;
      } else {
        effectiveWaitEnd = waitDeadline ?? Math.min(now + busyWaitSetting, turnDeadline);
      }
    } else {
      effectiveWaitEnd = waitDeadline ?? Math.min(now + DEFAULT_WAIT_BUSY_MS, turnDeadline);
    }

    waitable = [];
    for (const c of candidates) {
      if (c.cooldownUntil > now) {
        allCooledUntil = Math.min(allCooledUntil, c.cooldownUntil);
        if (!explicitAccount && c.cooldownUntil <= effectiveWaitEnd) {
          waitable.push(c);
        }
        continue;
      }
      if (c.lease || c.reapingUntil > now) {
        waitable.push(c);
      }
    }

    if (waitable.length === 0) {
      if (Number.isFinite(allCooledUntil)) {
        return { kind: "cooled", cooledUntil: allCooledUntil };
      }
      return { kind: "none" };
    }
  }

  const busyUntil = Math.min(...waitable.map((c) => (c.freeAt > now ? c.freeAt : Infinity)));
  if (!Number.isFinite(busyUntil)) return { kind: "none" };

  const holders = waitable.map((c) => ({
    account: c.backend.id,
    model: c.lease?.model ?? null,
    site: c.lease?.site ?? null,
    ageMs: (c.lease && Number.isFinite(c.lease.startedMs)) ? Math.max(0, now - c.lease.startedMs) : null,
  }));

  const noWait = Boolean(applyBusyWait && busyWaitSetting === 0);

  // §3.5.3: neighbor route on the OTHER site refuses immediately if every waitable
  // candidate is held by a lease marked `waitedOut[model]` within BUSY_WAITED_TTL_MS.
  let alreadyWaited = false;
  if (applyBusyWait && !noWait && model && waitable.length > 0) {
    alreadyWaited = waitable.every((c) => {
      const mark = c.lease?.waitedOut?.[model];
      if (!mark || typeof mark.at !== "number" || !mark.site) return false;
      if (mark.site === site) return false;
      const age = now - mark.at;
      return age >= 0 && age <= BUSY_WAITED_TTL_MS;
    });
  }

  return {
    kind: "busy",
    busyUntil,
    waitable,
    holders,
    noWait,
    alreadyWaited,
  };
}

/**
 * Format §3.5.4 busy refusal string (same on Gemini Web and AI Studio).
 */
export function formatBusyRefusalReason({ waitable = [], now = Date.now(), waitedMs = 0, rule = "timeout" }) {
  const withStart = waitable
    .filter((c) => c.lease && Number.isFinite(c.lease.startedMs))
    .sort((a, b) => (a.lease.startedMs - b.lease.startedMs) || a.backend.id.localeCompare(b.backend.id));

  let holder = "unknown";
  let age = "-";
  let untilMs = 0;

  if (withStart.length > 0) {
    const oldest = withStart[0];
    holder = oldest.lease.model || "unknown";
    age = formatWaitDuration(Math.max(0, now - oldest.lease.startedMs));
    untilMs = oldest.lease.until ?? 0;
  } else {
    const soonest = Math.min(...waitable.map((c) => (c.freeAt > now ? c.freeAt : Infinity)));
    untilMs = Number.isFinite(soonest) ? soonest : 0;
  }

  const until = formatUtcSec(untilMs);
  const waited = formatWaitDuration(waitedMs);
  return sanitizeRefusalLine(
    `account unavailable: reason=busy until=${until} holder=${holder} age=${age} waited=${waited} rule=${rule} evidence=none`
  );
}

export function formatAccountUnavailableReason(err) {
  if (!err?.serverRefusal) return null;
  const unavailable = err.accountUnavailable;
  if (!unavailable) return null;
  if (unavailable.accounts === "none-allowed" || unavailable.accounts === "pool-unreadable") {
    return `account unavailable: accounts=${unavailable.accounts} evidence=none`;
  }
  if (unavailable.reason === "busy") {
    if (unavailable.formatted) return unavailable.formatted;
    return formatBusyRefusalReason({
      waitable: unavailable.waitable ?? [],
      now: unavailable.now ?? Date.now(),
      waitedMs: unavailable.waitedMs ?? 0,
      rule: unavailable.rule ?? "timeout",
    });
  }
  if (unavailable.reason === "cooldown" || unavailable.reason === "parked") {
    const until = formatUtcSec(unavailable.until);
    return sanitizeRefusalLine(`account unavailable: reason=${unavailable.reason} until=${until} evidence=none`);
  }
  return null;
}

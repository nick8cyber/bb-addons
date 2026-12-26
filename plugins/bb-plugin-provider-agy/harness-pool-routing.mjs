import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withAccountsLock } from "./src/pool-files.ts";
import { mutatePoolState, readLockedRoutingView } from "./src/pool-state.ts";
import {
  computeActiveGroups,
  effectiveFailureGroup,
  pickPoolAccount,
  quotaGroupOfModel,
  recordRoutingDispatchLocked,
  reserveFirstTurn,
  updateRoutingCursor,
} from "./src/pool-routing.ts";

function makeTempPool(t, labels) {
  const dir = mkdtempSync(join(tmpdir(), "agy-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), "tok");
  }
  return dir;
}

function writeUsage(dir, accounts) {
  writeFileSync(
    join(dir, "accounts-usage.json"),
    JSON.stringify({ schemaVersion: 1, accounts }, null, 2),
  );
}

function writeModels(dir, accounts) {
  writeFileSync(join(dir, "accounts-models.json"), JSON.stringify({ accounts }, null, 2));
}

function setOrderAndConfig(dir, labelsOrder, config = {}) {
  mutatePoolState(dir, { kind: "reorder", labels: labelsOrder });
  if (config.accountSelection !== undefined) {
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "accountSelection",
      value: config.accountSelection,
    });
  }
  if (config.switchThreshold !== undefined) {
    mutatePoolState(dir, {
      kind: "setPoolConfig",
      key: "switchThreshold",
      value: config.switchThreshold,
    });
  }
}

test("effectiveFailureGroup resolves explicit group, header scope, then attempt group", () => {
  assert.equal(quotaGroupOfModel("claude-opus-5-5"), "3p");
  assert.equal(quotaGroupOfModel("gpt-5"), "3p");
  assert.equal(quotaGroupOfModel("gemini-4-neon"), "gemini");
  assert.equal(quotaGroupOfModel(undefined, "claude-sonnet-5-5"), "3p");
  assert.equal(quotaGroupOfModel(undefined, null), "gemini");

  // Header scope overrides attemptGroup (§3.1)
  assert.equal(
    effectiveFailureGroup({
      errorText: "⚠️ Individual quota reached. Please upgrade. Resets in 2 hours.",
      attemptGroup: "3p",
    }),
    "gemini",
  );
  assert.equal(
    effectiveFailureGroup({
      errorText: "⚠ 5-hour third-party usage limit reached. Resets in 30m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // Explicit structured group wins over header and model
  assert.equal(
    effectiveFailureGroup({
      structuredGroup: "3p",
      errorText: "⚠️ Individual quota reached. Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // Body hint ("Switch to Gemini models") without a scoped header uses the
  // attempt group: a Gemini attempt stays "gemini" although the hint names
  // the third-party quota.
  assert.equal(
    effectiveFailureGroup({
      errorText: "Rate limit reached. Switch to Gemini models or wait. Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "gemini",
  );
});

test("strategies stay wrap/persistence, first, spread, and expiring-first across both groups", (t) => {
  const dir = makeTempPool(t, ["a1", "a2", "a3"]);
  const now = Date.now();
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "stay", switchThreshold: 0.98 });

  // 1) STAY: starts at a1, stays on a1; cursor for 3p independent from gemini
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  updateRoutingCursor(dir, "a1", "gemini");
  updateRoutingCursor(dir, "a3", "3p");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a3");

  // Disable/cool a1 for gemini -> stay wraps or advances from a1 -> a2; cursor moves to a2;
  // when a1 recovers later, cursor stays on a2!
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  updateRoutingCursor(dir, "a2", "gemini");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");

  // Wrap around from a3 -> a1 when a3 is excluded or disabled
  updateRoutingCursor(dir, "a3", "gemini");
  assert.equal(
    pickPoolAccount(dir, { family: "gemini-4-neon", excludeLabel: "a3", nowMs: now }).picked?.label,
    "a1",
  );

  // 2) FIRST: always picks lowest order available regardless of cursor
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "first" });
  updateRoutingCursor(dir, "a3", "gemini");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a1");

  // 3) SPREAD: counts last 60m (ignores >60m and future keys), then remaining rate on longest window
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "spread" });
  writeFileSync(
    join(dir, "accounts-routing.json"),
    JSON.stringify({
      schemaVersion: 1,
      active: {},
      activity: {
        a1: {
          gemini: {
            lastUsedMs: now - 5_000,
            minuteCounts: {
              [String(Math.floor(now / 60_000))]: 2,
              [String(Math.floor(now / 60_000) - 90)]: 100, // expired >60m
              [String(Math.floor(now / 60_000) + 5)]: 50, // future key dropped
            },
          },
        },
        a2: {
          gemini: {
            lastUsedMs: now - 10_000,
            minuteCounts: { [String(Math.floor(now / 60_000) - 10)]: 1 },
          },
        },
        a3: {
          gemini: {
            lastUsedMs: now - 20_000,
            minuteCounts: { [String(Math.floor(now / 60_000))]: 1 },
          },
        },
      },
    }),
  );
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.1, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        // 50% remaining over 2h = 0.25/h
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.5, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
    a3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        // 80% remaining over 2h = 0.40/h (beats a2 which is tied at 1 count!)
        gemini: [{ bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a3");
  // Parallel start reservation shifts spread to a2 (since a3 gets +1 reservation -> 2)
  const release = reserveFirstTurn(dir, "a3", "gemini");
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");
  release();
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a3");

  // Unknown rate sorts after known rates in spread
  withAccountsLock(dir, (canonical) => {
    recordRoutingDispatchLocked(canonical, "a2", "gemini", now);
    recordRoutingDispatchLocked(canonical, "a3", "gemini", now);
  });
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [] }, // no measured window
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.5, resetAtMs: now + 7_200_000, exhausted: false, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "a2");

  // 4) EXPIRING-FIRST: soonest reset on longest known duration window; missing reset sorts last
  setOrderAndConfig(dir, ["a1", "a2", "a3"], { accountSelection: "expiring-first" });
  writeUsage(dir, {
    a1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "5h", durationMs: 18_000_000, utilization: 0.2, resetAtMs: now + 100_000, exhausted: false, observedAtMs: now - 1000 },
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 900_000, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
    a2: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: now + 400_000, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
    a3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        "3p": [
          { bucketId: "7d", durationMs: 604_800_000, utilization: 0.2, resetAtMs: null, exhausted: false, observedAtMs: now - 1000 },
        ],
      },
    },
  });
  // a2's 7d window resets earlier than a1's 7d (400s < 900s); a3 has null reset -> sorts last
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a2");
  // Even if a3 is lower order, unknown reset loses to known reset
  mutatePoolState(dir, { kind: "setEnabled", label: "a2", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a1");
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: false });
  assert.equal(pickPoolAccount(dir, { family: "claude-opus-5-5", nowMs: now }).picked?.label, "a3");
});

test("threshold boundaries (0, 0.98, 1), unknown middle layer, staleness, and model support priority", (t) => {
  const dir = makeTempPool(t, ["b1", "b2", "b3"]);
  const now = Date.now();
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { accountSelection: "first", switchThreshold: 0.98 });

  // b1 is at exact 0.98 (>= switchThreshold -> layer 2), b2 is unknown (layer 1), b3 is 0.50 (< 0.98 -> layer 0)
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.98, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
    // b2 missing -> unknown (layer 1)
    b3: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: {
        gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.50, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }],
        // Exhausted 3p does NOT put b3 into layer 2 for gemini!
        "3p": [{ bucketId: "5h", durationMs: 18_000_000, utilization: 1.0, resetAtMs: now + 3_600_000, exhausted: true, observedAtMs: now - 1000 }],
      },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b3");
  // Without b3, b2 (unknown) beats b1 (at threshold 0.98)
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", excludeLabel: "b3", nowMs: now }).picked?.label, "b2");
  // When all free candidates are above threshold, they still participate!
  assert.equal(
    pickPoolAccount(dir, { family: "gemini-4-neon", attemptedLabels: new Set(["b2", "b3"]), nowMs: now }).picked?.label,
    "b1",
  );
  // Stale (>15m or past reset) drops b3 back into layer 1 (unknown) where b2 beats b3 by order
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.98, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
    b3: {
      lastAttemptAtMs: now - 20 * 60_000,
      lastSuccessAtMs: now - 20 * 60_000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.1, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 20 * 60_000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b2");

  // switchThreshold = 0 puts ALL fresh measured windows in layer 2 (unknown wins)
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 0 });
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.0, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b2");

  // switchThreshold = 1 triggers only at 100% / exhausted
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 1 });
  writeUsage(dir, {
    b1: {
      lastAttemptAtMs: now - 1000,
      lastSuccessAtMs: now - 1000,
      lastResult: "success",
      failureCount: 0,
      errorCode: null,
      groups: { gemini: [{ bucketId: "5h", durationMs: 18_000_000, utilization: 0.99, resetAtMs: now + 3_600_000, exhausted: false, observedAtMs: now - 1000 }] },
    },
  });
  assert.equal(pickPoolAccount(dir, { family: "gemini-4-neon", nowMs: now }).picked?.label, "b1");

  // Model suitability priority BEFORE quota layers (§4 п.2):
  // free supports at/above threshold (b1 at 0.99 >= 0.5) beats unknown with headroom!
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { switchThreshold: 0.5 });
  writeModels(dir, {
    b1: { raw: [{ id: "pro-x", displayName: "Pro X" }], families: ["pro-x"], unsupported: {}, atMs: now - 1000 },
    b3: { raw: [{ id: "gemini-4-neon", displayName: "Neon" }], families: ["gemini-4-neon"], unsupported: {}, atMs: now - 1000 },
  });
  assert.equal(pickPoolAccount(dir, { family: "pro-x", models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts, nowMs: now }).picked?.label, "b1");

  // If supports (b1) is cooling, free unknown (b2) remains eligible while b3 (unsupported) is excluded
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.b1.quotaCooldowns = { gemini: now + 120_000 };
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st, null, 2));
  });
  const cooledRes = pickPoolAccount(dir, {
    family: "pro-x",
    models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts,
    nowMs: now,
  });
  assert.equal(cooledRes.picked?.label, "b2");

  // Disable b2 -> all compatible enabled accounts (b1) are cooling -> waitCandidate is b1
  mutatePoolState(dir, { kind: "setEnabled", label: "b2", enabled: false });
  const waitRes = pickPoolAccount(dir, {
    family: "pro-x",
    models: JSON.parse(readFileSync(join(dir, "accounts-models.json"), "utf8")).accounts,
    nowMs: now,
  });
  assert.equal(waitRes.picked, null);
  assert.equal(waitRes.waitCandidate?.label, "b1");
  assert.equal(waitRes.waitCandidate?.untilMs, now + 120_000);

  // computeActiveGroups: spread marks whole first non-empty tier; other strategies mark single pick
  mutatePoolState(dir, { kind: "setEnabled", label: "b2", enabled: true });
  setOrderAndConfig(dir, ["b1", "b2", "b3"], { accountSelection: "spread", switchThreshold: 0.98 });
  const view = withAccountsLock(dir, (canonical) => readLockedRoutingView(canonical));
  const activeSpread = computeActiveGroups({
    state: view.state,
    mergedAccounts: view.accounts,
    homes: [
      { label: "b1", home: join(dir, "accounts", "b1"), proxy: null },
      { label: "b2", home: join(dir, "accounts", "b2"), proxy: null },
      { label: "b3", home: join(dir, "accounts", "b3"), proxy: null },
    ],
    locallyAvailable: (l) => view.localHomes.has(l),
    usage: { schemaVersion: 1, accounts: {} },
    routing: { schemaVersion: 1, active: {}, activity: {} },
    nowMs: now,
  });
  assert.deepEqual(activeSpread.get("b1"), ["3p"]);
  assert.deepEqual(activeSpread.get("b2"), ["gemini", "3p"]);
  assert.deepEqual(activeSpread.get("b3"), ["gemini", "3p"]);
});

// ---------------------------------------------------------------------------
// Default strategy `lru` and tiers (account pool spec §3.4, §5 пп. 1–3).
// ---------------------------------------------------------------------------

const { pickAccount, loadLedger, listAccounts } = await import("./src/accounts.ts");
const QUOTA_TEXT = "⚠ 5-hour third-party usage limit reached";

function writeV1(dir, accounts) {
  writeFileSync(join(dir, "accounts-state.json"), JSON.stringify({ accounts }, null, 1));
}
function usageRecord(now, windowsByGroup) {
  const groups = {};
  for (const [group, utilization] of Object.entries(windowsByGroup)) {
    groups[group] = [{
      bucketId: "5h", durationMs: 18_000_000, utilization, resetAtMs: now + 3_600_000,
      exhausted: utilization >= 1, observedAtMs: now - 1000,
    }];
  }
  return { lastAttemptAtMs: now - 1000, lastSuccessAtMs: now - 1000, lastResult: "success", failureCount: 0, errorCode: null, groups };
}
const pickLabel = (dir, opts) => {
  const res = pickPoolAccount(dir, opts);
  return res.picked?.label ?? null;
};

test("lru default picks exactly what the old pickAccount picks on randomized v1 tier fixtures", (t) => {
  // Deterministic LCG so a failure is reproducible.
  let seed = 0x5eed;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed % n;
  };
  const tiers = [20, 10, 10, 10, 5, 0, undefined, "15", 3.5, -2];
  const used = [0, 0, 5, 10, 10, 20, 30];
  const families = ["gemini-4-neon", "claude-sonnet-5-5"];
  const now = Date.now();
  let compared = 0;
  for (let scenario = 0; scenario < 150; scenario++) {
    const n = 2 + rnd(5);
    const labels = Array.from({ length: n }, (_, i) => `acc${String.fromCharCode(97 + i)}${rnd(3)}`);
    const unique = [...new Set(labels)];
    const dir = makeTempPool(t, unique);
    const accounts = {};
    const models = {};
    const family = families[rnd(2)];
    for (const label of unique) {
      const entry = { cooldownUntilMs: 0, lastUsedMs: used[rnd(used.length)], lastError: null };
      const tier = tiers[rnd(tiers.length)];
      if (tier !== undefined) entry.priority = tier;
      switch (rnd(5)) {
        case 1: { // gemini-only quota cooldown
          entry.quotaCooldowns = { gemini: now + 60_000 + rnd(5) * 1000 };
          entry.cooldownUntilMs = entry.quotaCooldowns.gemini;
          entry.lastError = QUOTA_TEXT;
          break;
        }
        case 2: { // 3p-only quota cooldown
          entry.quotaCooldowns = { "3p": now + 60_000 + rnd(5) * 1000 };
          entry.cooldownUntilMs = entry.quotaCooldowns["3p"];
          entry.lastError = QUOTA_TEXT;
          break;
        }
        case 3: { // whole-account cooldown
          entry.cooldownUntilMs = now + 30_000 + rnd(5) * 1000;
          entry.lastError = "session start failed";
          break;
        }
        default:
          break;
      }
      accounts[label] = entry;
      const catalog = rnd(4);
      if (catalog === 1) models[label] = { raw: [], families: [family], unsupported: {}, atMs: now - 1000 };
      if (catalog === 2) models[label] = { raw: [], families: ["other-model"], unsupported: {}, atMs: now - 1000 };
    }
    writeV1(dir, accounts);
    const exclude = rnd(4) === 0 ? unique[rnd(unique.length)] : null;
    const old = pickAccount(loadLedger(dir), listAccounts(dir), exclude, { family, models, nowMs: now });
    const res = pickPoolAccount(dir, { family, models, excludeLabel: exclude, nowMs: now });
    assert.equal(res.config.accountSelection, "lru");
    const fresh = res.picked?.label ?? res.waitCandidate?.label ?? null;
    assert.equal(fresh, old?.label ?? null,
      `scenario ${scenario}: ${JSON.stringify({ accounts, models: Object.keys(models), family, exclude })}`);
    // A free old pick is a free new pick; a fallback pick is the wait candidate.
    if (old !== null) assert.equal(res.picked === null, res.waitCandidate !== null);
    compared++;
  }
  assert.equal(compared, 150);
});

test("lru tiers: reserve only when higher tiers are cooled for the group, threshold stays inside the tier, wait candidate in the highest present tier", (t) => {
  const now = Date.now();
  const dir = makeTempPool(t, ["hi1", "hi2", "mid", "low", "off"]);
  writeV1(dir, {
    hi1: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 20 },
    hi2: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null, priority: 20 },
    mid: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 10 },
    low: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
    off: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 0 },
  });
  // Commit the migration; default config is lru (§3.4).
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 });
  const state = () => JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  assert.equal(state().pool.accountSelection, "lru");
  assert.deepEqual(Object.fromEntries(Object.entries(state().accounts).map(([l, e]) => [l, e.priority])),
    { hi1: 20, hi2: 20, mid: 10, low: 5, off: 10 });
  assert.equal(state().accounts.off.enabled, false);

  const gem = { family: "gemini-4-neon", nowMs: now };
  const claude = { family: "claude-sonnet-5-5", nowMs: now };
  // Without usage data: highest free tier, LRU inside it.
  assert.equal(pickLabel(dir, gem), "hi2");
  assert.equal(pickLabel(dir, { ...gem, excludeLabel: "hi2" }), "hi1");
  // Stale usage is the same as none.
  writeUsage(dir, { hi1: { ...usageRecord(now - 20 * 60_000, { gemini: 0.1 }) } });
  assert.equal(pickLabel(dir, gem), "hi2");

  // Threshold layers inside the tier: below < unknown < at/above, LRU inside the layer.
  writeUsage(dir, { hi1: usageRecord(now, { gemini: 0.5 }) });
  assert.equal(pickLabel(dir, gem), "hi1");
  writeUsage(dir, { hi1: usageRecord(now, { gemini: 0.99 }) });
  assert.equal(pickLabel(dir, gem), "hi2");
  writeUsage(dir, { hi2: usageRecord(now, { gemini: 0.98 }) }); // exact boundary is at/above
  assert.equal(pickLabel(dir, gem), "hi1");
  // Both top-tier accounts at/above the threshold: still the top tier, never the lower tier with headroom.
  writeUsage(dir, {
    hi1: usageRecord(now, { gemini: 0.99 }), hi2: usageRecord(now, { gemini: 1 }),
    mid: usageRecord(now, { gemini: 0.01 }), low: usageRecord(now, { gemini: 0 }),
  });
  assert.equal(pickLabel(dir, gem), "hi2");
  writeUsage(dir, {});

  // Reserve: the lower tier only when every higher-tier candidate is cooled for the group.
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.hi1.quotaCooldowns = { gemini: now + 90_000 };
    st.accounts.hi1.cooldownUntilMs = now + 90_000;
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st));
  });
  assert.equal(pickLabel(dir, gem), "hi2");
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.hi2.quotaCooldowns = { gemini: now + 60_000 };
    st.accounts.hi2.cooldownUntilMs = now + 60_000;
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st));
  });
  assert.equal(pickLabel(dir, gem), "mid");
  // Cooling is per group, lastUsedMs is account-wide: both hi accounts stay 3p candidates.
  assert.equal(pickLabel(dir, claude), "hi2");
  // A disabled account is never picked and never a wait candidate.
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.mid.quotaCooldowns = { gemini: now + 10_000 };
    st.accounts.mid.cooldownUntilMs = now + 10_000;
    st.accounts.low.quotaCooldowns = { gemini: now + 5_000 };
    st.accounts.low.cooldownUntilMs = now + 5_000;
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st));
  });
  const cooled = pickPoolAccount(dir, gem);
  assert.equal(cooled.picked, null);
  // Old fallback: nearest opening inside the highest present tier (hi2 at +60s), not the
  // lower tier that opens sooner; the pool-wide nearest opening is reported separately.
  assert.equal(cooled.waitCandidate?.label, "hi2");
  assert.equal(cooled.waitCandidate?.untilMs, now + 60_000);
  assert.equal(cooled.nearestUntilMs, now + 5_000);
  mutatePoolState(dir, { kind: "setEnabled", label: "off", enabled: true });
  assert.equal(pickLabel(dir, gem), "off");
  mutatePoolState(dir, { kind: "setEnabled", label: "off", enabled: false });

  // computeActiveGroups marks the single lru pick per group.
  const view = withAccountsLock(dir, (canonical) => readLockedRoutingView(canonical));
  const active = computeActiveGroups({
    state: view.state, mergedAccounts: view.accounts,
    homes: ["hi1", "hi2", "mid", "low", "off"].map((label) => ({ label, home: join(dir, "accounts", label), proxy: null })),
    locallyAvailable: (l) => view.localHomes.has(l),
    usage: { schemaVersion: 1, accounts: {} }, routing: { schemaVersion: 1, active: {}, activity: {} }, nowMs: now,
  });
  assert.deepEqual(active.get("hi2"), ["3p"]);
  assert.equal(active.get("hi1"), undefined);
  assert.equal(active.get("mid"), undefined);
});

test("every strategy keeps lower tiers as reserve, and setTier/move change the pick only through the tier", (t) => {
  const now = Date.now();
  const dir = makeTempPool(t, ["r1", "r2", "top1", "top2"]);
  writeV1(dir, {
    r1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
    r2: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 5 },
    top1: { cooldownUntilMs: 0, lastUsedMs: 40, lastError: null, priority: 10 },
    top2: { cooldownUntilMs: 0, lastUsedMs: 30, lastError: null, priority: 10 },
  });
  // Put the reserve accounts first by position; positions must not override tiers.
  setOrderAndConfig(dir, ["r1", "r2", "top1", "top2"]);
  writeUsage(dir, {
    r1: usageRecord(now, { gemini: 0 }),
    r2: usageRecord(now, { gemini: 0 }),
    top1: usageRecord(now, { gemini: 0.99 }),
    top2: usageRecord(now, { gemini: 0.99 }),
  });
  const gem = { family: "gemini-4-neon", nowMs: now };
  for (const strategy of ["lru", "stay", "first", "spread", "expiring-first"]) {
    mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
    const label = pickLabel(dir, gem);
    assert.ok(label === "top1" || label === "top2", `${strategy} picked ${label}`);
  }
  mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: "lru" });
  assert.equal(pickLabel(dir, gem), "top2");
  // Raising a reserve account's tier brings it in; its position is unchanged.
  const positions = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8")).accounts;
  mutatePoolState(dir, { kind: "setTier", label: "r2", tier: 10 });
  const after = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8")).accounts;
  for (const label of ["r1", "r2", "top1", "top2"]) assert.equal(after[label].order, positions[label].order);
  assert.equal(pickLabel(dir, gem), "r2"); // below threshold beats at/above inside tier 10
  // Moving r1 to the end does not make it a candidate of tier 10.
  mutatePoolState(dir, { kind: "move", label: "r1", position: 4 });
  mutatePoolState(dir, { kind: "setEnabled", label: "r2", enabled: false });
  assert.equal(pickLabel(dir, gem), "top2");
});

// ---------------------------------------------------------------------------
// Satellite-local accounts in selection (§3.1 «Локальные аккаунты спутника», §5): a satellite's working local
// HOME outside the owner's canonical list takes part in selection like the
// old pickAccount did: tier and enabled from a shared record when there is
// one, otherwise the defaults; it follows the canonical positions.
// ---------------------------------------------------------------------------

const { readPoolState } = await import("./src/pool-state.ts");
const { markAccountUse, markAccountQuotaCooldown, saveLedger: saveLegacy, effectiveCooldownUntilMs } =
  await import("./src/accounts.ts");
const v1 = (extra = {}) => ({ cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, ...extra });
const ownerV2 = (t, accounts, homes) => {
  const owner = makeTempPool(t, homes);
  writeV1(owner, accounts);
  mutatePoolState(owner, { kind: "setPoolConfig", key: "switchThreshold", value: 0.98 }, 0);
  return readFileSync(join(owner, "accounts-state.json"), "utf8");
};
const satellite = (t, homes, sharedText) => {
  const dir = makeTempPool(t, homes);
  writeFileSync(join(dir, "pool-satellite"), "");
  writeFileSync(join(dir, "accounts-state.json"), sharedText);
  return dir;
};

test("satellite-local accounts join selection after the canonical list with default or recorded tier and enabled", (t) => {
  const now = Date.now();
  const gem = { family: "gemini-4-neon", nowMs: now };
  const claude = { family: "claude-sonnet-5-5", nowMs: now };
  for (const format of ["v1", "v2"]) {
    const sharedOf = (accounts, ownerHomes) =>
      format === "v1" ? JSON.stringify({ accounts }) : ownerV2(t, accounts, ownerHomes);
    // (1) Same tier: lastUsedMs decides; an equal lastUsedMs yields to the canonical label.
    {
      const dir = satellite(t, ["s1", "loc"], sharedOf({ s1: v1({ lastUsedMs: 50 }) }, ["s1"]));
      assert.equal(pickLabel(dir, gem), "loc", `${format}: never-used local account first`);
      const status = readPoolState(dir).accounts.map(({ label, localOnly, entry }) =>
        [label, localOnly, entry.order, entry.priority, entry.enabled]);
      assert.deepEqual(status, [["s1", false, 1, 10, true], ["loc", true, 2, 10, true]], `${format}: status`);
      const tie = satellite(t, ["s1", "aaa"], sharedOf({ s1: v1({ lastUsedMs: 0 }) }, ["s1"]));
      assert.equal(pickLabel(tie, gem), "s1", `${format}: equal lastUsedMs yields to the canonical label`);
    }
    // Reserve: a cooled higher tier lets the local tier-10 account in before the lower tier.
    {
      const accounts = {
        hi: v1({ priority: 20, cooldownUntilMs: now + 60_000, quotaCooldowns: { "3p": now + 60_000 }, lastError: QUOTA_TEXT }),
        low: v1({ priority: 5 }),
      };
      const dir = satellite(t, ["hi", "low", "loc"], sharedOf(accounts, ["hi", "low"]));
      assert.equal(pickLabel(dir, claude), "loc", `${format}: local tier 10 before reserve tier 5`);
      assert.equal(pickLabel(dir, gem), "hi", `${format}: the free higher tier first`);
    }
  }
  // (2) v2: an archived owner record (no owner HOME) — its own tier and enabled.
  {
    const shared = ownerV2(t, { own: v1({ priority: 10, lastUsedMs: 5 }), arc: v1({ priority: 20 }), arcOff: v1({ priority: 0 }) }, ["own"]);
    const state = JSON.parse(shared);
    assert.equal(state.accounts.arc.inventoryPresent, false);
    const dir = satellite(t, ["own", "arc", "arcOff"], shared);
    assert.equal(pickLabel(dir, gem), "arc", "the archived record's tier 20 leads");
    const rows = Object.fromEntries(readPoolState(dir).accounts.map(({ label, localOnly, entry }) =>
      [label, [localOnly, entry.order, entry.priority, entry.enabled]]));
    assert.deepEqual(rows, { own: [false, 1, 10, true], arc: [true, 2, 20, true], arcOff: [true, 3, 10, false] });
    const only = satellite(t, ["own", "arcOff"], shared);
    assert.equal(pickLabel(only, { ...gem, excludeLabel: "own" }), null, "an archived record disabled by the owner is never picked");
    assert.equal(pickPoolAccount(only, { ...gem, excludeLabel: "own" }).waitCandidate, null);
  }
  // (3) Marks of a local account go to the satellite overlay; the shared file stays as is (v1 not migrated).
  for (const format of ["v1", "v2"]) {
    const shared = format === "v1" ? JSON.stringify({ accounts: { s1: v1({ lastUsedMs: 50 }) } }) :
      ownerV2(t, { s1: v1({ lastUsedMs: 50 }) }, ["s1"]);
    const dir = satellite(t, ["s1", "loc"], shared);
    const ledger = loadLedger(dir);
    markAccountUse(ledger, "loc");
    markAccountQuotaCooldown(ledger, "loc", now + 60_000, QUOTA_TEXT, "claude-sonnet-5-5");
    saveLegacy(dir, ledger);
    assert.equal(readFileSync(join(dir, "accounts-state.json"), "utf8"), shared, `${format}: shared bytes unchanged`);
    const overlay = JSON.parse(readFileSync(join(dir, "accounts-overlay.json"), "utf8")).accounts;
    assert.ok(overlay.loc.lastUsedMs >= now, `${format}: use mark in the overlay`);
    assert.equal(pickLabel(dir, claude), "s1", `${format}: the local account's 3P cooldown applies`);
    assert.equal(pickLabel(dir, gem), "s1", `${format}: its newer use mark applies`);
  }
  // (4) Once the owner lists the label, tier, position and enabled come from the shared file.
  {
    const dir = satellite(t, ["s1", "loc"], ownerV2(t, { s1: v1({ lastUsedMs: 50 }) }, ["s1"]));
    assert.equal(readPoolState(dir).accounts.find((a) => a.label === "loc").localOnly, true);
    const shared = ownerV2(t, { s1: v1({ lastUsedMs: 50 }), loc: v1({ priority: 30, lastUsedMs: 60 }) }, ["loc", "s1"]);
    writeFileSync(join(dir, "accounts-state.json"), shared);
    const loc = readPoolState(dir).accounts.find((a) => a.label === "loc");
    const ownerOrder = JSON.parse(shared).accounts.loc.order;
    assert.deepEqual([loc.localOnly, loc.entry.order, loc.entry.priority, loc.entry.enabled], [false, ownerOrder, 30, true]);
    assert.equal(pickLabel(dir, gem), "loc", "the shared tier 30 leads");
  }
});

// ---------------------------------------------------------------------------
// Merge over v1 (§3.1 п. 4, §3.2 «Слияние на v1»): over a v1 file, shared and the
// instance overlay merge exactly like main's loadLedger, so the effective
// group timers and the picked label equal main's loadLedger + pickAccount
// (kept verbatim in src/accounts.ts as the v1 bridge path), owner and satellite.
// ---------------------------------------------------------------------------

test("over v1, the merged view and the pick equal main's loadLedger + pickAccount on owner and satellite", (t) => {
  const now = Date.now();
  const families = ["gemini-4-neon", "claude-sonnet-5-5"];
  const W = now + 6_000, Q = now + 12_000, H = now + 60_000;
  const compare = (dir, what) => {
    const legacy = loadLedger(dir);
    const homes = listAccounts(dir);
    const view = Object.fromEntries(readPoolState(dir).accounts.map(({ label, entry }) => [label, entry]));
    for (const family of families) {
      for (const { label } of homes) {
        assert.equal(effectiveCooldownUntilMs(view[label], family), effectiveCooldownUntilMs(legacy.accounts[label], family),
          `${what}: ${label} ${family} effective timer`);
      }
      const old = pickAccount(legacy, homes, null, { family, nowMs: now });
      const res = pickPoolAccount(dir, { family, nowMs: now });
      assert.equal(res.picked?.label ?? res.waitCandidate?.label ?? null, old?.label ?? null, `${what}: ${family} pick`);
      if (old !== null) assert.equal(res.picked === null, res.waitCandidate !== null, `${what}: free vs wait`);
    }
    assert.equal(JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8")).schemaVersion, undefined, `${what}: still v1`);
  };
  const fixtures = {
    "(1) applicable shadow": [
      { a: v1({ lastUsedMs: 10 }), b: v1({ lastUsedMs: 20 }), c: v1({ lastUsedMs: 30 }) },
      { a: { ...v1({ cooldownUntilMs: Q, quotaCooldowns: { "3p": Q }, lastError: QUOTA_TEXT }), writtenMs: now } },
    ],
    "(1) stale shadow": [
      { a: v1({ lastUsedMs: 10 }), b: v1({ lastUsedMs: 20 }), c: v1({ lastUsedMs: 30 }) },
      { a: { ...v1({ cooldownUntilMs: Q, quotaCooldowns: { "3p": Q }, lastError: QUOTA_TEXT }), writtenMs: 5 } },
    ],
    "(2) reconciled shadow over an own shared whole timer": [
      { a: v1({ lastUsedMs: 10, cooldownUntilMs: H, lastError: "session start failed", cooldownUpdatedAtMs: 10 }),
        b: v1({ lastUsedMs: 20 }), c: v1({ lastUsedMs: 30 }) },
      { a: { ...v1({ lastUsedMs: 10 }), writtenMs: now, cooldownReconciledAtMs: now } },
    ],
    "(3) own whole timer on one side, a group on the other": [
      { a: v1({ lastUsedMs: 10, cooldownUntilMs: W, lastError: "network error" }), b: v1({ lastUsedMs: 20 }), c: v1({ lastUsedMs: 30 }) },
      { a: { ...v1({ cooldownUntilMs: Q, quotaCooldowns: { "3p": Q }, lastError: QUOTA_TEXT }), writtenMs: now } },
    ],
    "(4) a local label with an overlay record only": [
      { a: v1({ lastUsedMs: 10 }), b: v1({ lastUsedMs: 20 }) },
      { loc: { ...v1({ lastUsedMs: 5, cooldownUntilMs: Q, quotaCooldowns: { "3p": Q }, lastError: QUOTA_TEXT }), writtenMs: now } },
    ],
    "(5) parkedReason only in shared under an applicable shadow": [
      { a: v1({ lastUsedMs: 10, parkedReason: "auth-dead" }), b: v1({ lastUsedMs: 20 }), c: v1({ lastUsedMs: 30 }) },
      { a: { ...v1({ lastUsedMs: 10 }), writtenMs: now } },
    ],
  };
  for (const side of ["owner", "satellite"]) {
    for (const [name, [accounts, overlay]] of Object.entries(fixtures)) {
      const dir = makeTempPool(t, ["a", "b", "c", "loc"].filter((l) => l in accounts || l in overlay));
      if (side === "satellite") writeFileSync(join(dir, "pool-satellite"), "");
      writeV1(dir, accounts);
      writeFileSync(join(dir, "accounts-overlay.json"), JSON.stringify({ accounts: overlay }));
      compare(dir, `${side} ${name}`);
      // Ordinary marks keep v1.
      const ledger = loadLedger(dir);
      markAccountUse(ledger, "b");
      saveLegacy(dir, ledger);
      compare(dir, `${side} ${name} after a use mark`);
    }
  }

  // Randomized v1 + overlay fixtures; lastUsedMs values are distinct, so the
  // binary tie-break (§3.4 п. 3) never decides.
  let seed = 0xbeef;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed % n;
  };
  const timers = [0, W, Q, H];
  const reasons = [undefined, undefined, undefined, "auth-dead", null];
  const errors = [null, QUOTA_TEXT, "network error", "session start failed"];
  const randomRecord = (base) => {
    const cooldownUntilMs = timers[rnd(timers.length)];
    const record = v1({ lastUsedMs: base, cooldownUntilMs, lastError: errors[rnd(errors.length)] });
    const g = timers[rnd(timers.length)], p = timers[rnd(timers.length)];
    if (g > 0 || p > 0) record.quotaCooldowns = { ...(g > 0 ? { gemini: g } : {}), ...(p > 0 ? { "3p": p } : {}) };
    if (rnd(4) === 0) record.cooldownUpdatedAtMs = base;
    const reason = reasons[rnd(reasons.length)];
    if (reason !== undefined) record.parkedReason = reason;
    return record;
  };
  for (let scenario = 0; scenario < 120; scenario++) {
    const side = scenario % 2 === 0 ? "owner" : "satellite";
    const labels = ["a", "b", "c", "d"].slice(0, 2 + rnd(3));
    const dir = makeTempPool(t, labels);
    if (side === "satellite") writeFileSync(join(dir, "pool-satellite"), "");
    const accounts = {};
    const overlay = {};
    labels.forEach((label, i) => {
      const inShared = rnd(5) !== 0;
      if (inShared) {
        accounts[label] = randomRecord(100 * (i + 1));
        const tier = [20, 10, 10, 5, 0][rnd(5)];
        if (tier !== 10) accounts[label].priority = tier;
      }
      if (!inShared || rnd(2) === 0) {
        const o = randomRecord(100 * (i + 1) + 10 + rnd(50));
        o.writtenMs = rnd(3) === 0 ? 1 : now;
        if (rnd(3) === 0) o.cooldownReconciledAtMs = rnd(2) === 0 ? now : 1;
        overlay[label] = o;
      }
    });
    writeV1(dir, accounts);
    writeFileSync(join(dir, "accounts-overlay.json"), JSON.stringify({ accounts: overlay }));
    compare(dir, `random ${scenario} ${side} ${JSON.stringify({ accounts, overlay })}`);
  }
});

// The nearest opening is the minimum over the cooling eligible candidates
// whether or not a free one exists — main's nearestCooldownEnd did not look
// at free accounts at all, and the "cooling … reopens at" text and the
// auto-retry budget read it that way.
test("nearestUntilMs is the nearest opening among cooling candidates even when a free candidate exists", (t) => {
  const now = Date.now();
  const dir = makeTempPool(t, ["c1", "c2", "c3"]);
  setOrderAndConfig(dir, ["c1", "c2", "c3"], { accountSelection: "first" });
  const gem = { family: "gemini-4-neon", nowMs: now };
  const claude = { family: "claude-opus-5-5", nowMs: now };
  // Nothing cools: no nearest opening.
  assert.equal(pickPoolAccount(dir, gem).nearestUntilMs, null);
  withAccountsLock(dir, (canonical) => {
    const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
    st.accounts.c1.quotaCooldowns = { gemini: now + 90_000 };
    st.accounts.c1.cooldownUntilMs = now + 90_000;
    st.accounts.c2.quotaCooldowns = { gemini: now + 30_000 };
    st.accounts.c2.cooldownUntilMs = now + 30_000;
    writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st));
  });
  const withFree = pickPoolAccount(dir, gem);
  assert.equal(withFree.picked?.label, "c3", "c3 is free and picked");
  assert.equal(withFree.waitCandidate, null, "no wait candidate while a free account exists");
  assert.equal(withFree.nearestUntilMs, now + 30_000, "the nearest opening among c1 and c2, despite the free c3");
  // The same minimum once the free account is out of the selection.
  const allCooling = pickPoolAccount(dir, { ...gem, excludeLabel: "c3" });
  assert.equal(allCooling.picked, null);
  assert.equal(allCooling.waitCandidate?.label, "c2");
  assert.equal(allCooling.nearestUntilMs, now + 30_000);
  // A disabled account never contributes its window.
  mutatePoolState(dir, { kind: "setEnabled", label: "c2", enabled: false });
  assert.equal(pickPoolAccount(dir, gem).nearestUntilMs, now + 90_000);
  mutatePoolState(dir, { kind: "setEnabled", label: "c2", enabled: true });
  // Cooling is per group: nothing cools for 3P.
  assert.equal(pickPoolAccount(dir, claude).nearestUntilMs, null);
});

// ---------------------------------------------------------------------------
// Э7: own switch threshold per account (§3.1 «Свой порог аккаунта», §4.2, §5 п. 2).
// The quota layer of every candidate uses its effective threshold — its own
// `switchThreshold` when set, otherwise `pool.switchThreshold`.
// ---------------------------------------------------------------------------

function twoWindowRecord(now, byGroup) {
  const groups = {};
  for (const [group, w] of Object.entries(byGroup)) {
    groups[group] = [
      { bucketId: "5h", durationMs: 18_000_000, utilization: w.u5h, resetAtMs: now + w.reset5h, exhausted: w.u5h >= 1, observedAtMs: now - 1000 },
      { bucketId: "7d", durationMs: 604_800_000, utilization: w.u7d, resetAtMs: now + w.reset7d, exhausted: w.u7d >= 1, observedAtMs: now - 1000 },
    ];
  }
  return { lastAttemptAtMs: now - 1000, lastSuccessAtMs: now - 1000, lastResult: "success", failureCount: 0, errorCode: null, groups };
}
const setOwn = (dir, label, value) =>
  mutatePoolState(dir, { kind: "setSwitchThreshold", label, switchThreshold: value });
const activeOf = (dir, labels, now) => {
  const view = withAccountsLock(dir, (canonical) => readLockedRoutingView(canonical));
  const usage = JSON.parse(readFileSync(join(dir, "accounts-usage.json"), "utf8"));
  let routing = { schemaVersion: 1, active: {}, activity: {} };
  try {
    routing = JSON.parse(readFileSync(join(dir, "accounts-routing.json"), "utf8"));
  } catch {}
  const active = computeActiveGroups({
    state: view.state, mergedAccounts: view.accounts,
    homes: labels.map((label) => ({ label, home: join(dir, "accounts", label), proxy: null })),
    locallyAvailable: (l) => view.localHomes.has(l),
    usage, routing, nowMs: now, canonicalDir: dir,
  });
  return Object.fromEntries(labels.map((l) => [l, active.get(l) ?? []]));
};

test("own switchThreshold per account: equal usage and different own thresholds give different layers under all five strategies, for both groups and both windows", (t) => {
  const now = Date.now();
  const dir = makeTempPool(t, ["A", "B"]);
  // A is ahead of B for every strategy without thresholds: earlier lastUsedMs (lru),
  // the stay cursor, position 1 (first), fewer turns and a higher remaining rate
  // (spread), the nearest reset (expiring-first).
  writeV1(dir, {
    A: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null, priority: 10 },
    B: { cooldownUntilMs: 0, lastUsedMs: 50, lastError: null, priority: 10 },
  });
  setOrderAndConfig(dir, ["A", "B"], { switchThreshold: 0.98 });
  const equal = (resetA, resetB) => ({
    A: twoWindowRecord(now, {
      gemini: { u5h: 0.7, u7d: 0.7, reset5h: 3_600_000, reset7d: resetA },
      "3p": { u5h: 0.7, u7d: 0.7, reset5h: 3_600_000, reset7d: resetA },
    }),
    B: twoWindowRecord(now, {
      gemini: { u5h: 0.7, u7d: 0.7, reset5h: 3_600_000, reset7d: resetB },
      "3p": { u5h: 0.7, u7d: 0.7, reset5h: 3_600_000, reset7d: resetB },
    }),
  });
  writeUsage(dir, equal(3_600_000, 7_200_000));
  for (const group of ["gemini", "3p"]) updateRoutingCursor(dir, "A", group);
  withAccountsLock(dir, (canonical) => {
    for (const group of ["gemini", "3p"]) {
      recordRoutingDispatchLocked(canonical, "B", group, now);
      recordRoutingDispatchLocked(canonical, "B", group, now);
    }
  });
  for (const group of ["gemini", "3p"]) updateRoutingCursor(dir, "A", group);
  const families = { gemini: "gemini-4-neon", "3p": "claude-opus-5-5" };
  const strategies = ["lru", "stay", "first", "spread", "expiring-first"];
  const pickAll = (expected, note) => {
    for (const strategy of strategies) {
      mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
      for (const [group, family] of Object.entries(families)) {
        assert.equal(pickLabel(dir, { family, nowMs: now }), expected, `${note}: ${strategy}/${group}`);
      }
      const active = activeOf(dir, ["A", "B"], now);
      assert.deepEqual(active[expected], ["gemini", "3p"], `${note}: ${strategy} activeGroups marks ${expected}`);
    }
  };
  // Without own thresholds every strategy picks A.
  pickAll("A", "no own thresholds");
  // Own A 0.5 (0.7 is at/above), own B 0.9 (below): B for every strategy and both groups.
  setOwn(dir, "A", 0.5);
  setOwn(dir, "B", 0.9);
  pickAll("B", "A 0.5 / B 0.9");
  const active = activeOf(dir, ["A", "B"], now);
  assert.deepEqual(active.A, [], "A is not active while above its own threshold");
  // Swapped thresholds: A again.
  setOwn(dir, "A", 0.9);
  setOwn(dir, "B", 0.5);
  pickAll("A", "A 0.9 / B 0.5");
  // Only the 7d window over A's own threshold: the one threshold covers every window.
  setOwn(dir, "A", 0.5);
  setOwn(dir, "B", 0.9);
  const sevenDayOnly = (reset) => twoWindowRecord(now, {
    gemini: { u5h: 0.2, u7d: 0.7, reset5h: 3_600_000, reset7d: reset },
    "3p": { u5h: 0.2, u7d: 0.7, reset5h: 3_600_000, reset7d: reset },
  });
  writeUsage(dir, { A: sevenDayOnly(3_600_000), B: sevenDayOnly(7_200_000) });
  pickAll("B", "7d only over A's own threshold");
});

test("without own thresholds the selection equals the pool-threshold selection on every strategy and fixture", (t) => {
  const now = Date.now();
  const labels = ["t1", "t2", "t3", "t4", "r1", "r2"];
  const dir = makeTempPool(t, labels);
  writeV1(dir, {
    t1: { cooldownUntilMs: 0, lastUsedMs: 40, lastError: null, priority: 20 },
    t2: { cooldownUntilMs: 0, lastUsedMs: 10, lastError: null, priority: 20 },
    t3: { cooldownUntilMs: 0, lastUsedMs: 30, lastError: null, priority: 20 },
    t4: { cooldownUntilMs: 0, lastUsedMs: 20, lastError: null, priority: 20 },
    r1: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 10 },
    r2: { cooldownUntilMs: 0, lastUsedMs: 5, lastError: null, priority: 10 },
  });
  setOrderAndConfig(dir, ["t3", "r1", "t1", "t4", "r2", "t2"]);
  withAccountsLock(dir, (canonical) => {
    recordRoutingDispatchLocked(canonical, "t2", "gemini", now);
    recordRoutingDispatchLocked(canonical, "t4", "3p", now);
  });
  updateRoutingCursor(dir, "t4", "gemini");
  updateRoutingCursor(dir, "t1", "3p");

  const rec = (utilization, opts = {}) => {
    const observedAtMs = opts.stale ? now - 20 * 60_000 : now - 1000;
    const w = (bucketId, durationMs, reset) => ({
      bucketId, durationMs, utilization, resetAtMs: now + reset, exhausted: opts.exhausted === true, observedAtMs,
    });
    const windows = [w("5h", 18_000_000, opts.reset ?? 3_600_000), w("7d", 604_800_000, (opts.reset ?? 3_600_000) * 3)];
    return { lastAttemptAtMs: now - 1000, lastSuccessAtMs: now - 1000, lastResult: "success", failureCount: 0, errorCode: null,
      groups: { gemini: windows, "3p": windows } };
  };
  const kinds = (T) => ({
    below: () => rec(Math.max(0, T - 0.1), { reset: 1_800_000 }),
    at: () => rec(T, { reset: 2_400_000 }),
    above: () => rec(Math.min(1, T + 0.01), { reset: 1_200_000 }),
    unknown: () => undefined,
    stale: () => rec(0.1, { stale: true }),
    exhausted: () => rec(1, { exhausted: true, reset: 600_000 }),
  });
  const kindNames = ["below", "at", "above", "unknown", "stale", "exhausted"];
  // Rotations of the usage kinds over the six accounts, plus cooldown variants:
  // every top-tier account cooled for gemini (reserve tier picks), and every
  // account cooled for gemini (wait candidate).
  const scenarios = [];
  for (let shift = 0; shift < kindNames.length; shift++) scenarios.push({ shift, cool: [] });
  scenarios.push({ shift: 1, cool: ["t1", "t2", "t3", "t4"] });
  scenarios.push({ shift: 2, cool: labels });
  const apply = (T, scenario) => {
    const k = kinds(T);
    const usage = {};
    labels.forEach((label, i) => {
      const value = k[kindNames[(i + scenario.shift) % kindNames.length]]();
      if (value !== undefined) usage[label] = value;
    });
    writeUsage(dir, usage);
    withAccountsLock(dir, (canonical) => {
      const st = JSON.parse(readFileSync(join(canonical, "accounts-state.json"), "utf8"));
      labels.forEach((label, i) => {
        const entry = st.accounts[label];
        if (scenario.cool.includes(label)) {
          entry.quotaCooldowns = { gemini: now + 60_000 + i * 10_000 };
          entry.cooldownUntilMs = now + 60_000 + i * 10_000;
        } else {
          delete entry.quotaCooldowns;
          entry.cooldownUntilMs = 0;
        }
      });
      writeFileSync(join(canonical, "accounts-state.json"), JSON.stringify(st));
    });
  };
  const outcome = () => {
    const result = {};
    for (const family of ["gemini-4-neon", "claude-opus-5-5"]) {
      const sel = pickPoolAccount(dir, { family, nowMs: now });
      result[family] = {
        picked: sel.picked?.label ?? null,
        layer: sel.chosenLayer.map((c) => c.label),
        wait: sel.waitCandidate?.label ?? null,
      };
    }
    result.active = activeOf(dir, labels, now);
    return result;
  };
  let compared = 0;
  for (const strategy of ["lru", "stay", "first", "spread", "expiring-first"]) {
    mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
    for (const T of [0, 0.5, 0.98, 1]) {
      mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: T });
      const withoutOwn = scenarios.map((scenario) => {
        apply(T, scenario);
        return outcome();
      });
      for (const label of labels) setOwn(dir, label, T);
      scenarios.forEach((scenario, i) => {
        apply(T, scenario);
        assert.deepEqual(outcome(), withoutOwn[i], `${strategy}, pool ${T}, scenario ${i}: own = pool gives the same selection`);
        compared++;
      });
      for (const label of labels) setOwn(dir, label, null);
    }
  }
  assert.equal(compared, 5 * 4 * scenarios.length);
  const st = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  assert.ok(labels.every((label) => !Object.hasOwn(st.accounts[label], "switchThreshold")), "own thresholds removed");
});

test("own threshold edges 0 and 1, reset to the pool default, a pool threshold change leaves own thresholds, all at their own threshold stay in the tier", (t) => {
  const now = Date.now();
  const dir = makeTempPool(t, ["A", "B", "C"]);
  writeV1(dir, {
    A: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 20 },
    B: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 20 },
    C: { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 10 },
  });
  setOrderAndConfig(dir, ["A", "B", "C"], { accountSelection: "first", switchThreshold: 0.98 });
  const gem = { family: "gemini-4-neon", nowMs: now };
  const usage = (a, b, c = 0) =>
    writeUsage(dir, { A: usageRecord(now, { gemini: a }), B: usageRecord(now, { gemini: b }), C: usageRecord(now, { gemini: c }) });

  // Own 0: any fresh measurement, 0 % included, is the last layer.
  setOwn(dir, "A", 0);
  usage(0, 0.5);
  assert.equal(pickLabel(dir, gem), "B", "own 0: 0 % used is at/above");
  // Own 1: 0.999 stays in the first layer; 1 and exhaustion are the last layer.
  setOwn(dir, "A", 1);
  usage(0.999, 0.5);
  assert.equal(pickLabel(dir, gem), "A", "own 1: 0.999 is below");
  usage(0.999, 0.99);
  assert.equal(pickLabel(dir, gem), "A", "own 1 at 0.999 beats B over the pool threshold");
  usage(1, 0.5);
  assert.equal(pickLabel(dir, gem), "B", "own 1: 100 % / exhausted is at/above");

  // Reset to the pool default.
  setOwn(dir, "A", 0.5);
  usage(0.7, 0.7);
  assert.equal(pickLabel(dir, gem), "B", "own 0.5: 0.7 is at/above");
  setOwn(dir, "A", null);
  assert.equal(pickLabel(dir, gem), "A", "back to the pool 0.98: 0.7 is below");

  // A pool threshold change moves only accounts without an own threshold.
  setOwn(dir, "A", 0.6);
  usage(0.7, 0.7);
  assert.equal(pickLabel(dir, gem), "B", "A own 0.6 at/above, B pool 0.98 below");
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.5 });
  assert.equal(pickLabel(dir, gem), "A", "pool 0.5: B at/above too, first by position");
  mutatePoolState(dir, { kind: "setPoolConfig", key: "switchThreshold", value: 0.99 });
  assert.equal(pickLabel(dir, gem), "B", "pool 0.99: B below again, A keeps its own 0.6");
  const st = JSON.parse(readFileSync(join(dir, "accounts-state.json"), "utf8"));
  assert.equal(st.accounts.A.switchThreshold, 0.6);
  assert.equal(Object.hasOwn(st.accounts.B, "switchThreshold"), false);

  // Every free account of the top tier at/above its own threshold: the pick stays in
  // the tier, the lower tier with headroom is reserve.
  setOwn(dir, "A", 0.5);
  setOwn(dir, "B", 0.4);
  usage(0.6, 0.45, 0);
  for (const strategy of ["lru", "stay", "first", "spread", "expiring-first"]) {
    mutatePoolState(dir, { kind: "setPoolConfig", key: "accountSelection", value: strategy });
    const label = pickLabel(dir, gem);
    assert.ok(label === "A" || label === "B", `${strategy}: stays in the top tier (${label})`);
  }
});

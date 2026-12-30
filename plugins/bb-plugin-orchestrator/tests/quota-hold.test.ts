/** orchestrator §52 (PLUG-591): the term of a quota hold and its storage. */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createBbCli } from "../src/bb-cli.js";
import { makeTempDir } from "./helpers/temp.js";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILTIN_LONG_QUOTA_PATTERNS,
  classifyQuotaHold,
  parseResetTime,
  probeAllowedFor,
  usageResetAt,
} from "../src/quota-hold.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-28T12:00:00Z");

const classify = (text: string, extra: Partial<Parameters<typeof classifyQuotaHold>[0]> = {}) =>
  classifyQuotaHold({
    text,
    at: NOW,
    now: NOW,
    longPatterns: BUILTIN_LONG_QUOTA_PATTERNS,
    shortMinutes: 15,
    longMinutes: 1440,
    probeAllowed: true,
    ...extra,
  });

const SHORT = { kind: "short", until: NOW + 15 * MIN, probeAt: null };
const LONG = { kind: "long", until: NOW + DAY + HOUR, probeAt: NOW + DAY };
const PI_TEXT =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. " +
  "Upgrade your plan or wait for it to reset.";

test("§52.1: the provider texts of the defect table", () => {
  assert.deepEqual(classify(PI_TEXT), LONG);
  assert.deepEqual(
    classify("Individual quota reached. Please upgrade your subscription. Resets in 2h2m2s."),
    { kind: "reset", until: NOW + 2 * HOUR + 2 * MIN + 2000 + MIN, probeAt: null },
  );
  assert.deepEqual(classify("account in quota cooldown"), SHORT);
  const daily = classify(
    "Daily usage limit exceeded: 100/100. It resets at 2026-11-29 16:00 UTC (2026-11-30 00:00 UTC+8).",
  );
  assert.equal(daily.kind, "reset");
  assert.equal(daily.until, Date.parse("2026-11-29T16:01:00Z"));
  assert.equal(daily.probeAt, NOW + DAY, "further away than one step — probed on the way");
  assert.deepEqual(classify("Your weekly usage quota has been exhausted. Try later."), LONG);
  assert.deepEqual(classify("Your workspace is out of credits. Add credits."), SHORT);
});

test("§52.1 п.2: every form of a reset time", () => {
  const cases: [string, number][] = [
    ["Resets in 148h27m11s", 148 * HOUR + 27 * MIN + 11_000],
    ["resets in 2 hours", 2 * HOUR],
    ["RESETS IN 1 day, 3 hours", DAY + 3 * HOUR],
    ["resets in 3 days and 5 minutes.", 3 * DAY + 5 * MIN],
    ["resets in 45 mins 30 secs", 45 * MIN + 30_000],
    ["resets at 2026-11-28T15:00:30Z", 3 * HOUR + 30_000],
    ["resets at 2026-11-28 18:00 +03:00", 3 * HOUR],
    ['{"error":{"resetsAt":"2026-11-28T15:00:00Z"}}', 3 * HOUR],
    ['{"resets_at": "2026-11-28T15:00:00.500+00:00"}', 3 * HOUR + 500],
    [`{"reset_at":${(NOW + 3 * HOUR) / 1000}}`, 3 * HOUR],
    [`{"resetsAt":${NOW + 3 * HOUR}}`, 3 * HOUR],
    ['body: "{\\"resetsAt\\":\\"2026-11-28T15:00:00Z\\"}"', 3 * HOUR],
    ["resets in 1h; {\"resetsAt\":\"2026-11-28T17:00:00Z\"}", 5 * HOUR],
    ["resets in 5h; it resets at 2026-11-20 00:00 UTC", 5 * HOUR],
  ];
  for (const [text, ms] of cases) assert.equal(parseResetTime(text, NOW, NOW), NOW + ms, text);
});

test("§52.1 п.2: what is not a reset time", () => {
  for (const text of [
    "try again in 5s",
    "retry after 30 seconds",
    "resets at 2026-11-29 16:00",
    "resets at 2026-11-30 00:00 UTC+8",
    "resets at 2026-11-20 16:00 UTC",
    "resets in 36 days",
    "resets in 2 months",
    "resets soon",
    '{"resetsAt":"2026-11-29T16:00:00"}',
    '{"resetsAt":12345}',
    "upgrade your monthly plan",
    "5-hour third-party usage limit reached",
    "Individual quota reached.",
  ]) assert.deepEqual(classify(text), SHORT, text);
});

test("§52.1 п.2: `resets in` counts from the refusal, not from the handling", () => {
  const text = "Individual quota reached. Resets in 2h2m2s.";
  const plan = classify(text, { at: NOW - HOUR });
  assert.equal(plan.until, NOW - HOUR + 2 * HOUR + 2 * MIN + 2000 + MIN);
  assert.deepEqual(classify(text, { at: NOW - 3 * HOUR }), SHORT, "already open");
});

test("§52.1 п.3: agy phrases need their window; a named time wins over the pattern", () => {
  for (const window of ["Weekly", "Monthly"]) {
    for (const what of [
      "individual quota reached", "individual usage limit reached",
      "third-party quota reached", "third-party usage limit reached",
    ]) {
      assert.deepEqual(classify(`${window} ${what}.`), LONG);
      const dated = classify(`${window} ${what}. Resets in 57h.`);
      assert.deepEqual(dated, { kind: "reset", until: NOW + 57 * HOUR + MIN, probeAt: NOW + DAY });
    }
  }
  assert.equal(classify(`${PI_TEXT} It resets at 2026-12-01 00:00 UTC`).kind, "reset");
  assert.deepEqual(
    classify("Plan cap hit", { longPatterns: [...BUILTIN_LONG_QUOTA_PATTERNS, "plan CAP"] }), LONG,
  );
});

test("§52.1/§52.4: without a probe `long` ends exactly at its term", () => {
  assert.deepEqual(classify(PI_TEXT, { probeAllowed: false }), { kind: "long", until: NOW + DAY, probeAt: null });
  assert.equal(classify("resets in 57h", { probeAllowed: false }).probeAt, null);
});

test("§52.1 п.5: only fully used windows of the right model count", async () => {
  const at = (h: number) => new Date(NOW + h * HOUR).toISOString();
  const w = (usedPercent: number, resetsAt: string | null, model?: string) =>
    ({ label: "w", usedPercent, resetsAt, ...(model ? { model } : {}) }) as never;
  const ask = (windows: never[], model: string | null = "claude-opus-5-5", status = "ok") =>
    usageResetAt({ status, windows }, async () => model, NOW);
  assert.equal(await ask([w(100, at(2)), w(100, at(50)), w(99, at(90))]), NOW + 50 * HOUR);
  assert.equal(await ask([w(99, at(2))]), null);
  assert.equal(await ask([w(100, at(2))], null, "error"), null);
  assert.equal(await ask([w(100, null), w(100, at(-1)), w(100, at(24 * 36))]), null);
  assert.equal(await ask([w(100, at(9), "sonnet")]), null);
  assert.equal(await ask([w(100, at(9), "opus")]), NOW + 9 * HOUR);
  assert.equal(await usageResetAt(undefined, async () => null, NOW), null);
});

test("§52.4 п.3: who may be probed", () => {
  const policy = {
    version: 1,
    routes: {
      open: { preset: "a", provider: "agy", trust: "public" },
      raised: { preset: "b", provider: "pi", trust: "trusted-cloud" },
      plain: { preset: "c", provider: "pi" },
    },
  } as never;
  assert.equal(probeAllowedFor(policy, "open", "agy"), false);
  assert.equal(probeAllowedFor(policy, "raised", "pi"), true);
  assert.equal(probeAllowedFor(policy, "plain", "pi"), false);
  assert.equal(probeAllowedFor(policy, "gone", "agy"), false);
  assert.equal(probeAllowedFor(policy, "preset:x", "agy"), true);
  assert.equal(probeAllowedFor(policy, "preset:x", "pi"), false);
});

// ── Storage (§52.3, §52.4 п.4) ───────────────────────────────────────

const makeStore = (db = new Database(":memory:")) => {
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
};

test("§52.3 п.1: the migration keeps the old rows as `short`", () => {
  const index = MIGRATIONS.findIndex((m) => /ADD COLUMN probe_thread_id/.test(m));
  assert.ok(index > 0);
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, index)) db.exec(m);
  db.exec(`INSERT INTO route_holds VALUES ('zen', 'quota', ${NOW + HOUR}, 'old')`);
  for (const m of MIGRATIONS.slice(index)) db.exec(m);
  const row = new DelegationStore(db).getHold("zen", NOW)!;
  assert.equal(row.kind, "short");
  assert.equal(row.until, NOW + HOUR);
  assert.equal(row.reason, "old");
  assert.equal(row.token, null);
  assert.equal(row.probe_at, null);
});

test("§52.3 п.3: a short hold never shortens a live long one", () => {
  const { store } = makeStore();
  const at = { now: NOW };
  assert.equal(store.hold("g", NOW + DAY, "long", "quota", { ...at, kind: "long", token: "t1", probeAt: NOW + HOUR, probeRoute: "r" }), true);
  assert.equal(store.hold("g", NOW + 15 * MIN, "unavailable", "quota", at), false);
  assert.equal(store.getHold("g", NOW)!.until, NOW + DAY);
  assert.equal(store.getHold("g", NOW)!.kind, "long");
  assert.equal(store.hold("g", NOW + 2 * DAY, "longer", "quota", { ...at, kind: "reset" }), true);
  assert.equal(store.getHold("g", NOW)!.reason, "longer");
  assert.equal(store.getHold("g", NOW)!.probe_at, null);
  // An expired one is replaced whatever its kind.
  assert.equal(store.hold("g", NOW + 3 * DAY + MIN, "new", "quota", { now: NOW + 3 * DAY }), true);
  // The sandbox scope keeps overwriting, and never touches the quota row.
  store.hold("g", NOW + DAY, "sandbox-unavailable: a", "sandbox", at);
  assert.equal(store.hold("g", NOW + HOUR, "sandbox-unavailable: b", "sandbox", at), true);
  assert.equal(store.getHold("g", NOW, "sandbox")!.until, NOW + HOUR);
  assert.equal(store.getHold("g", NOW, "quota")!.reason, "new");
});

test("§52.3 п.3: replaceHold and releaseHolds act for the owner only", () => {
  const { store } = makeStore();
  store.hold("g", NOW + DAY, "x", "quota", { now: NOW, kind: "long", token: "mine" });
  assert.equal(store.replaceHold("g", "other", { until: NOW + 1 }), false);
  assert.equal(store.getHold("g", NOW)!.until, NOW + DAY);
  assert.equal(store.replaceHold("g", "mine", { until: NOW + HOUR, kind: "reset", probe_at: null }), true);
  assert.equal(store.getHold("g", NOW)!.until, NOW + HOUR);
  assert.equal(store.releaseHolds("other"), 0);
  assert.equal(store.releaseHolds("mine"), 1);
});

test("§52.4 п.4: one claim per step, shared by every group of the route", () => {
  const { db, store } = makeStore();
  const second = new DelegationStore(db);
  const extra = { now: NOW, kind: "long" as const, probeAt: NOW + DAY };
  store.hold("a", NOW + DAY + HOUR, "x", "quota", { ...extra, token: "t", probeRoute: "preset:one" });
  store.hold("b", NOW + DAY + HOUR, "x", "quota", { ...extra, token: "t", probeRoute: "preset:one" });
  store.hold("c", NOW + DAY + HOUR, "x", "quota", { ...extra, token: "u", probeRoute: "other" });
  const claim = (s: DelegationStore, now: number, token: string) =>
    s.claimProbe({ now, stepMs: DAY, minHoldMs: 15 * MIN, token });
  assert.equal(claim(store, NOW + DAY - 1, "p0").length, 0, "not due yet");
  const due = NOW + DAY + 50 * MIN;
  const rows = claim(store, due, "p1");
  assert.deepEqual(rows.map((r) => r.quota_group), ["a", "b"]);
  assert.ok(rows.every((r) => r.probe_started_at === due && r.probe_at === due + DAY));
  assert.ok(rows.every((r) => r.until === due + 15 * MIN), "extended to cover the probe");
  assert.equal(claim(second, due, "p2").length, 0, "another instance finds nothing");
  assert.equal(second.activeProbeHold()!.token, "p1");
  store.setProbeThread("p1", "thr_p");
  assert.equal(second.activeProbeHold()!.probe_thread_id, "thr_p");
  store.finishProbe("p1");
  assert.deepEqual(claim(store, due, "p3").map((r) => r.quota_group), ["c"]);
  store.finishProbe("p3");
  assert.equal(claim(store, due + 5 * MIN, "p4").length, 0, "no second probe within the step");
  // A `reset` hold ending before the next step is not probed again.
  store.hold("d", NOW + 30 * HOUR, "x", "quota", { now: NOW, kind: "reset", token: "d", probeAt: NOW + DAY, probeRoute: "d" });
  assert.equal(claim(store, NOW + DAY, "p5").find((r) => r.quota_group === "d")!.probe_at, null);
});

test("§52.4 п.5: `unsetEnv` keeps a variable away from the child process", async () => {
  const bin = join(makeTempDir("plug591-bb-"), "bb");
  writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "${BB_THREAD_ID-unset}" "$PLUG591"\n');
  chmodSync(bin, 0o755);
  const saved = process.env.BB_THREAD_ID;
  process.env.BB_THREAD_ID = "thr_me";
  process.env.PLUG591 = "kept";
  try {
    const cli = createBbCli(bin);
    assert.equal((await cli.run([])).stdout, "thr_me|kept");
    assert.equal((await cli.run([], { unsetEnv: ["BB_THREAD_ID"] })).stdout, "unset|kept");
  } finally {
    delete process.env.PLUG591;
    if (saved === undefined) delete process.env.BB_THREAD_ID;
    else process.env.BB_THREAD_ID = saved;
  }
});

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
  createQuotaProbe,
  EMPTY_BALANCE_PATTERNS,
  isEmptyBalance,
  parseResetTime,
  PROBE_PROMPT,
  probeAllowedFor,
  usageResetAt,
} from "../src/quota-hold.js";
import { createEgressGuard } from "../src/egress-guard.js";
import { parsePolicy as loadPolicy, pickRoute } from "../src/policy.js";
import {
  BUILTIN_QUOTA_PATTERNS,
  erroredThreadCause,
  isCoordinatorQuotaError,
  turnTailVerdict,
} from "../src/watchdog.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { PUBLIC_EGRESS_SAMPLES } from "./fixtures/leak-samples.js";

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

// ── §64.8 (PLUG-648): Empty Balance & Guarded Direct Balance Probe (T40–T48) ──

test("T40: every empty-balance phrase and 402 form yields long hold; guarded/trusted get 1500m+probe, other public gets 1440m without probe", () => {
  const positiveTexts = [
    ...EMPTY_BALANCE_PATTERNS,
    "INSUFFICIENT_QUOTA: account balance empty",
    "402 Payment required",
    "HTTP 402 balance empty",
    "status code 402",
    "status: 402",
    "error: 402",
  ];
  for (const text of positiveTexts) {
    assert.equal(isEmptyBalance(text), true, `expected empty balance: ${text}`);
    // Guarded / trusted (probeAllowed: true) -> until = now + 1500m, probeAt = now + 1440m
    assert.deepEqual(classify(text, { probeAllowed: true }), {
      kind: "long",
      until: NOW + 1500 * MIN,
      probeAt: NOW + 1440 * MIN,
    }, text);
    // Other public (probeAllowed: false) -> until = now + 1440m, probeAt = null
    assert.deepEqual(classify(text, { probeAllowed: false }), {
      kind: "long",
      until: NOW + 1440 * MIN,
      probeAt: null,
    }, text);
  }
  // Status 402 in structured field (even without text)
  assert.equal(isEmptyBalance("", 402), true);
  assert.deepEqual(classify("request rejected", { status: 402, probeAllowed: true }), {
    kind: "long",
    until: NOW + 1500 * MIN,
    probeAt: NOW + 1440 * MIN,
  });

  // probeAllowedFor with guarded flag
  const pol = loadPolicy(JSON.stringify({
    version: 1,
    routes: {
      "a6-guard": { preset: "p-a6", provider: "pi", model: "a6api-guard/claude-opus-5-6" },
      "pub-plain": { preset: "p-pub", provider: "acp-opencode" },
      trusted: { preset: "p-tr", provider: "claude-code" },
    },
    levels: { simple: { chain: ["a6-guard", "pub-plain", "trusted"] } },
    publicEgress: { gateways: ["a6api"], projects: [], port: 18791 },
  })).policy!;
  assert.equal(probeAllowedFor(pol, "a6-guard", "pi", true), true);
  assert.equal(probeAllowedFor(pol, "pub-plain", "acp-opencode", false), false);
  assert.equal(probeAllowedFor(pol, "trusted", "claude-code", false), true);
});

test("T41: non-balance 402 mentions, bare current quota, and insufficient credits without 402 are not empty balance", () => {
  for (const text of [
    "read 1402 tokens",
    "port 402 is busy",
    "You exceeded your current quota",
    "insufficient credits",
  ]) {
    assert.equal(isEmptyBalance(text), false, `must NOT be empty balance: ${text}`);
    assert.deepEqual(classify(text), SHORT, `must stay short: ${text}`);
  }
});

test("T42: empty balance with resets in 2h yields reset hold", () => {
  const plan = classify("HTTP 402 insufficient_quota; resets in 2h", { status: 402 });
  assert.equal(plan.kind, "reset");
  assert.equal(plan.until, NOW + 2 * HOUR + MIN);
});

test("T43: empty balance is classified as quota across provider/error, turn.failed without text, thread.failed, helper, and coordinator", () => {
  // 1) provider/error with status 402 (no category) -> erroredThreadCause returns quota with status 402
  const evProviderErr = [
    {
      seq: 2,
      type: "provider/error",
      createdAt: NOW,
      data: { message: "gateway rejected", errorInfo: { httpStatusCode: 402 } },
    },
  ];
  const c1 = erroredThreadCause(evProviderErr, NOW - 1000, BUILTIN_QUOTA_PATTERNS);
  assert.ok(c1.quota, "provider/error with 402 must classify as quota");
  assert.equal(c1.quota!.status, 402);
  assert.equal(classify(c1.quota!.text ?? "", { status: c1.quota!.status }).kind, "long");

  // 2) turn.failed without text, journal carries insufficient_balance
  const evTurnFailed = [
    { seq: 3, type: "turn.failed", createdAt: NOW, data: {} },
    { seq: 2, type: "provider/error", createdAt: NOW - 100, data: { message: "insufficient_balance" } },
  ];
  const c2 = erroredThreadCause(evTurnFailed, NOW - 1000, BUILTIN_QUOTA_PATTERNS);
  assert.ok(c2.quota, "turn.failed with empty-balance provider/error must classify as quota");
  assert.equal(classify(c2.quota!.text ?? "").kind, "long");

  // 3) thread.failed text with payment required
  assert.equal(isEmptyBalance("thread.failed: payment required"), true);

  // 4) Coordinator quota check with empty balance text and status 402
  const pol = loadPolicy(JSON.stringify({
    version: 1,
    routes: { a6: { preset: "p", provider: "pi" } },
    levels: { simple: { chain: ["a6"] } },
  })).policy!;
  assert.equal(isCoordinatorQuotaError("余额不足", null, "pi", pol), true);
  assert.equal(isCoordinatorQuotaError("gateway rejected", null, "pi", pol, 402), true);
});

test("T44: two routes in one quotaGroup are both closed after empty-balance hold and pickRoute moves to another group", () => {
  const pol = loadPolicy(JSON.stringify({
    version: 1,
    routes: {
      "a6-opus": { preset: "p1", provider: "pi", quotaGroup: "a6api", trust: "trusted-cloud" },
      "a6-sonnet": { preset: "p2", provider: "pi", quotaGroup: "a6api", trust: "trusted-cloud" },
      fallback: { preset: "p3", provider: "claude-code", quotaGroup: "anthropic", trust: "trusted-cloud" },
    },
    levels: { simple: { chain: ["a6-opus", "a6-sonnet", "fallback"] } },
  })).policy!;
  const { store } = makeStore();
  const plan = classify("insufficient_quota", { status: 402 });
  store.hold("a6api", plan.until, "empty balance", "quota", { now: NOW, kind: plan.kind, probeAt: plan.probeAt });
  const held = store.heldGroups(NOW, "quota");
  const picked = pickRoute(pol, "simple", { heldGroups: held });
  assert.equal(picked.name, "fallback");
});

test("T45–T48: guarded direct balance probe timing, outcomes (200/402/500/disconnect/timeout), body minimalism, no BB thread, and restart safety", async () => {
  let upstreamMode: "200" | "402" | "500" | "drop" | "hang" = "200";
  const upstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeUpstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        /* ignore */
      }
      upstreamCalls.push({ url: req.url ?? "/", body });
      if (upstreamMode === "drop") {
        res.destroy();
        return;
      }
      if (upstreamMode === "hang") {
        // Hold open until aborted
        return;
      }
      if (upstreamMode === "402") {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "insufficient_balance" } }));
        return;
      }
      if (upstreamMode === "500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "internal server error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "probe-ok" }));
    });
  });
  await new Promise<void>((resolve) => fakeUpstream.listen(0, "127.0.0.1", () => resolve()));
  const addr = fakeUpstream.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const tmpDir = mkdtempSync("/tmp/bb-t45-");
  const modelsPath = join(tmpDir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        a6api: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "$TEST_PROBE_KEY",
          models: [{ id: "claude-opus-5-6" }],
        },
      },
    }),
  );

  const policy = loadPolicy(JSON.stringify({
    version: 1,
    routes: {
      "a6-guard": { preset: "p-a6-guard", provider: "pi", model: "a6api-guard/claude-opus-5-6" },
      "plain-pub": { preset: "p-plain", provider: "acp-opencode" },
    },
    levels: { simple: { chain: ["a6-guard", "plain-pub"] } },
    publicEgress: { gateways: ["a6api"], projects: [], port: 18791 },
  })).policy!;

  let currentNow = NOW;
  const guard = createEgressGuard({
    modelsJsonPath: modelsPath,
    env: { TEST_PROBE_KEY: PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey },
    probeTimeoutMs: 150,
    now: () => currentNow,
  });

  let cliSpawnCalled = 0;
  const fakeBbCli = {
    run: async (args: readonly string[]) => {
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
        const name = args[3];
        if (name === "p-a6-guard") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              preset: { name, providerId: "pi", modelId: "a6api-guard/claude-opus-5-6" },
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ preset: { name, providerId: "acp-opencode", modelId: "x" } }),
          stderr: "",
        };
      }
      if (args[0] === "thread" && args[1] === "spawn") cliSpawnCalled += 1;
      return { exitCode: 1, stdout: "", stderr: "unexpected cli call" };
    },
  };

  try {
    const { store } = makeStore();
    const probe = createQuotaProbe({
      store,
      bbCli: fakeBbCli as never,
      threads: {} as never,
      loadPolicy: async () => ({ policy }),
      cancelRetries: async () => true,
      turnTailVerdict,
      quotaPatterns: BUILTIN_QUOTA_PATTERNS,
      probeGuardedGateway: (gw, model, patterns) => guard.probeGateway(gw, model, patterns),
      now: () => currentNow,
      log: {},
    });

    // T45 + T47: hold until NOW + 1500m, probe at NOW + 1440m
    store.hold("a6api", NOW + 1500 * MIN, "empty balance", "quota", {
      now: NOW,
      kind: "long",
      token: "tok-1",
      probeAt: NOW + 1440 * MIN,
      probeRoute: "a6-guard",
    });

    // Before due -> 0 requests
    currentNow = NOW + 1439 * MIN;
    await probe.tick();
    assert.equal(upstreamCalls.length, 0);

    // Due (200 OK) -> 1 request, hold cleared, second tick -> still 1 request; T47 body exact & 0 threads spawned
    currentNow = NOW + 1440 * MIN;
    upstreamMode = "200";
    await probe.tick();
    await probe.tick();
    assert.equal(upstreamCalls.length, 1);
    assert.equal(cliSpawnCalled, 0, "guarded probe must never spawn a BB thread");
    assert.equal(store.getHold("a6api", currentNow), undefined, "200 clears hold");
    assert.deepEqual(upstreamCalls[0]!.body, {
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: PROBE_PROMPT }],
      max_tokens: 1,
    });

    // T46: 402 -> long hold renewed for another full day
    const t402 = currentNow + HOUR;
    currentNow = t402;
    store.hold("a6api", t402 + 1500 * MIN, "empty", "quota", {
      now: t402,
      kind: "long",
      token: "tok-402",
      probeAt: t402 + 1440 * MIN,
      probeRoute: "a6-guard",
    });
    currentNow = t402 + 1440 * MIN;
    upstreamMode = "402";
    await probe.tick();
    const after402 = store.getHold("a6api", currentNow);
    assert.ok(after402);
    assert.equal(after402!.kind, "long");
    assert.equal(after402!.until, currentNow + 1500 * MIN);
    assert.equal(after402!.probe_at, currentNow + 1440 * MIN);

    // T46: 500, connection drop, and timeout -> "other error" (hold stays, no second probe in step)
    for (const mode of ["500", "drop", "hang"] as const) {
      const tStart = currentNow + 2 * DAY;
      currentNow = tStart;
      store.releaseHolds("tok-402");
      store.unhold("a6api", "", "quota");
      store.hold("a6api", tStart + 1500 * MIN, "empty", "quota", {
        now: tStart,
        kind: "long",
        token: `tok-${mode}`,
        probeAt: tStart + 1440 * MIN,
        probeRoute: "a6-guard",
      });
      currentNow = tStart + 1440 * MIN;
      upstreamMode = mode;
      const beforeCount: number = upstreamCalls.length;
      await probe.tick();
      await probe.tick();
      assert.equal(upstreamCalls.length, beforeCount + 1, `${mode}: exactly one probe attempt`);
      const holdAfter = store.getHold("a6api", currentNow);
      assert.ok(holdAfter, `${mode}: hold remains until grace end`);
      assert.equal(holdAfter!.probe_started_at, null);
    }

    // T48a: non-guarded public route -> no probe!
    const tPub = currentNow + 2 * DAY;
    currentNow = tPub;
    store.hold("plain-pub", tPub + 1500 * MIN, "empty", "quota", {
      now: tPub,
      kind: "long",
      token: "tok-pub",
      probeAt: tPub + 1440 * MIN,
      probeRoute: "plain-pub",
    });
    currentNow = tPub + 1440 * MIN;
    const beforePub = upstreamCalls.length;
    await probe.tick();
    assert.equal(upstreamCalls.length, beforePub);
    assert.equal(cliSpawnCalled, 0);

    // T48b: restart mid-probe (probe_started_at set, probe_thread_id null) -> finishes as other error, no second probe in step
    const { db, store: store2 } = makeStore();
    const tRestart = NOW + 1440 * MIN;
    store2.hold("a6api", NOW + 1500 * MIN, "empty", "quota", {
      now: NOW,
      kind: "long",
      token: "tok-rst",
      probeAt: tRestart,
      probeRoute: "a6-guard",
    });
    store2.claimProbe({ now: tRestart, stepMs: DAY, minHoldMs: 15 * MIN, token: "tok-rst-claimed" });
    // New instance after restart
    const probeAfterRestart = createQuotaProbe({
      store: new DelegationStore(db),
      bbCli: fakeBbCli as never,
      threads: {} as never,
      loadPolicy: async () => ({ policy }),
      cancelRetries: async () => true,
      turnTailVerdict,
      quotaPatterns: BUILTIN_QUOTA_PATTERNS,
      probeGuardedGateway: (gw, model, patterns) => guard.probeGateway(gw, model, patterns),
      now: () => tRestart + MIN,
      log: {},
    });
    const beforeRestart = upstreamCalls.length;
    await probeAfterRestart.tick();
    await probeAfterRestart.tick();
    assert.equal(upstreamCalls.length, beforeRestart, "restart mid-probe must not launch a second probe");
  } finally {
    await guard.stop();
    await new Promise<void>((resolve) => {
      fakeUpstream.close(() => resolve());
      fakeUpstream.closeAllConnections?.();
    });
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

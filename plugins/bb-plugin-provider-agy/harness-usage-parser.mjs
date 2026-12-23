import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseAgyUsageQuota } from "./src/agy-cli.ts";
import {
  effectiveCooldownUntilMs,
  markAccountQuotaCooldown,
  reconcileAccountQuotaCooldown,
  saveLedger,
} from "./src/accounts.ts";
import { loadPoolLedger, mutatePoolState } from "./src/pool-state.ts";

function makeTempPool(t, labels) {
  const dir = mkdtempSync(join(tmpdir(), "agy-parser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const label of labels) {
    const cli = join(dir, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), "tok");
  }
  return dir;
}

function envelope(groups) {
  return JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: { name: "usage", data: { groups } },
  });
}

test("parseAgyUsageQuota parses realistic 5h/7d/extra windows, decimals, sub-1%, amount, disabled, omitempty, and resets", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const future5h = new Date(now + 5 * 3_600_000).toISOString();
  const future7d = new Date(now + 7 * 86_400_000).toISOString();
  const future24h = new Date(now + 24 * 3_600_000).toISOString();
  const pastIso = new Date(now - 60_000).toISOString();

  const json = envelope([
    {
      name: "  Gemini   Models ",
      buckets: [
        { id: "gemini-5h", window: "5h", remaining_fraction: 0.58, reset_time: future5h },
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: pastIso },
        { id: "gemini-extra-24h", window: "24h", remaining_fraction: 0.0004288, reset_time: future24h },
        { id: "custom-secret-user@example.com", window: "2d", remaining_amount: 12, reset_time: future7d },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: pastIso },
        { id: "claude-7d", window: "7d", reset_time: future7d }, // Go omitempty
        { id: "gpt-disabled", window: "15m", disabled: true },
        { id: "3p-zero-amount", window: "1h", remaining_amount: 0 },
      ],
    },
    {
      name: "Unknown Image Group",
      buckets: [
        { id: "image-gen-5h", window: "5h", remaining_fraction: 0, reset_time: future5h },
      ],
    },
  ]);

  const parsed = parseAgyUsageQuota(json, now, 30 * 60_000);
  assert.ok(parsed !== null);
  assert.ok(!JSON.stringify(parsed).includes("secret-user@example.com"));

  const gem = parsed.groups.gemini;
  assert.ok(gem);
  assert.equal(gem.state, "exhausted");
  assert.equal(gem.hasIncompleteRows, false);
  assert.equal(gem.exhaustedUntilMs, Date.parse(future24h));
  assert.equal(parsed.geminiResetAtMs, Date.parse(future24h));
  assert.equal(gem.windows.length, 4);

  const g5h = gem.windows.find((w) => w.bucketId === "duration:18000000");
  assert.ok(g5h);
  assert.equal(g5h.utilization, 1 - 0.58);
  assert.equal(g5h.exhausted, false);
  assert.equal(g5h.resetAtMs, Date.parse(future5h));

  // Explicit usable with past reset keeps resetAtMs: null and IS confirmed
  const g7d = gem.windows.find((w) => w.bucketId === "duration:604800000");
  assert.ok(g7d);
  assert.equal(g7d.utilization, 0);
  assert.equal(g7d.resetAtMs, null);
  assert.equal(g7d.exhausted, false);
  assert.ok(gem.confirmedBucketIds.includes("duration:604800000"));

  // Amount-only > 0 has utilization: null, exhausted: false
  const gCustom = gem.windows.find((w) => w.durationMs === 2 * 86_400_000);
  assert.ok(gCustom);
  assert.equal(gCustom.utilization, null);
  assert.equal(gCustom.exhausted, false);
  assert.match(gCustom.bucketId, /^hash:[0-9a-f]{64}$/);
  assert.ok(gem.confirmedBucketIds.includes(gCustom.bucketId));

  // Unknown group was skipped, never attributed to Gemini
  assert.equal(gem.windows.some((w) => w.durationMs === 18_000_000 && w.exhausted), false);

  const p3 = parsed.groups["3p"];
  assert.ok(p3);
  assert.equal(p3.state, "exhausted");
  // Exhausted with past/missing reset gets 30m fallback, resetAtMs: null, and NOT in confirmedBucketIds
  const p5h = p3.windows.find((w) => w.bucketId === "duration:18000000");
  assert.ok(p5h);
  assert.equal(p5h.exhausted, true);
  assert.equal(p5h.utilization, 1);
  assert.equal(p5h.resetAtMs, null);
  assert.ok(!p3.confirmedBucketIds.includes("duration:18000000"));

  // Go omitempty future reset -> utilization 1, confirmed
  const p7d = p3.windows.find((w) => w.bucketId === "duration:604800000");
  assert.ok(p7d);
  assert.equal(p7d.utilization, 1);
  assert.equal(p7d.exhausted, true);
  assert.equal(p7d.resetAtMs, Date.parse(future7d));
  assert.ok(p3.confirmedBucketIds.includes("duration:604800000"));

  // Disabled without numeric measure -> utilization null
  const pDis = p3.windows.find((w) => w.durationMs === 900_000);
  assert.ok(pDis);
  assert.equal(pDis.utilization, null);
  assert.equal(pDis.exhausted, true);

  // Explicit zero remaining_amount -> utilization 1
  const pZeroAmt = p3.windows.find((w) => w.durationMs === 3_600_000);
  assert.ok(pZeroAmt);
  assert.equal(pZeroAmt.utilization, 1);
  assert.equal(pZeroAmt.exhausted, true);
});

test("parseAgyUsageQuota separates non-standard same-duration buckets, normalizes aliases, rejects bad envelopes & bad duplicates", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const future = new Date(now + 3_600_000).toISOString();

  assert.equal(parseAgyUsageQuota("not json", now), null);
  assert.equal(parseAgyUsageQuota("null", now), null);
  assert.equal(parseAgyUsageQuota(JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } }), now), null);
  assert.equal(parseAgyUsageQuota(envelope([]), now), null);
  assert.equal(
    parseAgyUsageQuota(
      envelope([{ name: "Gemini", buckets: [{ id: "", remaining_fraction: "bad" }] }]),
      now,
    ),
    null,
  );

  // Alias equivalence: gemini-weekly and gemini-7d map to duration:604800000
  const a1 = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4 }] }]),
    now,
  );
  const a2 = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-7d", window: "7d", remaining_fraction: 0.4 }] }]),
    now,
  );
  assert.equal(a1.groups.gemini.windows[0].bucketId, "duration:604800000");
  assert.equal(a2.groups.gemini.windows[0].bucketId, "duration:604800000");

  // Non-standard same-duration buckets remain distinct; prefix 3p- overrides group name
  const split = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-pro-5h", window: "5h", remaining_fraction: 0.9, reset_time: future },
          { id: "gemini-flash-5h", window: "5h", remaining_fraction: 0.8, reset_time: future },
          { id: "3p-override-5h", window: "5h", remaining_fraction: 0.5, reset_time: future },
        ],
      },
    ]),
    now,
  );
  assert.equal(split.groups.gemini.windows.length, 2);
  assert.notEqual(split.groups.gemini.windows[0].bucketId, split.groups.gemini.windows[1].bucketId);
  assert.equal(split.groups["3p"].windows.length, 1);

  // Invalid present numeric field is NOT omitempty and NOT usable; invalid duplicate does not confirm
  const dupInvalid = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.7, reset_time: future },
          { id: "gemini-5h", window: "5h", remaining_fraction: -0.2, reset_time: future },
          { id: "gemini-7d", window: "7d", remaining_fraction: 0.6, reset_time: future },
        ],
      },
    ]),
    now,
  );
  assert.equal(dupInvalid.groups.gemini.state, "partial");
  assert.equal(dupInvalid.groups.gemini.hasIncompleteRows, true);
  assert.ok(!dupInvalid.groups.gemini.confirmedBucketIds.includes("duration:18000000"));
  assert.ok(dupInvalid.groups.gemini.confirmedBucketIds.includes("duration:604800000"));
});

test("reconciliation forbids shortening on incomplete coverage, legacy exhausted, or fallback reset; allows on full coverage", (t) => {
  const dir = makeTempPool(t, ["a1"]);
  const now = Date.now();
  const tenH = now + 10 * 3_600_000;
  const twoH = now + 2 * 3_600_000;
  const twoHIso = new Date(twoH).toISOString();
  const fiveHIso = new Date(now + 5 * 3_600_000).toISOString();

  // 1) Unknown refusal -> required [5h, 7d]; 5h-only or weekly-only exhausted CANNOT shorten 10h -> 2h
  mutatePoolState(dir, { kind: "setEnabled", label: "a1", enabled: true });
  let ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached. Resets in 10h0m0s.", "gemini-4-neon");
  saveLedger(dir, ledger);

  const only5hExhausted = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: twoHIso }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only5hExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  const only7dExhausted = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-7d", window: "7d", remaining_fraction: 0, reset_time: twoHIso }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only7dExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 2) Full coverage: 5h usable + 7d exhausted with future reset -> shortens 10h -> 2h
  const full2h = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: fiveHIso },
          { id: "gemini-7d", window: "7d", remaining_fraction: 0, reset_time: twoHIso },
        ],
      },
    ]),
    now,
  );
  ledger = loadPoolLedger(dir);
  assert.equal(reconcileAccountQuotaCooldown(ledger, "a1", full2h, 0, now), true);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), twoH);
  assert.equal(loadPoolLedger(dir).accounts.a1.quotaCooldownWindows.gemini.source, "usage");

  // 3) Exhausted without valid reset (uses 30m fallback) NEVER confirms shortening
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  const fallbackOnly = parseAgyUsageQuota(
    envelope([
      {
        name: "Gemini",
        buckets: [
          { id: "gemini-5h", window: "5h", remaining_fraction: 0 }, // missing reset -> 30m fallback!
          { id: "gemini-7d", window: "7d", remaining_fraction: 0.8, reset_time: fiveHIso },
        ],
      },
    ]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", fallbackOnly, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 4) Known exhausted 7d window outside 15m UI TTL (observedAtMs = now - 25m, resetAtMs > now) blocks shortening by 5h-only!
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ 5-hour quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  const staleCacheKnownWindows = {
    gemini: [
      {
        bucketId: "duration:604800000",
        durationMs: 604_800_000,
        utilization: 1,
        resetAtMs: tenH,
        exhausted: true,
        observedAtMs: now - 25 * 60_000, // outside 15m UI TTL!
      },
    ],
  };
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only5hExhausted, 0, now, staleCacheKnownWindows);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  // 5) Legacy cooldown without hints: weekly-only usable clears; weekly-only exhausted cannot shorten!
  writeFileSync(
    join(dir, "accounts-state.json"),
    JSON.stringify({
      schemaVersion: 2,
      pool: { accountSelection: "stay", switchThreshold: 0.98 },
      routingRevision: 0,
      accounts: {
        a1: {
          enabled: true,
          order: 1,
          inventoryPresent: true,
          priority: 1,
          cooldownUntilMs: tenH,
          wholeAccountCooldownUntilMs: 0,
          quotaCooldowns: { gemini: tenH },
          lastUsedMs: now - 1000,
          lastError: "⚠ Individual quota reached.",
        },
      },
    }),
  );
  const legacyUsableWeeklyOnly = parseAgyUsageQuota(
    envelope([{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9 }] }]),
    now,
  );
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", only7dExhausted, 0, now);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), tenH);

  ledger = loadPoolLedger(dir);
  assert.equal(reconcileAccountQuotaCooldown(ledger, "a1", legacyUsableWeeklyOnly, 0, now), true);
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "gemini-4-neon"), 0);

  // 6) Neighbor group ("3p") is untouched when gemini is reconciled
  ledger = loadPoolLedger(dir);
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ 5-hour third-party usage limit reached.", "claude-opus-5-5");
  markAccountQuotaCooldown(ledger, "a1", tenH, "⚠ Individual quota reached.", "gemini-4-neon");
  saveLedger(dir, ledger);
  ledger = loadPoolLedger(dir);
  reconcileAccountQuotaCooldown(ledger, "a1", legacyUsableWeeklyOnly, 0, now); // missing 3p -> 3p untouched
  saveLedger(dir, ledger);
  assert.equal(effectiveCooldownUntilMs(loadPoolLedger(dir).accounts.a1, "claude-opus-5-5"), tenH);
});

// ---------------------------------------------------------------------------
// The closed list of differences between the §4.1 parser and main's /usage
// parse (account pool spec §3.4, «Отличия разбора ответа `/usage`»), items
// 2–8 and 10–15 (items 1 and 9 are covered above). Each case checks the
// parser's group observations and, for items 2–10 and 13–15, the legacy
// fields `geminiResetAtMs` / `threePartyResetAtMs` and the `null` result that
// the reconciliation over a v1 file reads. Main's outcome is named in the
// comment of each case.
// ---------------------------------------------------------------------------

test("parseAgyUsageQuota follows the §4.1 rules where they differ from main: group by id and whole words, incomplete rows, ISO resets, merged windows", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const fallback = 30 * 60_000;
  const F = now + 3_600_000;
  const fIso = new Date(F).toISOString();
  const parse = (groups) => parseAgyUsageQuota(envelope(groups), now, fallback);
  const parseRaw = (raw) => parseAgyUsageQuota(raw, now, fallback);
  const legacy = (p) => (p === null ? null : [p.geminiResetAtMs, p.threePartyResetAtMs]);
  const exhaustedRow = (id) => ({ id, window: "5h", remaining_fraction: 0, reset_time: fIso });
  const usableGemini = { id: "gemini-7d", window: "7d", remaining_fraction: 0.5, reset_time: fIso };

  // (2) `third-party` / `third party` / `thirdparty` without claude/gpt/3p is
  // 3P (main: Gemini, the term moved from Gemini to 3P).
  for (const name of ["third-party", "Third party models", "ThirdParty"]) {
    const p = parse([{ name, buckets: [exhaustedRow("5h")] }]);
    assert.deepEqual(legacy(p), [0, F], `(2) ${name}`);
    assert.equal(p.groups["3p"].state, "exhausted", `(2) ${name}`);
    assert.equal(p.groups.gemini, undefined, `(2) ${name}`);
  }

  // (3) Signs of both groups: skipped without a trace (main: 3P for
  // claude/gpt/3p, Gemini when the only 3P sign is third-party).
  for (const name of ["Gemini and Claude", "Gemini third-party", "Orchestrator 3P"]) {
    assert.equal(parse([{ name, buckets: [exhaustedRow("5h")] }]), null, `(3) ${name} alone gives null`);
    const p = parse([{ name, buckets: [exhaustedRow("5h")] }, { name: "Gemini", buckets: [usableGemini] }]);
    assert.deepEqual(legacy(p), [0, 0], `(3) ${name} next to a counted row`);
    assert.equal(p.groups["3p"], undefined, `(3) ${name}: no 3P trace`);
    assert.equal(p.groups.gemini.state, "usable", `(3) ${name}: no incomplete Gemini row`);
  }

  // (4) claude/gpt inside a word (ChatGPT, claude_sonnet, gpt4) is no 3P sign
  // (main: 3P): Gemini when the name has a Gemini sign, otherwise skipped.
  for (const name of ["ChatGPT", "claude_sonnet", "gpt4"]) {
    assert.equal(parse([{ name, buckets: [exhaustedRow("5h")] }]), null, `(4) ${name} is skipped`);
    const p = parse([{ name: `${name} Gemini`, buckets: [exhaustedRow("5h")] }]);
    assert.deepEqual(legacy(p), [F, 0], `(4) ${name} Gemini is Gemini`);
    assert.equal(p.groups["3p"], undefined);
  }

  // (5) A claude-/gpt- id prefix makes the row 3P in a group main does not
  // count as 3P (main: Gemini).
  for (const id of ["claude-5h", "gpt-5h"]) {
    const p = parse([{ name: "Gemini", buckets: [exhaustedRow(id)] }]);
    assert.deepEqual(legacy(p), [0, F], `(5) ${id}`);
    assert.equal(p.groups["3p"].windows[0].bucketId, "duration:18000000", `(5) ${id} keeps the canonical window key`);
    assert.equal(p.groups.gemini, undefined, `(5) ${id}: nothing left in Gemini`);
  }

  // (6) An id prefix in another case or with spaces around it still decides
  // the group (main reads it by the group name).
  assert.deepEqual(legacy(parse([{ name: "Gemini", buckets: [exhaustedRow("3P-5h")] }])), [0, F], "(6) 3P-5h");
  assert.deepEqual(legacy(parse([{ name: "Gemini", buckets: [exhaustedRow(" 3p-5h ")] }])), [0, F], "(6) spaced 3p-5h");
  assert.deepEqual(legacy(parse([{ name: "Claude", buckets: [exhaustedRow("Gemini-5h")] }])), [F, 0], "(6) Gemini-5h");
  assert.equal(
    parse([{ name: "Gemini", buckets: [exhaustedRow(" 3p-5h ")] }]).groups["3p"].windows[0].bucketId,
    "duration:18000000",
    "(6) the trimmed id keeps the canonical window key",
  );

  // (7) No id and no recognized window duration: an incomplete row (main
  // counts it by its numeric field, `disabled`, or a non-empty id/window
  // with a future reset).
  const noIdentity = [
    { window: "session", remaining_fraction: 0, reset_time: fIso },
    { id: "   ", window: "   ", disabled: true },
    { id: 7, window: "session", remaining_fraction: 0.5 },
    { remaining_amount: 0 },
    { id: "", window: 5, remaining_fraction: 0, reset_time: fIso },
  ];
  for (const row of noIdentity) {
    assert.equal(parse([{ name: "Gemini", buckets: [row] }]), null, `(7) ${JSON.stringify(row)} alone gives null`);
    const p = parse([{ name: "Gemini", buckets: [row, usableGemini] }]);
    assert.deepEqual(legacy(p), [0, 0], `(7) ${JSON.stringify(row)} sets no term`);
    assert.equal(p.groups.gemini.state, "partial", `(7) ${JSON.stringify(row)}`);
    assert.equal(p.groups.gemini.hasIncompleteRows, true);
  }

  // (8) A present but invalid remaining field (null, string, boolean,
  // object, non-finite) is neither usable nor Go omitempty: with an id and a
  // future reset main sets the term up to the reset, the parser leaves an
  // incomplete row; a valid positive second field does not make it usable.
  // Exhaustion still comes from `disabled` or the other valid field.
  for (const bad of [null, "0", false, {}]) {
    const row = { id: "gemini-5h", window: "5h", remaining_fraction: bad, reset_time: fIso };
    assert.equal(parse([{ name: "Gemini", buckets: [row] }]), null, `(8) fraction ${JSON.stringify(bad)}`);
    const amountRow = { id: "gemini-5h", window: "5h", remaining_amount: bad, reset_time: fIso };
    assert.equal(parse([{ name: "Gemini", buckets: [amountRow] }]), null, `(8) amount ${JSON.stringify(bad)}`);
    const withValid = { id: "gemini-5h", window: "5h", remaining_fraction: bad, remaining_amount: 10, reset_time: fIso };
    assert.equal(parse([{ name: "Gemini", buckets: [withValid] }]), null, `(8) ${JSON.stringify(bad)} + a valid amount is not usable`);
  }
  assert.equal(
    parseRaw(`{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":1e999,"reset_time":"${fIso}"}]}]}}}`),
    null,
    "(8) a non-finite fraction after JSON parsing",
  );
  assert.deepEqual(
    legacy(parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: null, disabled: true, reset_time: fIso }] }])),
    [F, 0],
    "(8) disabled still exhausts",
  );
  assert.deepEqual(
    legacy(parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: "x", remaining_amount: 0, reset_time: fIso }] }])),
    [F, 0],
    "(8) a valid zero amount still exhausts",
  );

  // (10) A remaining fraction above 1 without another sign of exhaustion is
  // incomplete (main: usable); the only such row gives null (main: a result
  // without exhaustion, which zeroes the groups over v1).
  assert.equal(parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 1.5, reset_time: fIso }] }]), null, "(10) alone");
  const over1 = parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 1.5 }, usableGemini] }]);
  assert.deepEqual(legacy(over1), [0, 0]);
  assert.equal(over1.groups.gemini.state, "partial", "(10) next to a usable row");

  // (11) A `buckets` element that is not an object is an incomplete row of a
  // group with a recognized name (main skips it); an unknown name leaves no
  // trace. Legacy fields and null do not change.
  for (const junk of [null, 5, "5h", ["gemini-5h"]]) {
    const p = parse([{ name: "Gemini", buckets: [junk, usableGemini] }]);
    assert.deepEqual(legacy(p), [0, 0], `(11) ${JSON.stringify(junk)}`);
    assert.equal(p.groups.gemini.state, "partial", `(11) ${JSON.stringify(junk)}`);
    assert.equal(p.groups.gemini.hasIncompleteRows, true);
    assert.equal(p.groups.gemini.windows.length, 1);
    const unknown = parse([{ name: "Other", buckets: [junk] }, { name: "Gemini", buckets: [usableGemini] }]);
    assert.equal(unknown.groups.gemini.state, "usable", `(11) ${JSON.stringify(junk)} under an unknown name`);
    assert.equal(unknown.groups["3p"], undefined);
  }

  // (12) A row without a measure (no numeric field, no `disabled`, no future
  // reset) is incomplete (main skips it).
  for (const row of [
    { id: "gemini-5h", window: "5h" },
    { id: "gemini-5h", window: "5h", reset_time: new Date(now - 60_000).toISOString() },
  ]) {
    const p = parse([{ name: "Gemini", buckets: [row, usableGemini] }]);
    assert.deepEqual(legacy(p), [0, 0], `(12) ${JSON.stringify(row)}`);
    assert.equal(p.groups.gemini.state, "partial", `(12) ${JSON.stringify(row)}`);
    assert.ok(!p.groups.gemini.confirmedBucketIds.includes("duration:18000000"));
  }

  // (13) A reset_time Date.parse accepts but not ISO 8601 with a time zone:
  // no trustworthy reset. An exhausted row takes observation + 30 min, a Go
  // omitempty row is incomplete (main: the parsed date in both cases).
  const loose = [
    "2026-12-13T13:00:00",
    "2026-12-13 13:00:00Z",
    "2026-12-14",
    "2026-12-13t13:00:00z",
    "Sun, 13 Dec 2026 13:00:00 GMT",
  ];
  for (const reset of loose) {
    const exhausted = parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: reset }] }]);
    assert.deepEqual(legacy(exhausted), [now + fallback, 0], `(13) exhausted ${reset}`);
    assert.equal(exhausted.groups.gemini.windows[0].resetAtMs, null);
    assert.ok(!exhausted.groups.gemini.confirmedBucketIds.includes("duration:18000000"));
    assert.equal(
      parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", reset_time: reset }] }]),
      null,
      `(13) omitempty ${reset} is not exhausted`,
    );
  }

  // (14) ISO 8601 with a zone and spaces around it is accepted after
  // trimming (main: NaN — fallback for an exhausted row, the omitempty row
  // skipped and the result null).
  const spaced = ` ${new Date(F).toISOString()} `;
  assert.deepEqual(
    legacy(parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: spaced }] }])),
    [F, 0],
    "(14) exhausted row keeps the date",
  );
  const omit14 = parse([{ name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", reset_time: spaced }] }]);
  assert.deepEqual(legacy(omit14), [F, 0], "(14) omitempty row is exhausted up to the date");
  assert.deepEqual(omit14.groups.gemini.confirmedBucketIds, ["duration:18000000"]);

  // (15) Rows with one canonical key in one quota group merge into one
  // window, also across groups of the response and id spellings: exhausted
  // if any row is, reset = the latest trustworthy reset of all counted rows
  // (non-exhausted included, incomplete rows of the key excluded), the
  // fallback only when no row has a reset (main: each exhausted row with its
  // own reset or fallback, the maximum).
  const longer = parse([
    { name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0 }] },
    { name: "Gemini Flash", buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.5, reset_time: new Date(now + 2 * 3_600_000).toISOString() }] },
  ]);
  assert.equal(longer.groups.gemini.windows.length, 1, "(15) one window");
  assert.equal(longer.groups.gemini.windows[0].exhausted, true);
  assert.deepEqual(legacy(longer), [now + 2 * 3_600_000, 0], "(15) the usable row's reset lengthens the term");
  const shorter = parse([
    { name: "Gemini", buckets: [
      { window: "5h", remaining_fraction: 0 },
      { id: "gemini-5h", window: "5h", remaining_fraction: "bad", reset_time: new Date(now + 5 * 3_600_000).toISOString() },
    ] },
    { name: "Gemini models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.3, reset_time: new Date(now + 10 * 60_000).toISOString() }] },
  ]);
  assert.equal(shorter.groups.gemini.windows.length, 1, "(15) one window across groups");
  assert.deepEqual(legacy(shorter), [now + 10 * 60_000, 0], "(15) a known reset under 30 min shortens the term; the incomplete row stays out");
  assert.equal(shorter.groups.gemini.hasIncompleteRows, true);
  const noReset = parse([{ name: "Gemini", buckets: [
    { id: "gemini-5h", window: "5h", remaining_fraction: 0 },
    { id: "5h", window: "5h", remaining_fraction: 0.4 },
  ] }]);
  assert.deepEqual(legacy(noReset), [now + fallback, 0], "(15) no reset anywhere: the fallback");
});

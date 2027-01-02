import assert from "node:assert/strict";
import { RU } from "../src/i18n/ru.js";
import { createT } from "../src/i18n/index.js";
import test from "node:test";
import {
  canonicalPresetName,
  canonicalQuotaGroup,
  canonicalRouteName,
  findRoute,
  resolvePolicyRoute,
  levelRole,
  parsePolicy,
  pickRoute,
  quotaGroupOf,
  quotaGroupsForOneOff,
  getNodeTimeoutSeconds,
  getNodeMaxRetries,
  resolveMaxReviewRounds,
  type Policy,
} from "../src/policy.js";

const VALID = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  limits: { maxActive: 5, perLevel: { complex: 3 } },
  firstResponseSeconds: 90,
  maxRunSeconds: 7200,
  levels: {
    complex: { description: "hard", chain: ["complex", "complex-alt"] },
    simple: { description: "easy", chain: ["simple"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "acp-devin" },
    "complex-alt": { preset: "complex-alt", provider: "agy" },
    simple: {
      preset: "simple",
      provider: "acp-opencode",
      quotaGroup: "zen",
      quotaPatterns: ["Free usage limit reached"],
    },
  },
});

const presets = new Set(["complex", "complex-alt", "simple"]);

test("valid policy parses", () => {
  const load = parsePolicy(VALID, presets);
  assert.equal(load.errors.length, 0);
  assert.ok(load.policy);
  assert.equal(load.policy.limits?.maxActive, 5);
  assert.equal(load.policy.levels.complex?.chain.length, 2);
  assert.deepEqual(load.unavailableRoutes, []);
});

test("empty policy is a needs-configuration error", () => {
  const load = parsePolicy("", presets);
  assert.equal(load.policy, null);
  assert.equal(load.errors[0]?.path, "policy");
  assert.match(load.errors[0]?.message ?? "", /orchestrator-setup/);
});

test("broken JSON reports a path error", () => {
  const load = parsePolicy("{nope", presets);
  assert.equal(load.errors[0]?.path, "$");
});

test("rule 1: version must be 1", () => {
  const bad = JSON.parse(VALID);
  bad.version = 2;
  const load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "version"));
});

test("rule 2: every chain route must exist in routes", () => {
  const bad = JSON.parse(VALID);
  bad.levels.complex.chain = ["complex", "ghost"];
  const load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(
    load.errors.some(
      (e) => e.path === "levels.complex.chain[1]" && /ghost/.test(e.message),
    ),
  );
});

test("rule 2: a missing preset is a warning and marks the route unavailable", () => {
  const load = parsePolicy(VALID, new Set(["complex", "simple"]));
  assert.equal(load.errors.length, 0);
  assert.deepEqual(load.unavailableRoutes, ["complex-alt"]);
  assert.ok(
    load.warnings.some((w) => w.path === "routes.complex-alt.preset"),
  );
});

test("rule 3: maxActive ≥ 1 and perLevel ≤ maxActive", () => {
  const bad = JSON.parse(VALID);
  bad.limits = { maxActive: 0 };
  let load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "limits.maxActive"));

  bad.limits = { maxActive: 2, perLevel: { complex: 3 } };
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "limits.perLevel.complex"));

  bad.limits = { maxActive: 5, perLevel: { complex: 0 } };
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "limits.perLevel.complex"));
});

test("rule 4: firstResponseSeconds 30–600, maxRunSeconds ≥ 300", () => {
  const bad = JSON.parse(VALID);
  bad.firstResponseSeconds = 10;
  let load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "firstResponseSeconds"));

  bad.firstResponseSeconds = 601;
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "firstResponseSeconds"));

  bad.firstResponseSeconds = 90;
  bad.maxRunSeconds = 120;
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "maxRunSeconds"));
});

test("rule 5: quotaPatterns is an array of ≤20 non-empty strings", () => {
  const bad = JSON.parse(VALID);
  bad.routes.simple.quotaPatterns = "nope";
  let load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "routes.simple.quotaPatterns"));

  bad.routes.simple.quotaPatterns = ["ok", ""];
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(
    load.errors.some((e) => e.path === "routes.simple.quotaPatterns[1]"),
  );

  bad.routes.simple.quotaPatterns = Array.from({ length: 21 }, (_, i) => `p${i}`);
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(load.errors.some((e) => e.path === "routes.simple.quotaPatterns"));
});

test("rule 6: unavailablePatterns is an array of ≤20 non-empty strings", () => {
  const ok = JSON.parse(VALID);
  ok.routes.simple.unavailablePatterns = ["model retired"];
  let load = parsePolicy(JSON.stringify(ok), presets);
  assert.equal(load.errors.length, 0);
  assert.deepEqual(load.policy?.routes.simple?.unavailablePatterns, [
    "model retired",
  ]);

  const bad = JSON.parse(VALID);
  bad.routes.simple.unavailablePatterns = "nope";
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(
    load.errors.some((e) => e.path === "routes.simple.unavailablePatterns"),
  );

  bad.routes.simple.unavailablePatterns = ["ok", ""];
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(
    load.errors.some(
      (e) => e.path === "routes.simple.unavailablePatterns[1]",
    ),
  );

  bad.routes.simple.unavailablePatterns = Array.from(
    { length: 21 },
    (_, i) => `p${i}`,
  );
  load = parsePolicy(JSON.stringify(bad), presets);
  assert.ok(
    load.errors.some((e) => e.path === "routes.simple.unavailablePatterns"),
  );
});

test("pickRoute: a route NAME on hold is skipped, not just its quota group", () => {
  const load = parsePolicy(VALID, presets);
  // name-hold on "simple" while its quotaGroup "zen" is free
  const unavailable = (e: unknown) =>
    (e as { code?: string }).code === "route-unavailable";
  const nameHold = new Set(["simple"]);
  assert.throws(
    () => pickRoute(load.policy!, "simple", { heldGroups: nameHold }),
    unavailable,
  );
  // sanity: the quota-group hold refuses it too
  assert.throws(
    () => pickRoute(load.policy!, "simple", { heldGroups: new Set(["zen"]) }),
    unavailable,
  );
  // and a non-held route still picks
  const { name } = pickRoute(load.policy!, "complex", {
    heldGroups: nameHold,
  });
  assert.equal(name, "complex");
});


// ── §2.3 r24: level roles, reviewByLevel, arbitrary --route, §16.8 ────

const ROLE_POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  reviewByLevel: { complex: "review-complex", medium: "review-mid" },
  levels: {
    complex: { chain: ["r1"] },
    medium: { chain: ["r2"] },
    "review-complex": { role: "auditor", chain: ["r3"] },
    "review-mid": { role: "auditor", chain: ["r3"] },
  },
  routes: {
    r1: { preset: "p1", provider: "acp-devin" },
    r2: { preset: "p2", provider: "agy" },
    r3: { preset: "p3", provider: "acp-opencode" },
  },
});
const ROLE_PRESETS = new Set(["p1", "p2", "p3"]);

test("§2.3: level role — auditor parses, default executor, review stays auditor", () => {
  const load = parsePolicy(ROLE_POLICY, ROLE_PRESETS);
  assert.equal(load.errors.length, 0);
  assert.equal(load.policy?.levels["review-complex"]?.role, "auditor");
  assert.equal(levelRole(load.policy, "complex"), "executor");
  assert.equal(levelRole(load.policy, "review-complex"), "auditor");
  // Compatibility: a level named `review` with no field stays auditor.
  const legacy = parsePolicy(VALID, presets);
  assert.equal(levelRole(legacy.policy, "review"), "auditor");
  // Invalid value is a validation error.
  const bad = JSON.parse(ROLE_POLICY);
  bad.levels.complex.role = "boss";
  const load2 = parsePolicy(JSON.stringify(bad), ROLE_PRESETS);
  assert.ok(load2.errors.some((e) => e.path === "levels.complex.role"));
});

test("§2.3 reviewByLevel: parses; values must name declared auditor levels", () => {
  const load = parsePolicy(ROLE_POLICY, ROLE_PRESETS);
  assert.deepEqual(load.policy?.reviewByLevel, {
    complex: "review-complex",
    medium: "review-mid",
  });

  const bad = JSON.parse(ROLE_POLICY);
  // Unknown target level → error.
  bad.reviewByLevel = { complex: "ghost" };
  let l2 = parsePolicy(JSON.stringify(bad), ROLE_PRESETS);
  assert.ok(l2.errors.some((e) => e.path === "reviewByLevel.complex"));

  // Executor-level target → error.
  bad.reviewByLevel = { complex: "medium" };
  l2 = parsePolicy(JSON.stringify(bad), ROLE_PRESETS);
  assert.ok(
    l2.errors.some(
      (e) => e.path === "reviewByLevel.complex" && /auditor/.test(e.message),
    ),
  );
});

test("§2.3 pickRoute: --route names any policy route, not only the chain", () => {
  const load = parsePolicy(VALID, presets);
  // "simple" is outside the complex chain but declared in routes.
  const { name } = pickRoute(load.policy!, "complex", {
    requested: "simple",
  });
  assert.equal(name, "simple");
  // An undeclared name is still refused.
  assert.throws(
    () => pickRoute(load.policy!, "complex", { requested: "ghost" }),
    (e: unknown) => (e as { code?: string }).code === "unknown-route",
  );
});

test("§16.8: executor-level preset without a worktree warns; auditor exempt", () => {
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      simple: { chain: ["nowt"] },
      review: { role: "auditor", chain: ["nowt2"] },
    },
    routes: {
      nowt: { preset: "nowt", provider: "p" },
      nowt2: { preset: "nowt2", provider: "p" },
    },
  });
  const details = new Map([
    ["nowt", { environmentKind: "current" }],
    ["nowt2", { environmentKind: "current" }],
  ]);
  const load = parsePolicy(policy, new Set(["nowt", "nowt2"]), details);
  const hits = load.warnings.filter((w) => /worktree|копи/i.test(w.message));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.path, "routes.nowt.preset");
});

test("§2.3 reviewByLevel: keys must name declared executor levels", () => {
  const bad = JSON.parse(ROLE_POLICY);
  // Unknown key level → error.
  bad.reviewByLevel = { ghost: "review-mid" };
  let l2 = parsePolicy(JSON.stringify(bad), ROLE_PRESETS);
  assert.ok(
    l2.errors.some(
      (e) =>
        e.path === "reviewByLevel.ghost" &&
        e.message ===
          RU["pol.levelUndeclared"]!.replace("{level}", "ghost"),
    ),
  );
  // Auditor-level key → error.
  bad.reviewByLevel = { "review-mid": "review-complex" };
  l2 = parsePolicy(JSON.stringify(bad), ROLE_PRESETS);
  assert.ok(
    l2.errors.some(
      (e) =>
        e.path === "reviewByLevel.review-mid" &&
        e.message ===
          RU["pol.levelNotExecutor"]!.replace("{level}", "review-mid"),
    ),
  );
  // The level named `review` (implicit auditor) as a key → error too.
  const legacy = JSON.parse(VALID);
  legacy.levels.review = { chain: ["simple"] };
  legacy.reviewByLevel = { review: "review" };
  l2 = parsePolicy(JSON.stringify(legacy), presets);
  assert.ok(
    l2.errors.some(
      (e) =>
        e.path === "reviewByLevel.review" &&
        e.message ===
          RU["pol.levelNotExecutor"]!.replace("{level}", "review"),
    ),
  );
});

test("§2.3 quotaGroupsForOneOff: same provider AND model, plus the one-off name", () => {
  const policy = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { x: { chain: ["a", "b", "c"] } },
      routes: {
        a: { preset: "pa", provider: "acp-opencode", quotaGroup: "g-a" },
        b: { preset: "pb", provider: "acp-opencode" },
        c: { preset: "pc", provider: "agy" },
      },
    }),
  ).policy;
  const models = new Map([
    ["pa", "m1"],
    ["pb", "m2"],
    ["pc", "m1"],
  ]);
  // provider acp-opencode + model m1 → only route a's group + own name.
  assert.deepEqual(
    quotaGroupsForOneOff(
      policy,
      { route: "preset:x", provider: "acp-opencode", modelId: "m1" },
      models,
    ).sort(),
    ["g-a", "preset:x"],
  );
  // Same provider, model m2 → route b (no quotaGroup → its name).
  assert.deepEqual(
    quotaGroupsForOneOff(
      policy,
      { route: "preset:x", provider: "acp-opencode", modelId: "m2" },
      models,
    ).sort(),
    ["b", "preset:x"],
  );
  // Unknown model → name only, no mass hold.
  assert.deepEqual(
    quotaGroupsForOneOff(
      policy,
      { route: "preset:x", provider: "acp-opencode" },
      models,
    ),
    ["preset:x"],
  );
  // No policy → name only.
  assert.deepEqual(
    quotaGroupsForOneOff(
      null,
      { route: "preset:x", provider: "p", modelId: "m1" },
      models,
    ),
    ["preset:x"],
  );
});

test("§2.3 quotaGroupsForOneOff: bracketed model variant shares the quota", () => {
  // PLUG-186 (spec 6797550): `claude-opus-5-5[1m]` and
  // `claude-opus-5-5` are one quota — the bracketed variant suffix is
  // stripped before comparing, on BOTH sides.
  const policy = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { x: { chain: ["a", "b"] } },
      routes: {
        a: { preset: "pa", provider: "claude-code" },
        b: { preset: "pb", provider: "claude-code" },
      },
    }),
  ).policy;
  const models = new Map([
    ["pa", "claude-opus-5-5[1m]"],
    ["pb", "gemini-3-8"],
  ]);
  // One-off without the suffix still joins the variant's group.
  assert.deepEqual(
    quotaGroupsForOneOff(
      policy,
      { route: "preset:x", provider: "claude-code", modelId: "claude-opus-5-5" },
      models,
    ).sort(),
    ["a", "preset:x"],
  );
  // And the other way around — the one-off carries the suffix.
  assert.deepEqual(
    quotaGroupsForOneOff(
      policy,
      {
        route: "preset:x",
        provider: "claude-code",
        modelId: "claude-opus-5-5[1m]",
      },
      models,
    ).sort(),
    ["a", "preset:x"],
  );
});

test("§20.3 (r34.4): canonicalQuotaGroup follows quotaGroupAliases", () => {
  const policy: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {},
    routes: {},
    quotaGroupAliases: { tabA: "shared-tab", tabB: "tabA" },
  };
  assert.equal(canonicalQuotaGroup("tabA", policy), "shared-tab");
  assert.equal(canonicalQuotaGroup("tabB", policy), "shared-tab");
  assert.equal(canonicalQuotaGroup("shared-tab", policy), "shared-tab");
  assert.equal(canonicalQuotaGroup("custom", policy), "custom");
  // No policy → no aliases.
  assert.equal(canonicalQuotaGroup("tabA"), "tabA");

  const rA = { preset: "p", provider: "prov", quotaGroup: "tabA" };
  const rB = { preset: "p", provider: "prov", quotaGroup: "tabB" };
  const rNoGroup = { preset: "p", provider: "prov" };
  assert.equal(quotaGroupOf(rA, "route-a", policy), "shared-tab");
  assert.equal(quotaGroupOf(rB, "route-b", policy), "shared-tab");
  assert.equal(quotaGroupOf(rNoGroup, "tabA", policy), "shared-tab");
  assert.equal(quotaGroupOf(rNoGroup, "route-x", policy), "route-x");
});

test("§20.3 (r34.4): pickRoute resolves routeAliases to a canonical route", () => {
  const policy: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      review: { role: "auditor", chain: ["review-b"] },
    },
    routes: {
      "review-b": {
        preset: "preset-b",
        provider: "prov-x",
        quotaGroup: "tab",
      },
    },
    routeAliases: { "review-a": "review-b" },
  };

  const picked1 = pickRoute(policy, "review");
  assert.equal(picked1.name, "review-b");
  assert.equal(picked1.route.preset, "preset-b");

  // A requested alias resolves to the canonical route.
  const picked2 = pickRoute(policy, "review", { requested: "review-a" });
  assert.equal(picked2.name, "review-b");
  assert.equal(picked2.route.preset, "preset-b");

  // Chain names the alias, routes carry the canonical: still resolves.
  const policyChainAlias: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      review: { role: "auditor", chain: ["review-a"] },
    },
    routes: {
      "review-b": {
        preset: "preset-b",
        provider: "prov-x",
        quotaGroup: "tab",
      },
    },
    routeAliases: { "review-a": "review-b" },
  };
  const pickedChain = pickRoute(policyChainAlias, "review");
  assert.equal(pickedChain.name, "review-b");
  assert.equal(pickedChain.route.preset, "preset-b");
});

test("§20.2 (r34.4): deprecated route fields warn, never error (errors: [])", () => {
  const parsed = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { review: { role: "auditor", chain: ["r1"] } },
      routes: {
        r1: {
          preset: "p1",
          provider: "prov-x",
          tools: false,
          maxPromptBytes: 1000,
          splitPackets: true,
        },
      },
    }),
    new Set(["p1"]),
  );
  assert.deepEqual(parsed.errors, []);
  assert.ok(parsed.policy);
  assert.equal(parsed.policy.routes.r1?.preset, "p1");
  assert.ok(
    parsed.warnings.some(
      (w) =>
        w.path === "routes.r1.tools" &&
        w.message.includes("route-tools-deprecated"),
    ),
    "tools must warn route-tools-deprecated",
  );
  assert.ok(
    parsed.warnings.some(
      (w) => w.message.includes("route-packet-fields-deprecated"),
    ),
    "maxPromptBytes/splitPackets must warn route-packet-fields-deprecated",
  );
});

test("§20.3 (r34.4): alias dictionaries validate shape and cycles", () => {
  const base = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: { review: { role: "auditor", chain: ["r1"] } },
    routes: { r1: { preset: "p1", provider: "prov-x" } },
  };
  // Not an object → blocking error.
  const badType = parsePolicy(
    JSON.stringify({ ...base, routeAliases: "nope" }),
    new Set(["p1"]),
  );
  assert.ok(badType.errors.some((e) => e.path === "routeAliases"));

  // Non-string alias/target → blocking error.
  const badValue = parsePolicy(
    JSON.stringify({ ...base, presetAliases: { a: 5 } }),
    new Set(["p1"]),
  );
  assert.ok(badValue.errors.some((e) => e.path === "presetAliases.a"));

  // A cycle is a blocking error, not a silent hang.
  const cyclic = parsePolicy(
    JSON.stringify({ ...base, routeAliases: { a: "b", b: "a" } }),
    new Set(["p1"]),
  );
  assert.ok(
    cyclic.errors.some(
      (e) => e.path === "routeAliases.a" && e.message.includes("a -> b"),
    ),
  );

  // A valid dictionary parses through.
  const ok = parsePolicy(
    JSON.stringify({
      ...base,
      routeAliases: { rOld: "r1" },
      presetAliases: { pOld: "p1" },
      quotaGroupAliases: { gOld: "g1" },
    }),
    new Set(["p1"]),
  );
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.policy?.routeAliases, { rOld: "r1" });
  assert.deepEqual(ok.policy?.presetAliases, { pOld: "p1" });
  assert.deepEqual(ok.policy?.quotaGroupAliases, { gOld: "g1" });
});

test("§20.3 (r34.4): routeAliases applies to level-chain validation", () => {
  // A chain entry that exists only through an alias must not raise
  // `route-undeclared` — §20.3 п.3 «Область применения».
  const parsed = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { review: { role: "auditor", chain: ["legacy-route"] } },
      routes: {
        "target-route": { preset: "p1", provider: "prov-x" },
      },
      routeAliases: { "legacy-route": "target-route" },
    }),
    new Set(["p1"]),
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.policy?.levels.review?.chain[0], "legacy-route");

  // An entry whose whole alias chain misses the routes table still
  // fails the check.
  const missing = parsePolicy(
    JSON.stringify({
      version: 1,
  publicProjects: ["proj_bb", "proj_main"],
      levels: { review: { role: "auditor", chain: ["ghost-route"] } },
      routes: {
        "target-route": { preset: "p1", provider: "prov-x" },
      },
      routeAliases: { "ghost-route": "nowhere" },
    }),
    new Set(["p1"]),
  );
  assert.ok(
    missing.errors.some((e) => e.path === "levels.review.chain[0]"),
  );
});

test("§20.3 (r34.4): canonicalPresetName/canonicalQuotaGroup follow preset aliases", () => {
  const policy: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {},
    routes: {},
    presetAliases: { "p-old": "p-new" },
    quotaGroupAliases: { "preset:p-old": "preset:p-new" },
  };
  assert.equal(canonicalPresetName("p-old", policy), "p-new");
  assert.equal(canonicalPresetName("p-new", policy), "p-new");
  assert.equal(canonicalPresetName("other"), "other");

  assert.equal(
    canonicalQuotaGroup("preset:p-old", policy),
    "preset:p-new",
  );
  assert.equal(
    canonicalQuotaGroup("preset:custom", policy),
    "preset:custom",
  );
});

test("§20.3 (r34.4): quotaGroupsForOneOff produces canonical and alias groups", () => {
  const policy: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {},
    routes: {
      "review-b": {
        preset: "preset-b",
        provider: "prov-x",
        quotaGroup: "tab",
      },
    },
    presetAliases: { "preset-a": "preset-b" },
    quotaGroupAliases: { "preset:preset-a": "preset:preset-b" },
  };
  const models = new Map<string, string | null>([
    ["preset-a", "m-flash"],
    ["preset-b", "m-flash"],
  ]);

  const groupsLegacy = quotaGroupsForOneOff(
    policy,
    { route: "preset:preset-a", provider: "prov-x", modelId: "m-flash" },
    models,
  );
  assert.ok(groupsLegacy.includes("preset:preset-b"));
  assert.ok(groupsLegacy.includes("preset:preset-a"));
  assert.ok(groupsLegacy.includes("tab"));

  const groupsNew = quotaGroupsForOneOff(
    policy,
    { route: "preset:preset-b", provider: "prov-x", modelId: "m-flash" },
    models,
  );
  assert.ok(groupsNew.includes("preset:preset-b"));
  assert.ok(groupsNew.includes("preset:preset-a"));
  assert.ok(groupsNew.includes("tab"));
});

test("§28.2 п. 3: node_policy parses correctly and helpers return configured and default values", () => {
  const policyJson = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      complex: { chain: ["complex"] },
      simple: { chain: ["simple"] },
    },
    routes: {
      complex: { preset: "complex", provider: "acp-devin" },
      simple: { preset: "simple", provider: "acp-opencode" },
    },
    node_policy: {
      design: { timeout_seconds: 1800, max_retries: 2, level: "complex" },
      code: { timeout_seconds: 7200, max_retries: 4 },
      checks: { timeout_seconds: 900 },
    },
  });

  const load = parsePolicy(policyJson, presets);
  assert.equal(load.errors.length, 0);
  assert.ok(load.policy);
  assert.deepEqual(load.policy.node_policy, {
    design: { timeout_seconds: 1800, max_retries: 2, level: "complex" },
    code: { timeout_seconds: 7200, max_retries: 4 },
    checks: { timeout_seconds: 900 },
  });

  // Helper tests
  assert.equal(getNodeTimeoutSeconds(load.policy, "design"), 1800);
  assert.equal(getNodeTimeoutSeconds(load.policy, "code"), 7200);
  assert.equal(getNodeTimeoutSeconds(load.policy, "checks"), 900);
  assert.equal(getNodeTimeoutSeconds(load.policy, "review"), 3600); // default
  assert.equal(getNodeTimeoutSeconds(null, "code"), 3600); // default

  assert.equal(getNodeMaxRetries(load.policy, "design"), 2);
  assert.equal(getNodeMaxRetries(load.policy, "code"), 4);
  assert.equal(getNodeMaxRetries(load.policy, "checks"), 3); // default
  assert.equal(getNodeMaxRetries(null, "code"), 3); // default
});

test("§28.2 п. 3: node_policy validation catches errors", () => {
  const base = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      complex: { chain: ["complex"] },
    },
    routes: {
      complex: { preset: "complex", provider: "acp-devin" },
    },
  };

  // Not an object
  const err1 = parsePolicy(JSON.stringify({ ...base, node_policy: "bad" }), presets);
  assert.ok(err1.errors.some((e) => e.path === "node_policy"));

  // Node config not an object
  const err2 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: 123 } }), presets);
  assert.ok(err2.errors.some((e) => e.path === "node_policy.code"));

  // Negative timeout_seconds
  const err3 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: { timeout_seconds: -10 } } }), presets);
  assert.ok(err3.errors.some((e) => e.path === "node_policy.code.timeout_seconds"));

  // Zero timeout_seconds (must be positive >= 1)
  const err4 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: { timeout_seconds: 0 } } }), presets);
  assert.ok(err4.errors.some((e) => e.path === "node_policy.code.timeout_seconds"));

  // Negative max_retries
  const err5 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: { max_retries: -1 } } }), presets);
  assert.ok(err5.errors.some((e) => e.path === "node_policy.code.max_retries" && e.message.includes("≥ 0")));

  // max_retries: 0 is allowed
  const okRetries0 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: { max_retries: 0 } } }), presets);
  assert.equal(okRetries0.errors.length, 0);
  assert.equal(okRetries0.policy?.node_policy?.code.max_retries, 0);

  // Undeclared level
  const err6 = parsePolicy(JSON.stringify({ ...base, node_policy: { code: { level: "nonexistent" } } }), presets);
  assert.ok(err6.errors.some((e) => e.path === "node_policy.code.level"));
});

test("§30.1: policy supports role 'architect' and level 'spec'", () => {
  const pol = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      architect: { role: "architect", chain: ["r-arch"] },
      spec: { chain: ["r-spec"] },
      custom_arch: { role: "architect", chain: ["r-arch"] },
    },
    routes: {
      "r-arch": { preset: "p-arch", provider: "claude-code" },
      "r-spec": { preset: "p-spec", provider: "acp-devin" },
    },
  });
  const pr = new Set(["p-arch", "p-spec"]);
  const load = parsePolicy(pol, pr);
  assert.equal(load.errors.length, 0);
  assert.equal(levelRole(load.policy, "architect"), "architect");
  assert.equal(levelRole(load.policy, "custom_arch"), "architect");
  assert.equal(levelRole(load.policy, "spec"), "executor");
});

test("§34.1 (ADR-0037): pickRoute with skipSameModelAsExecutor skips matching reviewer and warns on fallback", () => {
  const pol = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      review: { role: "auditor", chain: ["rev-claude", "rev-gemini"] },
      "review-single": { role: "auditor", chain: ["rev-claude"] },
    },
    routes: {
      "rev-claude": { preset: "p-claude", provider: "claude-code" },
      "rev-gemini": { preset: "p-gemini", provider: "agy" },
    },
  });
  const pr = new Set(["p-claude", "p-gemini"]);
  const load = parsePolicy(pol, pr);
  assert.equal(load.errors.length, 0);

  // 1. Skips first candidate matching executor provider in favor of next
  const picked1 = pickRoute(load.policy!, "review", {
    skipSameModelAsExecutor: true,
    lastExecutorProvider: "claude-code",
  });
  assert.equal(picked1.name, "rev-gemini");
  assert.equal(picked1.warning, undefined);

  // 2. Only single route matching executor in chain -> falls back with warning
  const picked2 = pickRoute(load.policy!, "review-single", {
    skipSameModelAsExecutor: true,
    lastExecutorProvider: "claude-code",
  });
  assert.equal(picked2.name, "rev-claude");
  assert.ok(picked2.warning?.includes("reviewer-same-model"));
  assert.ok(picked2.warning?.includes("claude-code"));

  // 3. Explicit requested route matching executor -> returns requested with warning
  const picked3 = pickRoute(load.policy!, "review", {
    requested: "rev-claude",
    skipSameModelAsExecutor: true,
    lastExecutorProvider: "claude-code",
  });
  assert.equal(picked3.name, "rev-claude");
  assert.ok(picked3.warning?.includes("reviewer-same-model"));
});


test("PLUG-432: maxReviewRounds validation and default", () => {
  const base = JSON.parse(VALID);

  const absent = parsePolicy(JSON.stringify(base), presets);
  assert.equal(absent.errors.length, 0);
  assert.equal(resolveMaxReviewRounds(absent.policy), 6);

  for (const value of [1, 20]) {
    const doc = { ...base, maxReviewRounds: value };
    const load = parsePolicy(JSON.stringify(doc), presets);
    assert.equal(load.errors.length, 0);
    assert.equal(load.policy?.maxReviewRounds, value);
    assert.equal(resolveMaxReviewRounds(load.policy), value);
  }

  for (const value of [0, 21, 2.5, "6", null, true]) {
    const doc = { ...base, maxReviewRounds: value };
    const load = parsePolicy(JSON.stringify(doc), presets);
    assert.equal(load.errors.length, 0, `invalid value ${value} must warn, not invalidate policy`);
    assert.equal(load.policy?.maxReviewRounds, undefined);
    assert.equal(resolveMaxReviewRounds(load.policy), 6);
    assert.ok(
      load.warnings.some((w) => w.path === "maxReviewRounds"),
      `expected warning for ${String(value)}`,
    );
  }

  const changed = parsePolicy(JSON.stringify({ ...base, maxReviewRounds: 4 }), presets);
  assert.equal(resolveMaxReviewRounds(changed.policy), 4);
});

test("PLUG-523 (C3) validates coordinator failover block and requires trusted candidates", () => {
  const read = (coordinatorFailover: unknown, trust?: "trusted-cloud") => {
    const policy = JSON.parse(VALID);
    if (trust) policy.routes.simple.trust = trust;
    return parsePolicy(JSON.stringify({ ...policy, coordinatorFailover }), presets);
  };
  const chain = [
    { provider: "agy", model: "gemini-4-neon", effort: "high" },
    { provider: "agy", model: "gemini-4-carbon", effort: "ultra" },
    { provider: "claude-code" },
    { provider: "codex" },
  ];
  assert.deepEqual(read({ enabled: true, chain }).policy?.coordinatorFailover, {
    enabled: true, chain, cooldownMinutes: 30, maxFailoversPerHour: 2,
  });
  assert.deepEqual(read({ enabled: false }).policy?.coordinatorFailover?.chain, []);
  assert.ok(read({ enabled: false, chain: [] }).policy);
  assert.ok(read({ chain: [{ provider: "acp-opencode" }] }, "trusted-cloud").policy);
  for (const [value, path] of [
    [null, ""], [[], ""], ["bad", ""],
    [{ enabled: 1 }, ".enabled"],
    [{ enabled: true }, ".chain"],
    [{ enabled: true, chain: [] }, ".chain"],
    [{ chain: Array(9).fill(chain[0]) }, ".chain"],
    [{ chain: [chain[0], chain[0]] }, ".chain[1]"],
    [{ chain: [null] }, ".chain[0]"],
    [{ chain: [{ provider: "agy alt" }] }, ".chain[0].provider"],
    [{ chain: [{ provider: "agy", model: "" }] }, ".chain[0].model"],
    [{ chain: [{ provider: "agy", effort: "top" }] }, ".chain[0].effort"],
    [{ chain: [{ provider: "agy", extra: true }] }, ".chain[0].extra"],
    [{ chain: [{ provider: "unknown" }] }, ".chain[0].provider"],
    [{ enabled: false, chain: [{ provider: "acp-opencode" }] }, ".chain[0].provider"],
    [{ unknown: true }, ".unknown"],
    ...[0, 1.5, 1441, "30"].map((cooldownMinutes) => [{ cooldownMinutes }, ".cooldownMinutes"]),
    ...[0, 1.5, 11, "2"].map((maxFailoversPerHour) => [{ maxFailoversPerHour }, ".maxFailoversPerHour"]),
  ] as ReadonlyArray<readonly [unknown, string]>) {
    const result = read(value);
    assert.equal(result.policy, null);
    assert.ok(result.errors.some((issue) => issue.path === "coordinatorFailover" + path),
      JSON.stringify(result.errors));
  }
});

test("PLUG-540 (CR6/CR7) policy rolePack accepts a bare id and release-audit rejects it even when its role is auditor", () => {
  const input = {
    ...JSON.parse(VALID),
    levels: {
      review: { chain: ["simple"], role: "auditor", rolePack: "review-pack" },
      "release-audit": { chain: ["simple"], role: "auditor", autoFallback: true },
    },
  };
  const load = parsePolicy(JSON.stringify(input));
  assert.deepEqual(load.errors, []);
  assert.equal(load.policy?.levels.review?.rolePack, "review-pack");
  assert.equal(levelRole(load.policy, "release-audit"), "auditor");
  for (const rolePack of ["pack:review-pack", "UPPER", "q", "path/part"]) {
    const bad = parsePolicy(JSON.stringify({
      ...input, levels: { ...input.levels, review: { ...input.levels.review, rolePack } },
    }));
    assert.equal(bad.policy, null);
    assert.ok(bad.errors.some(({ path }) => path === "levels.review.rolePack"));
  }
  const audit = parsePolicy(JSON.stringify({
    ...input, levels: { ...input.levels, "release-audit": { ...input.levels["release-audit"], rolePack: "audit-pack" } },
  }));
  assert.equal(audit.policy, null);
  const error = audit.errors.find(({ path }) => path === "levels.release-audit.rolePack");
  assert.match(error?.message ?? "", /^role-level-mismatch:/);
});

test("PLUG-591 (§52.5 п.1–2): longQuotaHoldMinutes bounds and longQuotaPatterns rules", () => {
  const load = (extra: Record<string, unknown>, route: Record<string, unknown> = {}) =>
    parsePolicy(JSON.stringify({
      version: 1,
      publicProjects: ["proj_main"],
      levels: { simple: { chain: ["r"] } },
      routes: { r: { preset: "r", provider: "agy", ...route } },
      ...extra,
    }));
  for (const ok of [60, 1440, 10_080]) {
    assert.equal(load({ timing: { longQuotaHoldMinutes: ok } }).policy!.timing!.longQuotaHoldMinutes, ok);
  }
  for (const bad of [59, 10_081, "day"]) {
    const res = load({ timing: { longQuotaHoldMinutes: bad } });
    assert.deepEqual(res.errors, []);
    assert.equal(res.policy!.timing?.longQuotaHoldMinutes, undefined);
    assert.ok(res.warnings.some((w) => w.path === "timing.longQuotaHoldMinutes"));
  }
  assert.deepEqual(load({}, { longQuotaPatterns: [" monthly cap "] }).policy!.routes.r!.longQuotaPatterns, ["monthly cap"]);
  assert.equal(load({}, { longQuotaPatterns: "x" }).errors[0]!.path, "routes.r.longQuotaPatterns");
  assert.equal(load({}, { longQuotaPatterns: ["x", ""] }).errors[0]!.path, "routes.r.longQuotaPatterns[1]");
  assert.equal(load({}, { longQuotaPatterns: Array(21).fill("x") }).errors[0]!.path, "routes.r.longQuotaPatterns");
});

test("PLUG-643 F44–F46: per-role failover chains are validated like the common one", () => {
  const candidate = { provider: "agy", model: "demo-a", effort: "high" };
  const read = (coordinatorFailover: Record<string, unknown>) =>
    parsePolicy(JSON.stringify({ ...JSON.parse(VALID), coordinatorFailover }), presets);
  for (const [chains, path] of [
    [{ auditor: [candidate] }, ".auditor"],
    [[candidate], ""],
    ["architect", ""],
    [null, ""],
    [{ architect: [] }, ".architect"],
    [{ architect: null }, ".architect"],
    [{ orchestrator: Array(9).fill(candidate) }, ".orchestrator"],
    [{ architect: [candidate, candidate] }, ".architect[1]"],
    [{ architect: [{ provider: "acp-opencode" }] }, ".architect[0].provider"],
    [{ architect: [{ provider: "agy", effort: "top" }] }, ".architect[0].effort"],
  ] as const) {
    for (const enabled of [true, false]) {
      const result = read({ enabled, chain: [candidate], chains });
      assert.equal(result.policy, null);
      assert.ok(result.errors.some((issue) => issue.path === "coordinatorFailover.chains" + path),
        JSON.stringify(result.errors));
    }
  }
  const both = { orchestrator: [candidate], architect: [candidate] };
  const noCommon = read({ enabled: true, chains: both });
  assert.equal(noCommon.policy, null);
  assert.deepEqual(noCommon.errors.map((issue) => issue.path), ["coordinatorFailover.chain"]);
  assert.deepEqual(read({ enabled: true, chain: [candidate], chains: both }).policy?.coordinatorFailover, {
    enabled: true, chain: [candidate], chains: both, cooldownMinutes: 30, maxFailoversPerHour: 2,
  });
});

test("PLUG-667 (T2.3, T2.7, T3.5–T3.7): coordinatorPreset parsing, aliases, missing warning, public error and no-catalog skip", () => {
  const base = JSON.parse(VALID);
  const catalogKnown = new Set(["complex", "complex-alt", "simple", "coord-trusted", "coord-public"]);
  const catalogDetails = new Map([
    ["complex", { environmentKind: "new-worktree", baseBranch: null, providerId: "acp-devin" }],
    ["complex-alt", { environmentKind: "new-worktree", baseBranch: null, providerId: "agy" }],
    ["simple", { environmentKind: "new-worktree", baseBranch: null, providerId: "acp-opencode" }],
    ["coord-trusted", { environmentKind: "project-default", baseBranch: null, providerId: "codex" }],
    ["coord-public", { environmentKind: "project-default", baseBranch: null, providerId: "acp-opencode" }],
  ]);

  // T2.7: trimming valid string; rejecting "", "   ", number, null with pol.nonEmptyString
  const trimmed = parsePolicy(
    JSON.stringify({ ...base, coordinatorPreset: "  coord-trusted  " }),
    catalogKnown,
    catalogDetails,
  );
  assert.deepEqual(trimmed.errors, []);
  assert.deepEqual(trimmed.warnings, []);
  assert.equal(trimmed.policy?.coordinatorPreset, "coord-trusted");

  for (const bad of ["", "   ", 42, null]) {
    const res = parsePolicy(JSON.stringify({ ...base, coordinatorPreset: bad }));
    assert.equal(res.policy, null);
    assert.ok(
      res.errors.some(
        (e) => e.path === "coordinatorPreset" && e.message === RU["pol.nonEmptyString"],
      ),
      `expected pol.nonEmptyString for ${JSON.stringify(bad)}, got ${JSON.stringify(res.errors)}`,
    );
  }

  // T2.3: alias resolution against catalog (trusted canonical passes, public canonical fails, missing canonical warns with canonical name)
  const aliasedOk = parsePolicy(
    JSON.stringify({
      ...base,
      coordinatorPreset: "old-coord",
      presetAliases: { "old-coord": "coord-trusted" },
    }),
    catalogKnown,
    catalogDetails,
  );
  assert.deepEqual(aliasedOk.errors, []);
  assert.deepEqual(aliasedOk.warnings, []);
  assert.equal(canonicalPresetName(aliasedOk.policy!.coordinatorPreset, aliasedOk.policy), "coord-trusted");

  const aliasedPublic = parsePolicy(
    JSON.stringify({
      ...base,
      coordinatorPreset: "old-public",
      presetAliases: { "old-public": "coord-public" },
    }),
    catalogKnown,
    catalogDetails,
  );
  assert.equal(aliasedPublic.policy, null);
  assert.ok(
    aliasedPublic.errors.some(
      (e) => e.path === "coordinatorPreset" && e.message.includes("coord-public") && e.message.includes("acp-opencode"),
    ),
    JSON.stringify(aliasedPublic.errors),
  );

  // T3.5: missing preset with catalog -> warning starting with coordinator-preset-missing (RU & EN), policy !== null, unavailableRoutes unchanged
  for (const lang of ["ru", "en"] as const) {
    const missingRes = parsePolicy(
      JSON.stringify({
        ...base,
        coordinatorPreset: "old-missing",
        presetAliases: { "old-missing": "canon-missing" },
      }),
      catalogKnown,
      catalogDetails,
      createT(lang),
    );
    assert.notEqual(missingRes.policy, null);
    assert.deepEqual(missingRes.errors, []);
    assert.deepEqual(missingRes.unavailableRoutes, []);
    const warn = missingRes.warnings.find((w) => w.path === "coordinatorPreset");
    assert.ok(warn, `missing warning for ${lang}`);
    assert.ok(warn.message.startsWith("coordinator-preset-missing"), warn.message);
    assert.ok(warn.message.includes("canon-missing"), warn.message);
  }

  // T3.6: public provider in global policy -> pol.coordPresetPublic error; elevated route trust allows it
  const pubRes = parsePolicy(
    JSON.stringify({ ...base, coordinatorPreset: "coord-public" }),
    catalogKnown,
    catalogDetails,
  );
  assert.equal(pubRes.policy, null);
  assert.ok(
    pubRes.errors.some(
      (e) => e.path === "coordinatorPreset" && e.message.includes("acp-opencode"),
    ),
    JSON.stringify(pubRes.errors),
  );

  const elevatedRes = parsePolicy(
    JSON.stringify({
      ...base,
      coordinatorPreset: "coord-public",
      routes: {
        ...base.routes,
        simple: { ...base.routes.simple, trust: "trusted-cloud" },
      },
    }),
    catalogKnown,
    catalogDetails,
  );
  assert.notEqual(elevatedRes.policy, null);
  assert.deepEqual(elevatedRes.errors, []);

  // T3.7: without catalog -> neither missing warning nor public error
  const noCatalogMissing = parsePolicy(
    JSON.stringify({ ...base, coordinatorPreset: "nonexistent-preset" }),
  );
  assert.notEqual(noCatalogMissing.policy, null);
  assert.deepEqual(noCatalogMissing.errors, []);
  assert.deepEqual(noCatalogMissing.warnings, []);

  const noCatalogPublic = parsePolicy(
    JSON.stringify({ ...base, coordinatorPreset: "coord-public" }),
  );
  assert.notEqual(noCatalogPublic.policy, null);
  assert.deepEqual(noCatalogPublic.errors, []);
  assert.deepEqual(noCatalogPublic.warnings, []);
});

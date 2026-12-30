/**
 * PLUG-532 (P1–P2): Per-project config schema, deep-merge, shared quota
 * invariants, alias protection, Wave 2 validation, and fail-closed Zero-Leak
 * publicity (`public` vs `publicProjects`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createT } from "../src/i18n/index.js";
import {
  canonicalPresetName,
  canonicalQuotaGroup,
  canonicalRouteName,
  parsePolicy,
  quotaGroupOf,
  type Policy,
} from "../src/policy.js";
import {
  parseProjectConfigs,
  resolveEffectivePolicy,
  resolveProjectPolicyFromParsed,
} from "../src/project-config.js";
import { zeroLeakGate } from "../src/zero-leak-gate.js";

const T = createT("ru");

const BASE_GLOBAL_OBJ = {
  version: 1,
  limits: { maxActive: 3, perLevel: { medium: 2, complex: 1 } },
  firstResponseSeconds: 90,
  firstResponseSecondsByProvider: { codex: 120 },
  maxRunSeconds: 1800,
  timing: { coordinatorIdleMinutes: 5, queueStallMinutes: 30 },
  reviewByLevel: { medium: "review" },
  node_policy: {
    code: { timeout_seconds: 1200, max_retries: 2, level: "medium" },
  },
  checks: { timeout_seconds: 300, commands: ["npm test"] },
  routeLimits: { maxFiles: 10, maxLines: 300 },
  specBeforeCode: false,
  maxReviewRounds: 6,
  confidentialPaths: ["secrets/**"],
  levels: {
    complex: { chain: ["complex"], autoFallback: true },
    medium: { chain: ["medium", "simple"], autoFallback: true },
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["review"], autoFallback: true },
    "release-audit": { role: "auditor", chain: ["audit"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "claude-code", maxActive: 1 },
    medium: { preset: "medium", provider: "codex", maxActive: 2 },
    simple: {
      preset: "simple",
      provider: "acp-opencode",
      quotaGroup: "pool-s",
      maxActive: 3,
    },
    "simple-alt": { preset: "simple-alt", provider: "acp-opencode" },
    review: { preset: "review", provider: "claude-code" },
    audit: { preset: "audit", provider: "claude-code" },
  },
};

const BASE_GLOBAL_TEXT = JSON.stringify(BASE_GLOBAL_OBJ);

function parseGlobal(obj: Record<string, unknown> = BASE_GLOBAL_OBJ) {
  const text = JSON.stringify(obj);
  const load = parsePolicy(text, undefined, undefined, T);
  assert.ok(load.policy, `global policy must be valid: ${JSON.stringify(load.errors)}`);
  return { text, load };
}

test("PLUG-532 (P1) empty string and {} return global load deep-equal with source=global", () => {
  const { text, load } = parseGlobal();
  for (const raw of ["", "   ", "{}"]) {
    const parsed = parseProjectConfigs(raw, load, { globalRawText: text, t: T });
    assert.equal(parsed.valid, true);
    assert.equal(parsed.hasAnyLayer, false);
    const forAlpha = resolveProjectPolicyFromParsed(parsed, "proj_alpha");
    assert.equal(forAlpha.source, "global");
    assert.equal(forAlpha.projectId, "proj_alpha");
    assert.deepEqual(forAlpha.policy, load.policy);
    assert.deepEqual(forAlpha.errors, load.errors);
    assert.deepEqual(forAlpha.warnings, load.warnings);
    assert.deepEqual(forAlpha.unavailableRoutes, load.unavailableRoutes);
  }
});

test("PLUG-532 (P1) routes: null deletion, timing patch, new route missing provider, forbidden inherited fields", () => {
  const { text, load } = parseGlobal();

  // Valid timing patch + route deletion + chain update + new route
  const good = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          medium: {
            firstResponseSeconds: 240,
            startSeconds: 120,
            idleSeconds: 600,
            routeBusyWaitSeconds: 900,
          },
          "simple-alt": null,
          "alpha-own": { preset: "alpha-own-preset", provider: "agy" },
        },
        levels: {
          simple: { chain: ["simple"] },
          medium: { chain: ["alpha-own", "medium"] },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(good.load.errors, []);
  assert.ok(good.load.policy);
  assert.equal(good.load.policy.routes.medium?.preset, "medium");
  assert.equal(good.load.policy.routes.medium?.provider, "codex");
  assert.equal(good.load.policy.routes.medium?.firstResponseSeconds, 240);
  assert.equal(good.load.policy.routes.medium?.startSeconds, 120);
  assert.equal(good.load.policy.routes.medium?.idleSeconds, 600);
  assert.equal(good.load.policy.routes.medium?.routeBusyWaitSeconds, 900);
  assert.equal(good.load.policy.routes["simple-alt"], undefined);
  assert.deepEqual(good.load.policy.levels.medium?.chain, ["alpha-own", "medium"]);

  // Deleting a route still referenced by global chain without updating chain → error
  const dangling = resolveEffectivePolicy(
    text,
    { policy: { routes: { "simple-alt": null } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(dangling.load.policy, null);
  assert.ok(
    dangling.load.errors.some(
      (e) => e.path === "projectConfigs.proj_alpha.policy.levels.simple.chain[1]",
    ),
    `expected chain error, got: ${JSON.stringify(dangling.load.errors)}`,
  );

  // New route missing provider → error on routes.<name>.provider
  const noProv = resolveEffectivePolicy(
    text,
    { policy: { routes: { "new-r": { preset: "new-p" } } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(noProv.load.policy, null);
  assert.ok(
    noProv.load.errors.some(
      (e) => e.path === "projectConfigs.proj_alpha.policy.routes.new-r.provider",
    ),
  );

  // Every forbidden field on an inherited route patch fails with pol.projectQuotaShared,
  // even when the value equals the global value.
  const forbiddenCases: [string, unknown][] = [
    ["provider", "codex"],
    ["preset", "medium"],
    ["model", "m1"],
    ["trust", "trusted-cloud"],
    ["quotaGroup", "medium"],
    ["maxActive", 2],
    ["quotaPatterns", ["429"]],
    ["longQuotaPatterns", ["monthly cap"]],
    ["unavailablePatterns", ["missing"]],
    ["confidentialPathsAllowed", false],
  ];
  for (const [field, value] of forbiddenCases) {
    const res = resolveEffectivePolicy(
      text,
      { policy: { routes: { medium: { [field]: value } } } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(res.load.policy, null, `field ${field} must fail`);
    assert.ok(
      res.load.errors.some(
        (e) =>
          e.path === `projectConfigs.proj_alpha.policy.routes.medium.${field}` &&
          e.message === T("pol.projectQuotaShared"),
      ),
      `expected pol.projectQuotaShared for ${field}, got ${JSON.stringify(res.load.errors)}`,
    );
  }
});

test("PLUG-591 (§52.5 п.3): a project layer cannot set the long hold; its own new route may name patterns", () => {
  const { text, load } = parseGlobal();
  for (const value of [1440, 120, null]) {
    const res = resolveEffectivePolicy(
      text,
      { policy: { timing: { longQuotaHoldMinutes: value } } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(res.load.policy, null);
    assert.deepEqual(res.load.errors, [{
      path: "projectConfigs.proj_alpha.policy.timing.longQuotaHoldMinutes",
      message: T("pol.projectQuotaShared"),
    }]);
  }
  const own = resolveEffectivePolicy(
    text,
    { policy: { routes: { own: { preset: "own", provider: "agy", longQuotaPatterns: ["monthly cap"] } } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(own.load.errors, []);
  assert.deepEqual(own.load.policy!.routes.own!.longQuotaPatterns, ["monthly cap"]);
});

test("PLUG-532 (P1) new route quota inheritance, deleted global route, presetAliases, ambiguous groups", () => {
  const { text, load } = parseGlobal();

  // New route sharing global capped preset `medium` inherits group `medium` and maxActive 2
  const inherited = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          "medium-alpha": { preset: "medium", provider: "codex" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(inherited.load.errors, []);
  const mRoute = inherited.load.policy!.routes["medium-alpha"]!;
  assert.equal(quotaGroupOf(mRoute, "medium-alpha", inherited.load.policy), "medium");
  assert.equal(mRoute.maxActive, 2);

  // Even when the layer deletes global `medium: null`, a new route with preset `medium`
  // STILL inherits quotaGroup `medium` and maxActive 2 against original globalPolicy.routes!
  const afterDelete = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          medium: null,
          "medium-alpha": { preset: "medium", provider: "codex" },
        },
        levels: {
          medium: { chain: ["medium-alpha", "simple"] },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(afterDelete.load.errors, []);
  const mAfter = afterDelete.load.policy!.routes["medium-alpha"]!;
  assert.equal(quotaGroupOf(mAfter, "medium-alpha", afterDelete.load.policy), "medium");
  assert.equal(mAfter.maxActive, 2);

  // Explicit wrong quotaGroup → pol.projectQuotaShared
  const wrongGroup = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          "medium-alpha": { preset: "medium", provider: "codex", quotaGroup: "own" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(wrongGroup.load.policy, null);
  assert.ok(
    wrongGroup.load.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.routes.medium-alpha.quotaGroup" &&
        e.message === T("pol.projectQuotaShared"),
    ),
  );

  // Explicit higher maxActive → pol.projectQuotaShared
  const wrongMax = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          "medium-alpha": { preset: "medium", provider: "codex", maxActive: 5 },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(wrongMax.load.policy, null);
  assert.ok(
    wrongMax.load.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.routes.medium-alpha.maxActive" &&
        e.message === T("pol.projectQuotaShared"),
    ),
  );

  // New preset via layer presetAliases pointing to `medium` → same group `medium`, maxActive 2
  const viaAlias = resolveEffectivePolicy(
    text,
    {
      policy: {
        presetAliases: { "med-legacy": "medium" },
        routes: {
          "medium-alpha": { preset: "med-legacy", provider: "codex" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(viaAlias.load.errors, []);
  const mAlias = viaAlias.load.policy!.routes["medium-alpha"]!;
  assert.equal(quotaGroupOf(mAlias, "medium-alpha", viaAlias.load.policy), "medium");
  assert.equal(mAlias.maxActive, 2);

  // Two global routes with same canonical preset and maxActive in DIFFERENT groups:
  // new route without quotaGroup → error; with one of those groups → passes & gets its cap.
  const multiGroupGlobal = {
    ...BASE_GLOBAL_OBJ,
    routes: {
      ...BASE_GLOBAL_OBJ.routes,
      "medium-a": { preset: "shared-p", provider: "codex", quotaGroup: "grp-a", maxActive: 2 },
      "medium-b": { preset: "shared-p", provider: "codex", quotaGroup: "grp-b", maxActive: 4 },
    },
  };
  const mg = parseGlobal(multiGroupGlobal);
  const ambig = resolveEffectivePolicy(
    mg.text,
    {
      policy: {
        routes: {
          "new-shared": { preset: "shared-p", provider: "codex" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: mg.load, t: T },
  );
  assert.equal(ambig.load.policy, null);
  assert.ok(
    ambig.load.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.routes.new-shared.quotaGroup" &&
        e.message === T("pol.projectQuotaShared"),
    ),
  );
  const disambig = resolveEffectivePolicy(
    mg.text,
    {
      policy: {
        routes: {
          "new-shared": { preset: "shared-p", provider: "codex", quotaGroup: "grp-b" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: mg.load, t: T },
  );
  assert.deepEqual(disambig.load.errors, []);
  assert.equal(disambig.load.policy!.routes["new-shared"]?.maxActive, 4);

  // New route with own preset joining global group `pool-s` without maxActive → inherits 3
  const joinPool = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          "custom-s": { preset: "custom-preset", provider: "acp-opencode", quotaGroup: "pool-s" },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(joinPool.load.errors, []);
  assert.equal(joinPool.load.policy!.routes["custom-s"]?.maxActive, 3);

  // New route with own preset, own group, own maxActive → allowed freely
  const freeRoute = resolveEffectivePolicy(
    text,
    {
      policy: {
        routes: {
          "free-r": {
            preset: "free-preset",
            provider: "agy",
            quotaGroup: "free-grp",
            maxActive: 7,
          },
        },
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(freeRoute.load.errors, []);
  assert.equal(freeRoute.load.policy!.routes["free-r"]?.quotaGroup, "free-grp");
  assert.equal(freeRoute.load.policy!.routes["free-r"]?.maxActive, 7);
});

test("PLUG-532 (P1) levels, dicts, node_policy, leaf fields, aliases, quotaGroupAliases ban", () => {
  const globalWithAliases = {
    ...BASE_GLOBAL_OBJ,
    routeAliases: { "old-r": "mid2" },
    presetAliases: { "old-p": "pres2" },
    quotaGroupAliases: { "preset:qg-key-p": "preset:qg-val-p" },
    routes: {
      ...BASE_GLOBAL_OBJ.routes,
      "qg-route": {
        preset: "qg-route-p",
        provider: "codex",
        quotaGroup: "preset:qg-direct-p",
      },
    },
  };
  const { text, load } = parseGlobal(globalWithAliases);

  // Level chain replaced atomically; dicts shallow-merged; node_policy 2-level merged; leaf replaced
  const merged = resolveEffectivePolicy(
    text,
    {
      policy: {
        levels: {
          medium: { chain: ["simple"] },
          "review-alpha": { role: "auditor", chain: ["review"], autoFallback: true },
        },
        reviewByLevel: { medium: "review-alpha" },
        firstResponseSecondsByProvider: { agy: 180 },
        timing: { coordinatorIdleMinutes: 15 },
        routeLimits: { maxFiles: 25 },
        checks: { commands: ["npm run check"] },
        node_policy: {
          code: { timeout_seconds: 900 },
          spec: { level: "medium" },
        },
        routeAliases: { "brand-new-alias": "medium" },
        firstResponseSeconds: 200,
        maxRunSeconds: 3600,
        specBeforeCode: true,
        maxReviewRounds: 4,
        confidentialPaths: ["private/**"],
      },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(merged.load.errors, []);
  const p = merged.load.policy!;
  assert.deepEqual(p.levels.medium?.chain, ["simple"]);
  assert.equal(p.levels.medium?.autoFallback, true);
  assert.equal(p.reviewByLevel?.medium, "review-alpha");
  assert.equal(p.firstResponseSecondsByProvider?.codex, 120);
  assert.equal(p.firstResponseSecondsByProvider?.agy, 180);
  assert.equal(p.timing?.coordinatorIdleMinutes, 15);
  assert.equal(p.timing?.queueStallMinutes, 30);
  assert.equal(p.routeLimits?.maxFiles, 25);
  assert.equal(p.routeLimits?.maxLines, 300);
  assert.deepEqual(p.checks?.commands, ["npm run check"]);
  assert.equal(p.checks?.timeout_seconds, 300);
  assert.equal(p.node_policy?.code?.timeout_seconds, 900);
  assert.equal(p.node_policy?.code?.max_retries, 2);
  assert.equal(p.node_policy?.spec?.level, "medium");
  assert.equal(p.firstResponseSeconds, 200);
  assert.equal(p.maxRunSeconds, 3600);
  assert.equal(p.specBeforeCode, true);
  assert.equal(p.maxReviewRounds, 4);
  assert.deepEqual(p.confidentialPaths, ["private/**"]);
  assert.equal(p.routeAliases?.["brand-new-alias"], "medium");

  // Level errors: new level without chain, release-audit autoFallback: false, null level
  const noChain = resolveEffectivePolicy(
    text,
    { policy: { levels: { custom: { autoFallback: true } } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(noChain.load.policy, null);
  assert.ok(noChain.load.errors.some((e) => e.path === "projectConfigs.proj_alpha.policy.levels.custom.chain"));

  const badAudit = resolveEffectivePolicy(
    text,
    { policy: { levels: { "release-audit": { autoFallback: false } } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(badAudit.load.policy, null);
  assert.ok(
    badAudit.load.errors.some(
      (e) => e.path === "projectConfigs.proj_alpha.policy.levels.release-audit.autoFallback",
    ),
  );

  const nullLevel = resolveEffectivePolicy(
    text,
    { policy: { levels: { simple: null } } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.equal(nullLevel.load.policy, null);
  assert.ok(
    nullLevel.load.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.levels.simple" &&
        e.message === T("pol.projectNullNotAllowed"),
    ),
  );

  // quotaGroupAliases banned with ANY value including {}
  for (const val of [{}, { a: "b" }, null]) {
    const qga = resolveEffectivePolicy(
      text,
      { policy: { quotaGroupAliases: val } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(qga.load.policy, null);
    assert.ok(
      qga.load.errors.some(
        (e) =>
          e.path === "projectConfigs.proj_alpha.policy.quotaGroupAliases" &&
          e.message === T("pol.projectQuotaShared"),
      ),
    );
  }

  // routeAliases forbidden keys: global route name, global alias key, global alias value
  for (const key of ["medium", "old-r", "mid2"]) {
    const ra = resolveEffectivePolicy(
      text,
      { policy: { routeAliases: { [key]: "simple" } } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(ra.load.policy, null);
    assert.ok(
      ra.load.errors.some(
        (e) =>
          e.path === `projectConfigs.proj_alpha.policy.routeAliases.${key}` &&
          e.message === T("pol.projectQuotaShared"),
      ),
      `routeAliases.${key} must fail with pol.projectQuotaShared`,
    );
  }

  // presetAliases forbidden keys: global route preset, global alias key, global alias value,
  // preset:<p> in global quotaGroup, preset:<p> in global quotaGroupAliases key & value
  for (const key of ["medium", "old-p", "pres2", "qg-direct-p", "qg-key-p", "qg-val-p"]) {
    const pa = resolveEffectivePolicy(
      text,
      { policy: { presetAliases: { [key]: "simple" } } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(pa.load.policy, null);
    assert.ok(
      pa.load.errors.some(
        (e) =>
          e.path === `projectConfigs.proj_alpha.policy.presetAliases.${key}` &&
          e.message === T("pol.projectQuotaShared"),
      ),
      `presetAliases.${key} must fail with pol.projectQuotaShared`,
    );
  }

  // Verify canonical names for global items remain unchanged on valid layer
  assert.equal(
    canonicalRouteName("old-r", merged.load.policy),
    canonicalRouteName("old-r", load.policy),
  );
  assert.equal(
    canonicalPresetName("old-p", merged.load.policy),
    canonicalPresetName("old-p", load.policy),
  );
  assert.equal(
    canonicalQuotaGroup("preset:qg-key-p", merged.load.policy),
    canonicalQuotaGroup("preset:qg-key-p", load.policy),
  );
});

test("PLUG-532 (P1) unknown keys and Wave 2 field validation", () => {
  const { text, load } = parseGlobal();

  // Unknown top-level keys in layer
  for (const badKey of ["version", "publicProjects", "limits", "foo"]) {
    const res = resolveEffectivePolicy(
      text,
      { [badKey]: badKey === "version" ? 1 : {} },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(res.load.policy, null);
    assert.ok(
      res.load.errors.some(
        (e) =>
          e.path === `projectConfigs.proj_alpha.${badKey}` &&
          e.message === T("pol.projectUnknownKey", { key: badKey }),
      ),
    );
  }

  // Unknown keys inside layer.policy
  for (const badKey of ["presets", "publicProjects", "foo"]) {
    const res = resolveEffectivePolicy(
      text,
      { policy: { [badKey]: {} } },
      { projectId: "proj_alpha", globalLoad: load, t: T },
    );
    assert.equal(res.load.policy, null);
    assert.ok(
      res.load.errors.some(
        (e) =>
          e.path === `projectConfigs.proj_alpha.policy.${badKey}` &&
          e.message === T("pol.projectUnknownKey", { key: badKey }),
      ),
    );
  }

  // Wave 2 invalid values
  const invalidWave2: [Record<string, unknown>, string][] = [
    [{ approvalMode: "x" }, "projectConfigs.proj_alpha.approvalMode"],
    [{ workGraph: "on" }, "projectConfigs.proj_alpha.workGraph"],
    [{ roleTexts: { helper: "nope" } }, "projectConfigs.proj_alpha.roleTexts.helper"],
    [{ helpers: { maxActive: -1 } }, "projectConfigs.proj_alpha.helpers.maxActive"],
    [{ helpers: { maxActive: "3" } }, "projectConfigs.proj_alpha.helpers.maxActive"],
    [{ helpers: { maxPerCaller: 1.5 } }, "projectConfigs.proj_alpha.helpers.maxPerCaller"],
  ];
  for (const [layerObj, expectedPath] of invalidWave2) {
    const res = resolveEffectivePolicy(text, layerObj, {
      projectId: "proj_alpha",
      globalLoad: load,
      t: T,
    });
    assert.equal(res.load.policy, null, `expected invalid for ${expectedPath}`);
    assert.ok(
      res.load.errors.some((e) => e.path === expectedPath),
      `expected error at ${expectedPath}, got ${JSON.stringify(res.load.errors)}`,
    );
  }

  // Wave 2 valid values (including helpers.maxActive: 0 and maxPerCaller: 2) do not alter policy
  const validWave2 = resolveEffectivePolicy(
    text,
    {
      approvalMode: "auto",
      workGraph: "strict",
      defaultRole: "orchestrator",
      gitInstructions: "custom git memo",
      roleTexts: { executor: "extra line" },
      handoffPath: "$BB_THREAD_STORAGE/H.md",
      mergeAutofix: true,
      helpers: { maxActive: 0, maxPerCaller: 2, defaultLevel: "simple" },
    },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(validWave2.load.errors, []);
  assert.deepEqual(validWave2.load.policy, load.policy);
  assert.equal(validWave2.helpersParsed?.maxActive, 2);
  // §41.9 п.12 (r34.56): Wave 2 behavioral fields are active; inactiveFields is always empty.
  assert.deepEqual(validWave2.inactiveFields, []);

  const helpersZero = resolveEffectivePolicy(
    text,
    { helpers: { maxActive: 0 } },
    { projectId: "proj_alpha", globalLoad: load, t: T },
  );
  assert.deepEqual(helpersZero.load.errors, []);
  assert.equal(helpersZero.helpersParsed?.maxActive, 0);
});

test("PLUG-532 (P2) fail-closed public vs publicProjects and zeroLeakGate", () => {
  // (a) global publicProjects: ["proj_alpha"], proj_alpha sets public: false
  const globalA = {
    ...BASE_GLOBAL_OBJ,
    publicProjects: ["proj_alpha"],
    routes: {
      ...BASE_GLOBAL_OBJ.routes,
      "pub-route": { preset: "pub", provider: "acp-opencode", trust: "public" as const },
    },
  };
  const gA = parseGlobal(globalA);
  const parsedA = parseProjectConfigs(
    JSON.stringify({ proj_alpha: { policy: { public: false } } }),
    gA.load,
    { globalRawText: gA.text, t: T },
  );
  const alphaA = resolveProjectPolicyFromParsed(parsedA, "proj_alpha");
  const betaA = resolveProjectPolicyFromParsed(parsedA, "proj_beta");
  assert.ok(!parsedA.globalLoad.policy?.publicProjects?.includes("proj_alpha"));
  assert.ok(!alphaA.policy?.publicProjects?.includes("proj_alpha"));
  assert.ok(!betaA.policy?.publicProjects?.includes("proj_alpha"));
  assert.equal("public" in (alphaA.policy as unknown as Record<string, unknown>), false);

  // zeroLeakGate refuses public route for proj_alpha under ANY caller's effective policy
  for (const pol of [parsedA.globalLoad.policy!, alphaA.policy!, betaA.policy!]) {
    const gate = zeroLeakGate({
      route: pol.routes["pub-route"]!,
      routeName: "pub-route",
      projectId: "proj_alpha",
      policy: pol,
      sandboxImplementedOverride: false,
    });
    assert.equal(gate.allowed, false);
    assert.equal(gate.error.code, "sandbox-not-implemented");
  }

  // (b) global publicProjects: [], proj_beta sets public: true → ONLY in proj_beta policy
  const globalB = { ...BASE_GLOBAL_OBJ, publicProjects: [] };
  const gB = parseGlobal(globalB);
  const parsedB = parseProjectConfigs(
    JSON.stringify({ proj_beta: { policy: { public: true } } }),
    gB.load,
    { globalRawText: gB.text, t: T },
  );
  const alphaB = resolveProjectPolicyFromParsed(parsedB, "proj_alpha");
  const betaB = resolveProjectPolicyFromParsed(parsedB, "proj_beta");
  assert.ok(betaB.policy?.publicProjects?.includes("proj_beta"));
  assert.ok(!alphaB.policy?.publicProjects?.includes("proj_beta"));
  assert.ok(!parsedB.globalLoad.policy?.publicProjects?.includes("proj_beta"));

  // (c) global publicProjects: ["proj_beta"], invalid layer proj_beta → excluded everywhere
  const globalC = { ...BASE_GLOBAL_OBJ, publicProjects: ["proj_beta"] };
  const gC = parseGlobal(globalC);
  const parsedC = parseProjectConfigs(
    JSON.stringify({ proj_beta: { unknownBadKey: 1 } }),
    gC.load,
    { globalRawText: gC.text, t: T },
  );
  assert.equal(resolveProjectPolicyFromParsed(parsedC, "proj_beta").policy, null);
  assert.ok(!parsedC.globalLoad.policy?.publicProjects?.includes("proj_beta"));
  assert.ok(
    !resolveProjectPolicyFromParsed(parsedC, "proj_alpha").policy?.publicProjects?.includes(
      "proj_beta",
    ),
  );

  // Broken top-level JSON → ALL ids excluded from global publicProjects
  const broken = parseProjectConfigs("{not-json", gC.load, {
    globalRawText: gC.text,
    t: T,
  });
  assert.equal(broken.valid, false);
  assert.deepEqual(broken.globalLoad.policy?.publicProjects, []);

  // publicProjects in layer → pol.projectUnknownKey
  const ppInLayer = resolveEffectivePolicy(
    gA.text,
    { policy: { publicProjects: ["proj_alpha"] } },
    { projectId: "proj_alpha", globalLoad: gA.load, t: T },
  );
  assert.equal(ppInLayer.load.policy, null);
  assert.ok(
    ppInLayer.load.errors.some(
      (e) =>
        e.path === "projectConfigs.proj_alpha.policy.publicProjects" &&
        e.message === T("pol.projectUnknownKey", { key: "publicProjects" }),
    ),
  );
});

test("PLUG-540 (CR6) a project rolePack override retains other level fields and validates locally", () => {
  const text = JSON.stringify({
    ...BASE_GLOBAL_OBJ,
    levels: { ...BASE_GLOBAL_OBJ.levels, review: { ...BASE_GLOBAL_OBJ.levels.review, rolePack: "global-auditor" } },
  });
  const global = parsePolicy(text);
  assert.ok(global.policy);
  const parsed = parseProjectConfigs(JSON.stringify({
    "project-a": { policy: { levels: { review: { rolePack: "project-auditor" } } } },
    "project-b": { policy: { levels: { "release-audit": { rolePack: "invalid-audit" } } } },
  }), global, { globalRawText: text, t: T });
  const selected = resolveProjectPolicyFromParsed(parsed, "project-a");
  assert.deepEqual(selected.policy?.levels.review, { ...global.policy.levels.review, rolePack: "project-auditor" });
  assert.equal(resolveProjectPolicyFromParsed(parsed, "other-project").policy?.levels.review?.rolePack, "global-auditor");
  const invalid = resolveProjectPolicyFromParsed(parsed, "project-b");
  assert.equal(invalid.policy, null);
  assert.ok(invalid.errors.some(({ path, message }) => path.endsWith("levels.release-audit.rolePack") && message.startsWith("role-level-mismatch:")));
});

import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  availableProviderId,
  findSavedProviderPreset,
} from "../src/presets.ts";
import {
  classifyCataloguePrice,
  fetchModelCatalogue,
  selectFreeModels,
} from "../src/gateways.ts";
import { contractSchemas } from "../src/contract.ts";
import { assertNoSecret, expectRejection, plant, sandbox } from "./helpers.ts";

test("preset lookup and collision-safe ids", () => {
  const google = findSavedProviderPreset("google-ai-studio");
  assert.equal(google?.api, "google-generative-ai");
  assert.equal(google?.keyEnv, "GEMINI_API_KEY");
  assert.equal(
    availableProviderId("TokenRouter", new Set(["tokenrouter", "tokenrouter-2"])),
    "tokenrouter-3",
  );
});

test("OpenRouter and NVIDIA Build presets use official connection metadata", () => {
  const openrouter = findSavedProviderPreset("openrouter");
  assert.equal(openrouter?.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(openrouter?.api, "openai-completions");
  assert.equal(openrouter?.keyEnv, "OPENROUTER_API_KEY");
  assert.equal(openrouter?.pricing, "catalogue");
  assert.equal(openrouter?.requiresExplicitModels, false);

  const nvidia = findSavedProviderPreset("nvidia-build");
  assert.equal(nvidia?.baseUrl, "https://integrate.api.nvidia.com/v1");
  assert.equal(nvidia?.api, "openai-completions");
  assert.equal(nvidia?.keyEnv, "NVIDIA_API_KEY");
  assert.equal(nvidia?.pricing, "unknown");
  assert.equal(nvidia?.requiresExplicitModels, true);

  const radeon = findSavedProviderPreset("radeon-cloud");
  assert.equal(radeon?.baseUrl, "https://developer.amd.com.cn/radeon/api/v1");
  assert.equal(radeon?.api, "openai-completions");
  assert.equal(radeon?.keyEnv, "RADEON_API_KEY");
  assert.equal(radeon?.pricing, "unknown");
  assert.equal(radeon?.requiresExplicitModels, true);
});

test("strict preset pricing never classifies an unpriced model as free", () => {
  const entries = [
    { id: "unpriced" },
    { id: "free", pricing: { prompt: "0", completion: 0 } },
    { id: "paid", pricing: { prompt: "0.1", completion: 0 } },
  ];

  assert.deepEqual(
    selectFreeModels(entries, "openai-completions", "catalogue"),
    [{ id: "free" }],
  );
  assert.deepEqual(
    selectFreeModels(entries, "openai-completions", "unknown"),
    [{ id: "free" }],
  );
  assert.deepEqual(
    classifyCataloguePrice(entries[0]!, "openai-completions", "unknown"),
    { free: false, priceKnown: false },
  );
  assert.deepEqual(
    selectFreeModels(entries, "openai-completions", "gateway-default"),
    [{ id: "free" }, { id: "unpriced" }],
  );
});

test("saved-provider ids are host-allocated rather than user input", () => {
  assert.equal("id" in contractSchemas.saveCustom.input.shape, false);
  assert.equal(
    availableProviderId("openrouter", new Set(["openrouter", "openrouter-2"])),
    "openrouter-3",
  );
});

test("Google discovery paginates with header auth and maps generateContent chat models", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers }> = [];
  let page = 0;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    page += 1;
    return Response.json(
      page === 1
        ? {
            models: [
              {
                name: "models/gemini-chat",
                displayName: "Gemini Chat",
                inputTokenLimit: 1_000_000,
                outputTokenLimit: 8192,
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/text-embedding-004",
                displayName: "Embedding",
                supportedGenerationMethods: ["embedContent"],
              },
              {
                name: "models/gemini-image-preview",
                displayName: "Image generation",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
            nextPageToken: "next page",
          }
        : {
            models: [
              {
                name: "models/gemini-fast",
                displayName: "Gemini Fast",
                inputTokenLimit: 128_000,
                outputTokenLimit: 4096,
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          },
    );
  };

  try {
    const result = await fetchModelCatalogue({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      api: "google-generative-ai",
      token: "secret-value",
    });
    assert.deepEqual(result.entries, [
      {
        id: "gemini-chat",
        name: "Gemini Chat",
        context_length: 1_000_000,
        max_tokens: 8192,
      },
      {
        id: "gemini-fast",
        name: "Gemini Fast",
        context_length: 128_000,
        max_tokens: 4096,
      },
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.headers.get("x-goog-api-key"), "secret-value");
    assert.equal(calls[0]?.url.includes("secret-value"), false);
    assert.equal(calls[0]?.url.endsWith("/models"), true);
    assert.equal(calls[1]?.url.endsWith("/models?pageToken=next%20page"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("missing Google pricing is never selected as free", () => {
  const entries = [{ id: "gemini-chat" }];
  assert.equal(selectFreeModels(entries, "google-generative-ai").length, 0);
  assert.equal(selectFreeModels(entries, "openai-completions").length, 1);
});

// ── §64.9 (PLUG-648): a6api preset, price ceiling, and `<id>-guard` (T49–T53) ──

function stubA6ApiFetch(opts: {
  models: Array<{ id: string }>;
  pricing?: Array<{
    model_name: string;
    quota_type?: number;
    model_ratio?: number;
    completion_ratio?: number;
    model_price?: number;
  }>;
  pricingFail?: boolean;
}) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/api/pricing")) {
      if (opts.pricingFail) return new Response("unavailable", { status: 503 });
      return Response.json({ data: opts.pricing ?? [] });
    }
    if (url.endsWith("/models")) {
      return Response.json({ data: opts.models });
    }
    return Response.json({ choices: [] });
  }) as typeof globalThis.fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test("T49: a6api preset with command key writes !command ref and never stores the secret value in any file", async () => {
  const preset = findSavedProviderPreset("a6api");
  assert.ok(preset);
  assert.equal(preset!.api, "openai-completions");
  assert.equal(preset!.keyEnv, "A6API_API_KEY");
  assert.equal(preset!.pricing, "unknown");
  assert.equal(preset!.requiresExplicitModels, true);
  assert.equal(preset!.ratioCatalogue?.maxRatio, 1);

  const env = sandbox();
  const secretValue = plant("demo-a6-secret-value-t49");
  const readerScript = join(env.tempDir, "read-a6.sh");
  writeFileSync(readerScript, `#!/bin/sh\nprintf '%s' ${JSON.stringify(secretValue)}\n`);
  chmodSync(readerScript, 0o700);

  const restoreFetch = stubA6ApiFetch({
    models: [{ id: "claude-opus-5-6" }, { id: "gemini-4-carbon" }],
    pricing: [
      { model_name: "claude-opus-5-6", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      { model_name: "gemini-4-carbon", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
    ],
  });

  try {
    const saved = await env.harness.experimental_call("saveCustom", {
      presetId: "a6api",
      name: "a6api",
      baseUrl: preset!.baseUrl,
      api: "openai-completions",
      keySource: { type: "command", command: readerScript },
      freeOnly: false,
      selectionMode: "explicit",
      selectedModelIds: ["claude-opus-5-6", "gemini-4-carbon"],
    });
    assert.equal(saved.id, "a6api");
    assert.equal(saved.modelCount, 2);

    const models = env.readModels();
    assert.equal(models.providers?.a6api?.apiKey, `!${readerScript}`);
    assertNoSecret(env.readModelsRaw(), secretValue, "models.json");
    assertNoSecret(env.readManifestRaw(), secretValue, "manifest");
  } finally {
    restoreFetch();
    await env.dispose();
  }
});

test("T50: ratio ceiling accepts 0.5 and rejects 37.5, missing pricing entry, per-call pricing, and excessive completion_ratio", async () => {
  const preset = findSavedProviderPreset("a6api")!;
  const env = sandbox();
  process.env.TEST_A6_T50 = plant("demo-a6-secret-value-t50");
  const restoreFetch = stubA6ApiFetch({
    models: [
      { id: "m-ok" },
      { id: "m-expensive" },
      { id: "m-missing-price" },
      { id: "m-per-call" },
      { id: "m-high-completion" },
    ],
    pricing: [
      { model_name: "m-ok", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      { model_name: "m-expensive", quota_type: 0, model_ratio: 37.5, completion_ratio: 1 },
      { model_name: "m-per-call", quota_type: 1, model_price: 0.05, model_ratio: 0 },
      { model_name: "m-high-completion", quota_type: 0, model_ratio: 0.5, completion_ratio: 5 },
    ],
  });

  try {
    // 0.5 accepted
    const ok = await env.harness.experimental_call("saveCustom", {
      presetId: "a6api",
      name: "a6api",
      baseUrl: preset.baseUrl,
      api: "openai-completions",
      keySource: { type: "env", name: "TEST_A6_T50" },
      freeOnly: false,
      selectionMode: "explicit",
      selectedModelIds: ["m-ok"],
    });
    assert.equal(ok.modelCount, 1);

    // 37.5, missing price, per-call, high completion_ratio -> all refused
    for (const badModel of ["m-expensive", "m-missing-price", "m-per-call", "m-high-completion"]) {
      const msg = await expectRejection(
        env.harness.experimental_call("saveCustom", {
          presetId: "a6api",
          name: `a6-${badModel}`,
          baseUrl: preset.baseUrl,
          api: "openai-completions",
          keySource: { type: "env", name: "TEST_A6_T50" },
          freeOnly: false,
          selectionMode: "explicit",
          selectedModelIds: [badModel],
        }),
      );
      assert.match(msg, /price ceiling|maxRatio/i, `expected ceiling refusal for ${badModel}`);
    }
  } finally {
    delete process.env.TEST_A6_T50;
    restoreFetch();
    await env.dispose();
  }
});

test("T51 & T52: unreachable pricing table refuses save and keeps existing list with warning on refresh; vanished model reported in missing", async () => {
  const preset = findSavedProviderPreset("a6api")!;
  const env = sandbox();
  process.env.TEST_A6_T51 = plant("demo-a6-secret-value-t51");

  // 1) T51 save when pricing table unavailable -> refused
  let restoreFetch = stubA6ApiFetch({
    models: [{ id: "claude-opus-5-6" }],
    pricingFail: true,
  });
  try {
    await expectRejection(
      env.harness.experimental_call("saveCustom", {
        presetId: "a6api",
        name: "a6api",
        baseUrl: preset.baseUrl,
        api: "openai-completions",
        keySource: { type: "env", name: "TEST_A6_T51" },
        freeOnly: false,
        selectionMode: "explicit",
        selectedModelIds: ["claude-opus-5-6"],
      }),
    );
    restoreFetch();

    // 2) Save normally with 2 models
    restoreFetch = stubA6ApiFetch({
      models: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-5-5" }],
      pricing: [
        { model_name: "claude-opus-5-6", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
        { model_name: "claude-haiku-5-5", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      ],
    });
    await env.harness.experimental_call("saveCustom", {
      presetId: "a6api",
      name: "a6api",
      baseUrl: preset.baseUrl,
      api: "openai-completions",
      keySource: { type: "env", name: "TEST_A6_T51" },
      freeOnly: false,
      selectionMode: "explicit",
      selectedModelIds: ["claude-opus-5-6", "claude-haiku-5-5"],
    });
    restoreFetch();

    // 3) T51 refresh when pricing table unavailable -> previous list intact + warning!
    restoreFetch = stubA6ApiFetch({
      models: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-5-5" }],
      pricingFail: true,
    });
    const refreshedPricingDown = await env.harness.experimental_call("refreshCustom", { ids: ["a6api"] });
    assert.equal(refreshedPricingDown.results[0]?.ok, true);
    assert.equal(refreshedPricingDown.results[0]?.modelCount, 2);
    assert.match(refreshedPricingDown.results[0]?.warning ?? "", /pricing table unavailable/i);
    restoreFetch();

    // 4) T52 refresh when one model disappeared from catalogue -> reported in `missing`
    restoreFetch = stubA6ApiFetch({
      models: [{ id: "claude-opus-5-6" }],
      pricing: [
        { model_name: "claude-opus-5-6", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      ],
    });
    const refreshedMissing = await env.harness.experimental_call("refreshCustom", { ids: ["a6api"] });
    assert.equal(refreshedMissing.results[0]?.ok, true);
    assert.deepEqual(refreshedMissing.results[0]?.missing, ["claude-haiku-5-5"]);
  } finally {
    delete process.env.TEST_A6_T51;
    restoreFetch();
    await env.dispose();
  }
});

test("T53 (B2): guard a6api creates <id>-guard with exact http://127.0.0.1:<port>/gw/<id>/v1 baseUrl, syncs on refresh, deletes together, leaks no key or real URL", async () => {
  const preset = findSavedProviderPreset("a6api")!;
  const env = sandbox();
  const secretValue = plant("demo-a6-secret-value-t53");
  process.env.TEST_A6_T53 = secretValue;

  let restoreFetch = stubA6ApiFetch({
    models: [{ id: "claude-opus-5-6" }, { id: "gemini-4-carbon" }],
    pricing: [
      { model_name: "claude-opus-5-6", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      { model_name: "gemini-4-carbon", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
    ],
  });

  try {
    await env.harness.experimental_call("saveCustom", {
      presetId: "a6api",
      name: "a6api",
      baseUrl: preset.baseUrl,
      api: "openai-completions",
      keySource: { type: "env", name: "TEST_A6_T53" },
      freeOnly: false,
      selectionMode: "explicit",
      selectedModelIds: ["claude-opus-5-6", "gemini-4-carbon"],
    });

    // Create guard entry on default port (18791) and verify mandatory B2 baseUrl assert
    const gDefault = await env.harness.experimental_call("guard", { id: "a6api" });
    assert.equal(gDefault.guardId, "a6api-guard");
    assert.equal(gDefault.baseUrl, "http://127.0.0.1:18791/gw/a6api/v1");

    // Update guard entry on custom port (19888) and verify mandatory B2 baseUrl assert
    const customPort = 19888;
    const gCustom = await env.harness.experimental_call("guard", { id: "a6api", port: customPort });
    assert.equal(gCustom.guardId, "a6api-guard");
    assert.equal(gCustom.baseUrl, `http://127.0.0.1:${customPort}/gw/a6api/v1`);

    const modelsAfterGuard = env.readModels();
    const guardBlock = modelsAfterGuard.providers?.["a6api-guard"];
    assert.ok(guardBlock, "a6api-guard must exist in models.json");
    // Mandatory B2 assert on models.json block directly:
    assert.equal(guardBlock!.baseUrl, `http://127.0.0.1:${customPort}/gw/a6api/v1`);
    assert.equal(guardBlock!.apiKey, "bb-guard");
    assert.equal(JSON.stringify(guardBlock).includes(preset.baseUrl), false, "real gateway baseUrl must not appear in guard block");
    assert.equal(JSON.stringify(guardBlock).includes("TEST_A6_T53"), false, "real key ref must not appear in guard block");
    assertNoSecret(guardBlock, secretValue, "a6api-guard block");
    assert.deepEqual(
      (guardBlock!.models as Array<{ id: string }>).map((m) => m.id).sort(),
      ["claude-opus-5-6", "gemini-4-carbon"],
    );

    // Refresh updates both a6api and a6api-guard together
    restoreFetch();
    restoreFetch = stubA6ApiFetch({
      models: [{ id: "claude-opus-5-6" }, { id: "gemini-4-carbon" }, { id: "glm-5.4" }],
      pricing: [
        { model_name: "claude-opus-5-6", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
        { model_name: "gemini-4-carbon", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
        { model_name: "glm-5.4", quota_type: 0, model_ratio: 0.5, completion_ratio: 1 },
      ],
    });
    await env.harness.experimental_call("updateCustom", {
      id: "a6api",
      selectedModelIds: ["claude-opus-5-6", "glm-5.4"],
    });
    const refreshed = await env.harness.experimental_call("refreshCustom", { ids: ["a6api"] });
    assert.equal(refreshed.results[0]?.ok, true);
    const guardAfterRefresh = env.readModels().providers?.["a6api-guard"];
    assert.equal(guardAfterRefresh?.baseUrl, `http://127.0.0.1:${customPort}/gw/a6api/v1`);
    assert.deepEqual(
      (guardAfterRefresh?.models as Array<{ id: string }>).map((m) => m.id).sort(),
      ["claude-opus-5-6", "glm-5.4"],
    );

    // Deleting a6api also deletes a6api-guard
    const del = await env.harness.experimental_call("deleteProvider", { id: "a6api" });
    assert.ok(del.removed.includes("a6api"));
    assert.ok(del.removed.includes("a6api-guard"));
    const afterDelete = env.readModels();
    assert.equal(afterDelete.providers?.a6api, undefined);
    assert.equal(afterDelete.providers?.["a6api-guard"], undefined);
  } finally {
    delete process.env.TEST_A6_T53;
    restoreFetch();
    await env.dispose();
  }
});

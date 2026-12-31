import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

/** Resolve the plugin's build-oriented .js specifiers to TypeScript in tests. */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, format: "module-typescript", shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const originalHome = process.env.HOME;
const testHome = mkdtempSync(join(tmpdir(), "speak-home-"));
process.env.HOME = testHome;
test.after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

const { default: plugin } = await import("../server.js");

test("aborting server synthesis aborts Google without fallback, cooldown, or warning", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "speak",
    settings: {
      proxyKey: "test-key-never-sent-to-google",
      baseUrl: "https://google.test/v1beta",
    },
  });
  await plugin(bb);

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  let upstreamSignal: AbortSignal | undefined;
  let markUpstreamStarted!: () => void;
  const upstreamStarted = new Promise<void>((resolve) => {
    markUpstreamStarted = resolve;
  });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    upstreamCalls += 1;
    upstreamSignal = init?.signal ?? undefined;
    markUpstreamStarted();
    return await new Promise<Response>((_resolve, reject) => {
      if (upstreamSignal?.aborted) {
        reject(upstreamSignal.reason);
        return;
      }
      upstreamSignal?.addEventListener(
        "abort",
        () => reject(upstreamSignal?.reason),
        { once: true },
      );
    });
  }) as typeof fetch;

  try {
    const controller = new AbortController();
    const responsePending = harness.behavior.fetchHttp("POST", "/synthesize", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Cancel this request", chunkIndex: 0 }),
      signal: controller.signal,
    });

    await upstreamStarted;
    assert.equal(upstreamSignal?.aborted, false);
    controller.abort();

    const response = await responsePending;
    assert.equal(response.status, 499);
    assert.equal(upstreamSignal?.aborted, true, "the Google fetch sees the client abort");
    assert.equal(upstreamCalls, 1, "abort does not try the fallback model");
    assert.deepEqual(await bb.storage.kv.list("quota-cooldown:"), []);
    assert.deepEqual(
      harness.inspection.logEntries.filter((entry) => entry.level === "warn"),
      [],
      "abort is not logged as a synthesis warning",
    );
  } finally {
    globalThis.fetch = originalFetch;
    await harness.lifecycle.dispose();
  }
});

test("TTS rotates after a 429, and does not send shared keys to a proxy", async () => {
  const { poolFor } = await import("../../../shared/voice-keys.js");
  const { randomUUID } = await import("node:crypto");
  const dataDir = randomUUID();
  const pool = poolFor(dataDir);
  const a = "test-google-key-aaaaaaaa", b = "test-google-key-bbbbbbbb";
  pool.add("gemini", a); pool.add("gemini", b);
  const saved = globalThis.fetch;
  try {
    for (const baseUrl of ["", "https://proxy.test/v1beta"]) {
      const { bb, harness } = createFakePluginHost({ pluginId: "speak", dataDir, settings: { proxyKey: "proxy-test", baseUrl } });
      await plugin(bb);
      const used: string[] = [];
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const header = new Headers(init?.headers).get("x-goog-api-key");
        if (baseUrl) assert.equal(header, null);
        used.push(header ?? url.searchParams.get("key") ?? "");
        if (used.at(-1) === a) return new Response("quota", { status: 429 });
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: "AAAAAA==", mimeType: "audio/L16" } }] } }] });
      };
      const response = await harness.behavior.fetchHttp("POST", "/synthesize", {
        headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Test", chunkIndex: 0 })
      });
      assert.deepEqual(used, baseUrl ? ["proxy-test"] : [a, b]);
      assert.equal(response.status, 200);
      assert.deepEqual(pool.keys("gemini", "gemini-3.1-flash-tts-preview"), [b]);
      await harness.lifecycle.dispose();
    }
  } finally { globalThis.fetch = saved; }
});

test("all primary TTS keys at quota still allow the fallback model", async () => {
  const { poolFor } = await import("../../../shared/voice-keys.js");
  const { randomUUID } = await import("node:crypto");
  const dataDir = randomUUID(), pool = poolFor(dataDir);
  const a = "test-google-key-aaaaaaaa", b = "test-google-key-bbbbbbbb";
  pool.add("gemini", a); pool.add("gemini", b);
  const { bb, harness } = createFakePluginHost({ pluginId: "speak", dataDir });
  await plugin(bb);
  const saved = globalThis.fetch;
  try {
    const models: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      models.push(url.pathname);
      return url.pathname.includes("gemini-3.1")
        ? new Response("quota", { status: 429 })
        : Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: "AAAAAA==", mimeType: "audio/L16" } }] } }] });
    };
    const response = await harness.behavior.fetchHttp("POST", "/synthesize", {
      headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Test", chunkIndex: 0 })
    });
    assert.equal(response.status, 200);
    assert.equal(models.length, 3);
    assert.match(models[2], /gemini-2\.5/);
    assert.deepEqual(pool.keys("gemini", "gemini-3.1-flash-tts-preview"), []);
    assert.deepEqual(pool.keys("gemini"), [a, b]);
    assert.equal(pool.list()[0].pauses.length, 1);
  } finally { globalThis.fetch = saved; await harness.lifecycle.dispose(); }
});

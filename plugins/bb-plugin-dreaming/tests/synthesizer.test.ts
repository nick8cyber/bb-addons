import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSynthesisPrompt,
  parseSynthesisOutput,
  resolveSynthPermissionMode,
  runSynthesis,
  type ProvidersModelsApi,
  type SynthThreadsApi,
} from "../src/synthesizer.js";

function validResponseJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    themes: [
      {
        themeId: "hygiene-cleanup",
        title: "Clean up broken references",
        meaningSummary: "Removed stale references confirmed against recent threads.",
        sourceThreadIds: ["thr_demo1"],
        sourceDocPaths: ["AGENTS.md"],
      },
    ],
    proposals: [],
    ...overrides,
  });
}

test("D4 synthesizer: selects readonly when supported, falls back to accept-edits, never auto/full, fails if neither", async () => {
  const providersReadonly: ProvidersModelsApi = {
    async models() {
      return {
        providers: [
          { id: "agy", available: true, capabilities: { permissionModes: ["readonly", "accept-edits", "full"] } },
        ],
      };
    },
  };
  const r1 = await resolveSynthPermissionMode({
    providers: providersReadonly,
    projectId: "proj_demo",
    providerId: "agy",
  });
  assert.deepEqual(r1, { ok: true, candidates: ["readonly"], catalogAvailable: true });

  const providersAcceptOnly: ProvidersModelsApi = {
    async models() {
      return {
        providers: [
          { id: "agy", available: true, capabilities: { permissionModes: ["accept-edits", "auto", "full"] } },
        ],
      };
    },
  };
  const r2 = await resolveSynthPermissionMode({
    providers: providersAcceptOnly,
    projectId: "proj_demo",
    providerId: "agy",
  });
  assert.deepEqual(r2, { ok: true, candidates: ["accept-edits"], catalogAvailable: true });

  const providersFullOnly: ProvidersModelsApi = {
    async models() {
      return {
        providers: [{ id: "agy", available: true, capabilities: { permissionModes: ["auto", "full"] } }],
      };
    },
  };
  let spawnCalled = false;
  const r3 = await runSynthesis({
    runId: 1,
    projectId: "proj_demo",
    prompt: "prompt",
    promptFileHashes: {},
    providerId: "agy",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    serviceTier: "default",
    synthTimeoutMinutes: 5,
    providers: providersFullOnly,
    threads: {
      spawn: async () => {
        spawnCalled = true;
        return { id: "thr_s0" };
      },
      wait: async () => ({}),
      get: async () => ({ status: "idle" }),
      output: async () => ({ output: validResponseJson() }),
      stop: async () => ({}),
      archive: async () => ({}),
    },
    logCleanup: () => {},
  });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.error, "synth-permission-unavailable");
  assert.equal(spawnCalled, false);
});

test("D4 synthesizer: spawn receives visibility hidden, project-default, model; stop & archive called once across all outcomes", async () => {
  const providers: ProvidersModelsApi = {
    async models() {
      return {
        providers: [{ id: "agy", available: true, capabilities: { permissionModes: ["accept-edits", "full"] } }],
      };
    },
  };

  const scenarios: Array<{
    name: string;
    setup: (calls: { spawnArgs?: unknown; stops: number; archives: number; cleanupLogs: string[] }) => SynthThreadsApi;
    expectedOk: boolean;
    expectedError?: string;
    expectCleanupLog?: boolean;
  }> = [
    {
      name: "success",
      setup: (calls) => ({
        spawn: async (args) => {
          calls.spawnArgs = args;
          return { id: "thr_s1" };
        },
        wait: async () => ({}),
        get: async () => ({ status: "idle" }),
        output: async () => ({ output: validResponseJson() }),
        stop: async () => {
          calls.stops++;
        },
        archive: async () => {
          calls.archives++;
        },
      }),
      expectedOk: true,
    },
    {
      name: "wait error -> thread status error",
      setup: (calls) => ({
        spawn: async () => ({ id: "thr_s2" }),
        wait: async () => {
          throw new Error("chunk timeout");
        },
        get: async () => ({ status: "error" }),
        output: async () => ({ output: null }),
        stop: async () => {
          calls.stops++;
        },
        archive: async () => {
          calls.archives++;
        },
      }),
      expectedOk: false,
      expectedError: "synth-error",
    },
    {
      name: "wait timeout",
      setup: (calls) => ({
        spawn: async () => ({ id: "thr_s3" }),
        wait: async () => {
          throw new Error("chunk timeout");
        },
        get: async () => ({ status: "active" }),
        output: async () => ({ output: null }),
        stop: async () => {
          calls.stops++;
        },
        archive: async () => {
          calls.archives++;
        },
      }),
      expectedOk: false,
      expectedError: "synth-timeout",
    },
    {
      name: "output === null",
      setup: (calls) => ({
        spawn: async () => ({ id: "thr_s4" }),
        wait: async () => ({}),
        get: async () => ({ status: "idle" }),
        output: async () => ({ output: null }),
        stop: async () => {
          calls.stops++;
        },
        archive: async () => {
          calls.archives++;
        },
      }),
      expectedOk: false,
      expectedError: "synth-empty-output",
    },
    {
      name: "parse error",
      setup: (calls) => ({
        spawn: async () => ({ id: "thr_s5" }),
        wait: async () => ({}),
        get: async () => ({ status: "idle" }),
        output: async () => ({ output: "not json at all" }),
        stop: async () => {
          calls.stops++;
        },
        archive: async () => {
          calls.archives++;
        },
      }),
      expectedOk: false,
      expectedError: "synth-invalid-json",
    },
    {
      name: "cleanup failure does not change success outcome and logs synth-cleanup-failed",
      setup: (calls) => ({
        spawn: async () => ({ id: "thr_s6" }),
        wait: async () => ({}),
        get: async () => ({ status: "idle" }),
        output: async () => ({ output: validResponseJson() }),
        stop: async () => {
          calls.stops++;
          throw new Error("stop boom");
        },
        archive: async () => {
          calls.archives++;
          throw new Error("archive boom");
        },
      }),
      expectedOk: true,
      expectCleanupLog: true,
    },
  ];

  for (const sc of scenarios) {
    const calls = { spawnArgs: undefined as Record<string, unknown> | undefined, stops: 0, archives: 0, cleanupLogs: [] as string[] };
    const res = await runSynthesis({
      runId: 7,
      projectId: "proj_demo",
      prompt: "hello",
      promptFileHashes: {},
      providerId: "agy",
      model: "gemini-4-neon",
      reasoningLevel: "high",
      serviceTier: "default",
      synthTimeoutMinutes: sc.name === "wait timeout" ? 0.0001 : 5,
      providers,
      threads: sc.setup(calls),
      logCleanup: (action) => calls.cleanupLogs.push(action),
      waitChunkMs: 1,
    });

    assert.equal(res.ok, sc.expectedOk, `Scenario ${sc.name} ok mismatch`);
    if (!res.ok && sc.expectedError) {
      assert.equal(res.error, sc.expectedError, `Scenario ${sc.name} error mismatch`);
    }
    assert.equal(calls.stops, 1, `Scenario ${sc.name}: stop must be called once`);
    assert.equal(calls.archives, 1, `Scenario ${sc.name}: archive must be called once`);
    if (sc.name === "success") {
      assert.equal(calls.spawnArgs?.visibility, "hidden");
      assert.deepEqual(calls.spawnArgs?.environment, { type: "project-default" });
      assert.equal(calls.spawnArgs?.providerId, "agy");
      assert.equal(calls.spawnArgs?.model, "gemini-4-neon");
      assert.equal(calls.spawnArgs?.permissionMode, "accept-edits");
    }
    if (sc.expectCleanupLog) {
      assert.deepEqual(calls.cleanupLogs, ["stop", "archive"]);
    }
  }
});

test("D4 synthesizer: strict schema parsing rejects non-JSON, extra fields, unknown kind; prompt-over-budget fails", () => {
  assert.equal(parseSynthesisOutput("plain text").ok, false);

  const extraField = parseSynthesisOutput(
    JSON.stringify({ version: 1, themes: [], proposals: [], extra: 123 }),
  );
  assert.equal(extraField.ok, false);
  if (!extraField.ok) assert.equal(extraField.error, "synth-schema-mismatch");

  const unknownKind = parseSynthesisOutput(
    JSON.stringify({
      version: 1,
      themes: [{ themeId: "t1", title: "T", meaningSummary: "S", sourceThreadIds: [], sourceDocPaths: [] }],
      proposals: [
        {
          kind: "pinned.conflict",
          themeId: "t1",
          semanticTitle: "Bad",
          rationale: "Cannot emit pinned.conflict",
          signals: { relevance: 80, consolidation: 80, richness: 80 },
          evidenceRefs: [{ type: "memory", ref: "mem_example01" }],
        },
      ],
    }),
  );
  assert.equal(unknownKind.ok, false);
  if (!unknownKind.ok) assert.equal(unknownKind.error, "synth-schema-mismatch");

  // Prompt over budget
  const hugeDetails = "a".repeat(20_000);
  const built = buildSynthesisPrompt(
    {
      projectId: "proj_demo",
      signals: [],
      memories: [
        {
          id: "mem_example01",
          scope: "project",
          projectId: "proj_demo",
          name: "huge",
          summary: "huge",
          details: hugeDetails,
          kind: "fact",
          tags: [],
          importance: 50,
          pinned: false,
          sourceThreadId: null,
          writeReason: "test",
          version: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      contracts: [],
      threadDigests: [],
      knowledgeRoots: [],
      knowledgeFiles: [],
    },
    100, // tiny budget
  );
  assert.equal(built.ok, false);
  if (!built.ok) assert.equal(built.error, "prompt-over-budget");
});

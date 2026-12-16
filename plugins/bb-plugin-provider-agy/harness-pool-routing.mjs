// Unit tests for the account pool quota groups (provider-agy-account-pool §4.1).
// Run: node --test harness-pool-routing.mjs (imports TypeScript from src/ directly).
import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveFailureGroup, quotaGroupOfModel } from "./src/pool-routing.ts";

test("effectiveFailureGroup resolves explicit group, header scope, then attempt group", () => {
  assert.equal(quotaGroupOfModel("claude-opus-5-5"), "3p");
  assert.equal(quotaGroupOfModel("gpt-5"), "3p");
  assert.equal(quotaGroupOfModel("gemini-4-neon"), "gemini");
  assert.equal(quotaGroupOfModel("claude-opus-5-5-xhigh"), "3p");
  assert.equal(quotaGroupOfModel(undefined, "claude-sonnet-5-5"), "3p");
  assert.equal(quotaGroupOfModel(undefined), "gemini");
  assert.equal(quotaGroupOfModel(undefined, null), "gemini");
  assert.equal(quotaGroupOfModel(""), "gemini");
  // The ACP placeholder "acp-default" is no model: the default model decides.
  assert.equal(quotaGroupOfModel("acp-default"), "gemini");
  assert.equal(quotaGroupOfModel("acp-default", "claude-sonnet-5-5"), "3p");

  // Header scope overrides the attempt group.
  assert.equal(
    effectiveFailureGroup({
      errorText: "⚠️ Individual quota reached. Please upgrade. Resets in 2 hours.",
      attemptGroup: "3p",
    }),
    "gemini",
  );
  assert.equal(
    effectiveFailureGroup({
      errorText:
        "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription. Resets in 30m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // The header may arrive with transport framing and without the marker.
  assert.equal(
    effectiveFailureGroup({
      errorText: "429 Individual quota reached. Resets in 10m.",
      attemptGroup: "3p",
    }),
    "gemini",
  );
  assert.equal(
    effectiveFailureGroup({
      errorText:
        "ACP error: 429 Third-party quota reached. Please switch to Gemini models. Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // Explicit structured group wins over header and model.
  assert.equal(
    effectiveFailureGroup({
      structuredGroup: "3p",
      errorText: "⚠️ Individual quota reached. Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "3p",
  );
  // An unknown structured value is skipped.
  assert.equal(
    effectiveFailureGroup({
      structuredGroup: "both",
      errorText: "⚠️ Individual quota reached. Resets in 10m.",
      attemptGroup: "3p",
    }),
    "gemini",
  );
  // A refusal whose head names no scope uses the attempt group; the
  // "Switch to Gemini models" hint in the body does not pick the group.
  // The current quota grammar only knows scoped heads, so here this is a
  // rate-limit refusal without a scoped head; a grammar that also accepts
  // unscoped heads ("Rate limit reached") must give the same answer.
  assert.equal(
    effectiveFailureGroup({
      errorText: "Rate limit reached. Switch to Gemini models or wait. Resets in 10m.",
      attemptGroup: "3p",
    }),
    "3p",
  );
  // Scope words in a body line are not a header scope either.
  assert.equal(
    effectiveFailureGroup({
      errorText:
        "429 Rate limit reached. Resets in 10m.\nSwitch to Gemini models: your individual quota is still open.",
      attemptGroup: "3p",
    }),
    "3p",
  );
  // Conflicting headers are ambiguous: the attempt group decides.
  assert.equal(
    effectiveFailureGroup({
      errorText:
        "⚠ Individual quota reached. Resets in 10m.\n⚠ Third-party quota reached. Resets in 20m.",
      attemptGroup: "gemini",
    }),
    "gemini",
  );
  // A quoted header inside prose is not a header.
  assert.equal(
    effectiveFailureGroup({
      errorText: "the user wrote: Third-party quota reached, so what? Resets in 10m.",
      attemptGroup: "gemini",
    }),
    "gemini",
  );
  // Nothing known: gemini.
  assert.equal(effectiveFailureGroup({ errorText: null }), "gemini");
});

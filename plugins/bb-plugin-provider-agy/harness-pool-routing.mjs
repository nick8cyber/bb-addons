import assert from "node:assert/strict";
import { test } from "node:test";
import {
  effectiveFailureGroup,
  quotaGroupOfModel,
} from "./src/pool-routing.ts";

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
      errorText: "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 30m.",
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

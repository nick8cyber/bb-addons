import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  requireServerMetadataContracts,
  versionAtLeast,
} from "../src/server-capabilities.js";
import { OrchestratorError } from "../src/errors.js";

test("PLUG-448: package.json manifest engines and dependencies match server capability requirements", () => {
  const pkgPath = path.resolve(import.meta.dirname, "../package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));

  assert.equal(pkg.engines?.bb, ">=0.50.0", "engines.bb must be >=0.50.0");
  assert.equal(
    pkg.engines?.bbPluginSdk,
    ">=0.6.132",
    "engines.bbPluginSdk must be >=0.6.132",
  );
  assert.equal(
    pkg.dependencies?.["@get-bb/plugin-sdk"],
    "0.6.132",
    "@get-bb/plugin-sdk dependency must be 0.6.132",
  );
});

test("PLUG-448: requireServerMetadataContracts fail-closed below BB 0.50.0 without capabilities", async () => {
  // BB 0.49.0 without capability flags must throw fail-closed
  await assert.rejects(
    requireServerMetadataContracts(async () => ({
      version: "0.49.0",
      atomicThreadSpawnMetadata: false,
      immutablePluginMetadata: false,
    })),
    (err: unknown) =>
      err instanceof OrchestratorError &&
      err.code === "server-atomic-spawn-unsupported",
  );

  // BB 0.49.0 with only immutablePluginMetadata must still throw atomic-spawn
  await assert.rejects(
    requireServerMetadataContracts(async () => ({
      version: "0.49.0",
      atomicThreadSpawnMetadata: false,
      immutablePluginMetadata: true,
    })),
    (err: unknown) =>
      err instanceof OrchestratorError &&
      err.code === "server-atomic-spawn-unsupported",
  );

  // BB 0.49.0 with only atomicThreadSpawnMetadata must throw immutable-metadata
  await assert.rejects(
    requireServerMetadataContracts(async () => ({
      version: "0.49.0",
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: false,
    })),
    (err: unknown) =>
      err instanceof OrchestratorError &&
      err.code === "server-immutable-metadata-unsupported",
  );

  // BB 0.50.0 satisfies version contract without explicit flags
  await assert.doesNotReject(
    requireServerMetadataContracts(async () => ({
      version: "0.50.0",
    })),
  );

  // BB 0.52.1 satisfies version contract
  await assert.doesNotReject(
    requireServerMetadataContracts(async () => ({
      version: "0.52.1",
    })),
  );

  // Older version with explicit true capabilities passes
  await assert.doesNotReject(
    requireServerMetadataContracts(async () => ({
      version: "0.48.0",
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
    })),
  );

  // Missing probe (legacy test double) does not throw
  await assert.doesNotReject(requireServerMetadataContracts(undefined));
});

#!/usr/bin/env node
/**
 * Sequential runner for all offline provider-agy harnesses (spec §11 п. 17, PLUG-624).
 *
 * - Fails fast with a `bb plugin build .` hint when `dist/host.js` is missing.
 * - Discovers every `harness-*.mjs` in the plugin root except `harness-teardown.mjs`
 *   (helper module) and `harness.mjs` (live-account suite, does not match `harness-*.mjs`).
 * - Runs `harness-installs.mjs` twice: explicitly with `AGY_INSTALLS_TRANSPORT=acp`
 *   and `AGY_INSTALLS_TRANSPORT=stream-json` regardless of outer env.
 * - Continues past failures so the final summary names every suite and its outcome.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = fileURLToPath(new URL("..", import.meta.url));
const hostBundle = join(pluginDir, "dist", "host.js");

if (!existsSync(hostBundle)) {
  process.stderr.write(
    `test:harnesses: missing ${hostBundle}.\nRun \`bb plugin build .\` in this plugin directory first.\n`,
  );
  process.exit(1);
}

const files = readdirSync(pluginDir)
  .filter(
    (name) =>
      name.startsWith("harness-") &&
      name.endsWith(".mjs") &&
      name !== "harness-teardown.mjs",
  )
  .sort();

const plan = [];
for (const file of files) {
  if (file === "harness-installs.mjs") {
    plan.push({
      file,
      label: `${file} [acp]`,
      envOverride: { AGY_INSTALLS_TRANSPORT: "acp" },
      unsetEnv: ["AGY_TRANSPORT"],
    });
    plan.push({
      file,
      label: `${file} [stream-json]`,
      envOverride: { AGY_INSTALLS_TRANSPORT: "stream-json" },
      unsetEnv: [],
    });
  } else {
    plan.push({
      file,
      label: file,
      envOverride: {},
      unsetEnv: [],
    });
  }
}

const results = [];
for (const item of plan) {
  const startMs = Date.now();
  process.stdout.write(`\n=== ${item.label} ===\n`);
  const env = { ...process.env, ...item.envOverride };
  for (const key of item.unsetEnv) {
    delete env[key];
  }
  const proc = spawnSync(process.execPath, [join(pluginDir, item.file)], {
    cwd: pluginDir,
    env,
    stdio: "inherit",
  });
  const durationMs = Date.now() - startMs;
  const ok = proc.error === undefined && proc.status === 0;
  results.push({
    label: item.label,
    ok,
    status: proc.status,
    signal: proc.signal,
    error: proc.error ? String(proc.error) : null,
    durationMs,
  });
}

process.stdout.write("\n=== test:harnesses summary ===\n");
let failed = 0;
for (const r of results) {
  const tag = r.ok ? "PASS" : "FAIL";
  const detail = r.ok
    ? `${(r.durationMs / 1000).toFixed(1)}s`
    : r.error
      ? `error=${r.error}`
      : r.signal
        ? `signal=${r.signal}`
        : `exit=${r.status}`;
  if (!r.ok) failed += 1;
  process.stdout.write(`${tag}  ${r.label} (${detail})\n`);
}
process.stdout.write(
  `Total: ${results.length - failed}/${results.length} passed, ${failed} failed.\n`,
);

process.exit(failed === 0 ? 0 : 1);

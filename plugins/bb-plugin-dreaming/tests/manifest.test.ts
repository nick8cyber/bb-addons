import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DREAMING_CLI_COMMANDS } from "../src/cli.js";
import { DEFAULT_RAW_SETTINGS, DREAMING_SETTINGS_DESCRIPTORS, parseDreamingSettings } from "../src/settings.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("D1/D7 manifest: package name, branding, app entry, SDK version, React devDeps, scripts, tsconfig, and skills", async () => {
  const pkgRaw = await readFile(path.join(PLUGIN_ROOT, "package.json"), "utf8");
  const pkg = JSON.parse(pkgRaw) as {
    name: string;
    bb: { name: string; branding: { icon: string }; server: string; app: string; skills: string[] };
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  assert.equal(pkg.name, "bb-plugin-dreaming");
  assert.equal(pkg.name.replace(/^bb-plugin-/, ""), "dreaming");
  assert.equal(pkg.bb.name, "BB Dreaming");
  assert.equal(pkg.bb.branding.icon, "Moon");
  assert.equal(pkg.bb.server, "./server.ts");
  assert.equal(pkg.bb.app, "./app.tsx");
  assert.deepEqual(pkg.bb.skills, ["skills"]);
  assert.equal(pkg.devDependencies["@get-bb/plugin-sdk"], "0.6.132");
  assert.equal(pkg.devDependencies.react, "^19.2.8");
  assert.equal(pkg.devDependencies["react-dom"], "^19.2.8");
  assert.equal(pkg.devDependencies["@types/react"], "^19.0.0");
  assert.equal(pkg.devDependencies["@types/react-dom"], "^19.0.0");
  assert.equal(pkg.scripts.build, "bb plugin build");
  assert.equal(pkg.scripts.typecheck, "tsc --noEmit");
  assert.ok(pkg.scripts.test.includes("--test"));

  const tsconfigRaw = await readFile(path.join(PLUGIN_ROOT, "tsconfig.json"), "utf8");
  const tsconfig = JSON.parse(tsconfigRaw) as {
    compilerOptions: { jsx?: string; lib?: string[] };
    include: string[];
  };
  assert.equal(tsconfig.compilerOptions.jsx, "react-jsx");
  assert.ok(tsconfig.compilerOptions.lib?.includes("DOM"));
  assert.ok(tsconfig.include.includes("app.tsx"));
});

test("D1 CLI commands: exposes all 8 commands", () => {
  const names = DREAMING_CLI_COMMANDS.map((c) => c.name);
  assert.deepEqual(names, [
    "status",
    "run",
    "proposals",
    "apply",
    "reject",
    "undo",
    "diary",
    "backups",
  ]);
});

test("D1/D2 settings defaults match spec §2", () => {
  assert.equal(DEFAULT_RAW_SETTINGS.scheduleEnabled, false);
  assert.equal(DEFAULT_RAW_SETTINGS.applyMode, "smart-auto");
  assert.equal(DEFAULT_RAW_SETTINGS.knowledgeRoots, "");
  assert.equal(DEFAULT_RAW_SETTINGS.synthProviderId, "agy");
  assert.equal(DEFAULT_RAW_SETTINGS.synthModel, "gemini-4-neon");
  assert.equal(DEFAULT_RAW_SETTINGS.synthReasoningLevel, "high");
  assert.equal(DEFAULT_RAW_SETTINGS.synthServiceTier, "default");
  assert.equal(DREAMING_SETTINGS_DESCRIPTORS.scheduleEnabled.default, false);
  assert.equal(DREAMING_SETTINGS_DESCRIPTORS.applyMode.default, "smart-auto");

  const parsed = parseDreamingSettings({
    scheduleEnabled: "not-a-bool",
    minScore: 999,
    windowStart: "99:99",
  });
  assert.equal(parsed.settings.scheduleEnabled, false);
  assert.equal(parsed.settings.minScore, 55);
  assert.equal(parsed.settings.windowStart, "02:00");
  assert.equal(parsed.issues.length, 3);
});

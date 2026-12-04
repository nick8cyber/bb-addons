import "./fixtures/test-watchdog.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = join(pluginRoot, "acp-server.mjs");

test("tests never touch the default state directory", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "wg-state-isolation-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const fixture = join(tmp, "import-server.test.mjs");
  writeFileSync(fixture, `
import test from "node:test";
await import(${JSON.stringify(pathToFileURL(serverPath).href)});
test("server module imports", () => {});
`);

  const childEnv = () => {
    const env = { ...process.env, HOME: join(tmp, "home") };
    delete env.WEB_GEMINI_STATE_DIR;
    delete env.ARGON_STATE_DIR;
    delete env.NODE_TEST_CONTEXT;
    return env;
  };
  const run = (env) => spawnSync(process.execPath, ["--test", fixture], { env, encoding: "utf8" });
  const output = (result) => `${result.stdout}\n${result.stderr}`;

  const refused = run(childEnv());
  assert.notEqual(refused.status, 0, "import under node --test must fail without an explicit state directory");
  assert.match(output(refused), /refusing to use default state directory under node --test/);
  assert.equal(existsSync(join(tmp, "home", ".bb")), false, "the refused import must not create the default state tree");

  const explicit = join(tmp, "explicit-state");
  mkdirSync(explicit, { recursive: true });
  const accepted = run({ ...childEnv(), WEB_GEMINI_STATE_DIR: explicit });
  assert.equal(accepted.status, 0, output(accepted));
});

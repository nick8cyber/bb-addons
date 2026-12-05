import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { BUILTIN_QUOTA_PATTERNS } from "../src/watchdog.js";
import { BUILTIN_UNAVAILABLE_PATTERNS } from "../src/policy.js";

function parseExportedArray(source: string, constant: string): string[] {
  const marker = `export const ${constant} = [`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${constant} export missing`);
  const bodyStart = start + marker.length;
  const end = source.indexOf("];", bodyStart);
  assert.notEqual(end, -1, `${constant} closing bracket missing`);
  const block = source.slice(bodyStart, end);
  return [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

test("web-gemini pattern copy matches builtin patterns", () => {
  const source = readFileSync(
    new URL("../../bb-plugin-provider-web-gemini/src/watchdog-patterns.mjs", import.meta.url),
    "utf8",
  );
  assert.deepEqual(
    sorted(parseExportedArray(source, "BUILTIN_QUOTA_PATTERNS")),
    sorted(BUILTIN_QUOTA_PATTERNS),
  );
  assert.deepEqual(
    sorted(parseExportedArray(source, "BUILTIN_UNAVAILABLE_PATTERNS")),
    sorted(BUILTIN_UNAVAILABLE_PATTERNS),
  );
});
